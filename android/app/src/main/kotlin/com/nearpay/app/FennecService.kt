package com.nearpay.app

import android.app.Activity
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.Rect
import android.graphics.ImageDecoder
import android.graphics.drawable.Animatable2
import android.graphics.drawable.AnimatedImageDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.hypot

// 🦊 Fennec: floating bubble over the other apps (Instagram, TikTok…) for the photo search.
//   drag the fennec onto an article and let go → it ASKS « Chercher cet article ? » (Oui/Non) next to a
//                                                ring on the spot; Oui → capture of the area around it.
//                                                (Tarik 16/12: it used to search as soon as it was let go,
//                                                even when the client only moved it out of the way.)
//   tap the fennec                             → capture of the whole screen
//   drag it onto the ✕ at the bottom            → bubble closed
// The capture goes to Tchipa (MainActivity, action LENS + file path) which runs the same search as
// the 📷 button (POST /shop/lens). Screen capture = MediaProjection: Android asks the user once per
// session ("Commencer"); when the session ends (screen locked, stopped from the status bar…), the next
// tap asks again through FennecPermissionActivity. The virtual display stays attached to no surface
// between captures, so nothing is recorded while the fennec just sits there.
@RequiresApi(Build.VERSION_CODES.O)
class FennecService : Service() {
    companion object {
        const val ACTION_START = "com.nearpay.app.fennec.START"     // consent given from the app
        const val ACTION_CONSENT = "com.nearpay.app.fennec.CONSENT" // consent given for a pending capture
        const val ACTION_STOP = "com.nearpay.app.fennec.STOP"
        const val ACTION_SEARCH_DONE = "com.nearpay.app.fennec.SEARCH_DONE" // LensScreen has its results
        const val EXTRA_FOUND = "found"
        const val EXTRA_CODE = "code"
        const val EXTRA_DATA = "data"
        const val EXTRA_CAPTURE = "capture"
        const val LENS_ACTION = "com.nearpay.app.LENS"
        const val LENS_EXTRA = "lens_path"
        @Volatile var running = false
        private const val CHANNEL = "fennec"
        private const val NOTIF_ID = 7301
        private const val MAX_W = 720            // server limit 300 KB: 720 px JPEG q70 ≈ 60-150 KB
        private const val MAX_H = 1280
    }

    private lateinit var wm: WindowManager
    private val main = Handler(Looper.getMainLooper())
    private var bubble: ImageView? = null
    private var bubbleLp: WindowManager.LayoutParams? = null
    private var closeView: TextView? = null
    private var askView: View? = null            // « Chercher cet article ? » next to the fennec
    private var ringView: View? = null           // ring where the fennec was let go
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var lastImage: Image? = null         // newest frame, only touched on the main thread
    private var pendingDrop: Point? = null       // capture waiting for a new consent
    private var capturing = false
    // Fox animation state (see "The fox animations" below).
    private var hiding = false                   // eyes covered while Tchipa searches
    private var coverDone = false                // the "cover" clip has finished, "hold" is looping
    private var pendingFound: Boolean? = null    // search ended while "cover" was still playing

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(WindowManager::class.java)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_START, ACTION_CONSENT -> {
                goForeground()   // Android 14: before getMediaProjection()
                val code = intent.getIntExtra(EXTRA_CODE, 0)
                val data = consentData(intent)
                if (code == Activity.RESULT_OK && data != null) setupProjection(code, data)
                if (bubble == null) showBubble()
                running = true
                if (intent.action == ACTION_CONSENT) {
                    val drop = pendingDrop
                    pendingDrop = null
                    // Let the consent dialog fade out first, or it ends up in the capture.
                    main.postDelayed({ capture(drop) }, 700)
                }
            }
            ACTION_STOP -> stopSelf()
            ACTION_SEARCH_DONE -> searchDone(intent.getBooleanExtra(EXTRA_FOUND, false))
            else -> if (!running) stopSelf()
        }
        return START_NOT_STICKY
    }

    @Suppress("DEPRECATION")
    private fun consentData(i: Intent): Intent? =
        if (Build.VERSION.SDK_INT >= 33) i.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        else i.getParcelableExtra(EXTRA_DATA)

    override fun onDestroy() {
        running = false
        main.removeCallbacksAndMessages(null)
        bubble?.let { runCatching { wm.removeView(it) } }
        closeView?.let { runCatching { wm.removeView(it) } }
        hideAsk()
        bubble = null
        closeView = null
        releaseProjection(stop = true)
        super.onDestroy()
    }

    // ── Notification (required for a foreground service) ──
    private fun goForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Fennec Tchipa", NotificationManager.IMPORTANCE_MIN))
        val stop = PendingIntent.getService(this, 1,
            Intent(this, FennecService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_fennec_notif)
            .setContentTitle("Le fennec Tchipa est actif")
            .setContentText("Fais-le glisser sur un article pour le trouver moins cher")
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Fermer", stop).build())
            .build()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        } else {
            startForeground(NOTIF_ID, n)
        }
    }

    // ── Screen capture ──
    @Suppress("DEPRECATION")
    private fun screenSize(): Point {
        return if (Build.VERSION.SDK_INT >= 30) {
            val b = wm.maximumWindowMetrics.bounds
            Point(b.width(), b.height())
        } else {
            val p = Point()
            wm.defaultDisplay.getRealSize(p)
            p
        }
    }

    private fun setupProjection(code: Int, data: Intent) {
        releaseProjection(stop = true)
        val mp = try {
            getSystemService(MediaProjectionManager::class.java).getMediaProjection(code, data)
        } catch (e: Exception) { null } ?: return
        mp.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() { main.post { releaseProjection(stop = false) } }
        }, main)
        val size = screenSize()
        val r = ImageReader.newInstance(size.x, size.y, PixelFormat.RGBA_8888, 3)
        r.setOnImageAvailableListener({ rr ->
            val img = try { rr.acquireLatestImage() } catch (e: Exception) { null }
            if (img != null) { lastImage?.close(); lastImage = img }
        }, main)
        projection = mp
        reader = r
        // No surface until a capture is asked for: nothing is rendered in between.
        display = try {
            mp.createVirtualDisplay("tchipa-fennec", size.x, size.y, resources.displayMetrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, null, null, main)
        } catch (e: Exception) { null }
        if (display == null) releaseProjection(stop = true)
    }

    private fun releaseProjection(stop: Boolean) {
        lastImage?.close(); lastImage = null
        display?.release(); display = null
        reader?.close(); reader = null
        val p = projection
        projection = null
        if (stop) runCatching { p?.stop() }
    }

    // drop = screen point under the fennec when it was let go; null = whole screen.
    private fun capture(drop: Point?) {
        if (capturing) return
        val d = display
        val r = reader
        if (projection == null || d == null || r == null) { askConsent(drop); return }
        capturing = true
        stopFox()
        lastImage?.close(); lastImage = null
        d.surface = r.surface
        // Hide the fennec just after: the screen changes, so a fresh frame without it is produced.
        main.postDelayed({ bubble?.visibility = View.INVISIBLE }, 40)
        main.postDelayed({ grab(drop, 0) }, 420)
    }

    private fun grab(drop: Point?, attempt: Int) {
        val img = lastImage
        if (img == null && attempt < 2) { main.postDelayed({ grab(drop, attempt + 1) }, 350); return }
        lastImage = null
        display?.surface = null
        bubble?.visibility = View.VISIBLE
        capturing = false
        if (img == null) { toast("Capture impossible, réessaie"); return }
        val file = try {
            val bmp = toBitmap(img)
            img.close()
            save(bmp, drop)
        } catch (e: Exception) {
            runCatching { img.close() }
            null
        }
        if (file == null) { toast("Capture impossible, réessaie"); scheduleWink(); return }
        toast("🦊 Je cherche cet article…")
        startHiding()
        openTchipa(file)
    }

    private fun toBitmap(img: Image): Bitmap {
        val plane = img.planes[0]
        val pxStride = plane.pixelStride
        val rowPadding = plane.rowStride - pxStride * img.width
        val full = Bitmap.createBitmap(img.width + rowPadding / pxStride, img.height, Bitmap.Config.ARGB_8888)
        full.copyPixelsFromBuffer(plane.buffer)
        return if (rowPadding == 0) full else Bitmap.createBitmap(full, 0, 0, img.width, img.height)
    }

    private fun save(bmp: Bitmap, drop: Point?): File {
        val w = bmp.width
        val h = bmp.height
        val area = if (drop == null) Rect(0, 0, w, h) else {
            // Area around the drop point: most of the width, about half the height.
            val cw = (w * 0.92).toInt()
            val ch = (h * 0.55).toInt()
            val l = (drop.x - cw / 2).coerceIn(0, w - cw)
            val t = (drop.y - ch / 2).coerceIn(0, h - ch)
            Rect(l, t, l + cw, t + ch)
        }
        var out = Bitmap.createBitmap(bmp, area.left, area.top, area.width(), area.height())
        val k = minOf(1.0, MAX_W.toDouble() / out.width, MAX_H.toDouble() / out.height)
        if (k < 1.0) out = Bitmap.createScaledBitmap(out, (out.width * k).toInt(), (out.height * k).toInt(), true)
        var bytes = jpeg(out, 70)
        if (bytes.size > 290_000) bytes = jpeg(out, 50)
        cacheDir.listFiles { f -> f.name.startsWith("fennec_") }?.forEach { it.delete() }
        val f = File(cacheDir, "fennec_${System.currentTimeMillis()}.jpg")
        f.writeBytes(bytes)
        return f
    }

    private fun jpeg(b: Bitmap, q: Int): ByteArray =
        ByteArrayOutputStream().also { b.compress(Bitmap.CompressFormat.JPEG, q, it) }.toByteArray()

    private fun askConsent(drop: Point?) {
        pendingDrop = drop
        startActivity(Intent(this, FennecPermissionActivity::class.java)
            .putExtra(EXTRA_CAPTURE, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
    }

    // Into Tchipa's existing task when there is one (MainActivity is singleTop → onNewIntent),
    // so a second Flutter screen is never stacked.
    private fun openTchipa(file: File) {
        val i = Intent(this, MainActivity::class.java)
            .setAction(LENS_ACTION)
            .putExtra(LENS_EXTRA, file.absolutePath)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val task = getSystemService(ActivityManager::class.java).appTasks
            .firstOrNull { it.taskInfo.baseActivity?.className == MainActivity::class.java.name }
        try {
            if (task != null) {
                task.moveToFront()
                task.startActivity(this, i, null)
            } else {
                startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }
        } catch (e: Exception) {
            runCatching { startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        }
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    // ── The bubble ──
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun showBubble() {
        val size = dp(62)
        val screen = screenSize()
        val v = ImageView(this).apply {
            setImageResource(R.drawable.fennec_bubble)
            elevation = dp(6).toFloat()
            contentDescription = "Fennec Tchipa : recherche par photo"
        }
        val lp = WindowManager.LayoutParams(size, size,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            x = screen.x - size - dp(8)
            y = screen.y / 3
        }
        val slop = ViewConfiguration.get(this).scaledTouchSlop
        var downX = 0f
        var downY = 0f
        var startX = 0
        var startY = 0
        var dragging = false
        v.setOnTouchListener { _, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = e.rawX; downY = e.rawY; startX = lp.x; startY = lp.y; dragging = false
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = e.rawX - downX
                    val dy = e.rawY - downY
                    if (!dragging && hypot(dx, dy) > slop) { dragging = true; hideAsk(); showClose() }
                    if (dragging) {
                        lp.x = startX + dx.toInt()
                        lp.y = startY + dy.toInt()
                        runCatching { wm.updateViewLayout(v, lp) }
                        closeView?.alpha = if (nearClose(lp, size)) 1f else 0.6f
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    val up = e.actionMasked == MotionEvent.ACTION_UP
                    if (!dragging) {
                        if (up) { hideAsk(); capture(null) }
                    } else {
                        val close = up && nearClose(lp, size)
                        hideClose()
                        if (close) {
                            stopSelf()
                        } else {
                            val drop = Point(lp.x + size / 2, lp.y + size / 2)
                            // Back to the nearest side, out of the way.
                            lp.x = if (drop.x < screenSize().x / 2) dp(6) else screenSize().x - size - dp(6)
                            runCatching { wm.updateViewLayout(v, lp) }
                            if (up && !capturing && !hiding) askSearch(drop)
                        }
                    }
                }
            }
            true
        }
        addCloseTarget()   // added first, so the fennec is drawn above it
        wm.addView(v, lp)
        bubble = v
        bubbleLp = lp
        scheduleWink()
    }

    // ── The fox animations ──
    // res/raw/fox_*.webp, all cut from one Seedance clip of the bubble image (first and last frame =
    // fennec_bubble.png, so every clip starts and ends on the still image):
    //   fox_wink     idle, every 12-22 s
    //   fox_cover    ears folded over the eyes once the capture is sent ("I daren't look at that price")
    //   fox_hold     eyes still covered, loops while Tchipa searches
    //   fox_reveal   ears up, big grin with the little teeth: results found
    //   fox_uncover  ears up without the grin: nothing found, error, or no answer within 25 s
    // AnimatedImageDrawable = Android 9+. Older phones keep the still image.
    private val winkTick = Runnable {
        if (!hiding && !capturing) play(R.raw.fox_wink) { scheduleWink() } else scheduleWink()
    }
    private val hideTimeout = Runnable { searchDone(false) }

    private fun scheduleWink() {
        main.removeCallbacks(winkTick)
        main.postDelayed(winkTick, (12_000L..22_000L).random())
    }

    private fun stopFox() {
        main.removeCallbacks(winkTick)
        main.removeCallbacks(hideTimeout)
        hiding = false
        pendingFound = null
        bubble?.setImageResource(R.drawable.fennec_bubble)
    }

    private fun startHiding() {
        main.removeCallbacks(winkTick)
        hiding = true
        coverDone = false
        pendingFound = null
        main.postDelayed(hideTimeout, 25_000)
        play(R.raw.fox_cover) {
            coverDone = true
            val f = pendingFound
            if (f != null) finishHiding(f) else play(R.raw.fox_hold, loop = true)
        }
    }

    private fun searchDone(found: Boolean) {
        if (!hiding) return
        main.removeCallbacks(hideTimeout)
        if (coverDone) finishHiding(found) else pendingFound = found
    }

    private fun finishHiding(found: Boolean) {
        hiding = false
        pendingFound = null
        play(if (found) R.raw.fox_reveal else R.raw.fox_uncover) { scheduleWink() }
    }

    // Plays one clip on the bubble; `then` runs when it ends (never for a loop). A clip that cannot
    // be played (Android < 9, decode error) is skipped as if it had ended at once.
    private fun play(res: Int, loop: Boolean = false, then: (() -> Unit)? = null) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P || !playAnimated(res, loop, then)) then?.invoke()
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private fun playAnimated(res: Int, loop: Boolean, then: (() -> Unit)?): Boolean {
        val v = bubble ?: return false
        val d = try {
            ImageDecoder.decodeDrawable(ImageDecoder.createSource(resources, res))
        } catch (e: Exception) { null }
        if (d !is AnimatedImageDrawable) return false
        d.repeatCount = if (loop) AnimatedImageDrawable.REPEAT_INFINITE else 0
        if (!loop) d.registerAnimationCallback(object : Animatable2.AnimationCallback() {
            override fun onAnimationEnd(drawable: Drawable?) {
                // Ignore a clip that was replaced in the meantime (capture, new state…).
                if (bubble?.drawable !== d) return
                bubble?.setImageResource(R.drawable.fennec_bubble)
                then?.invoke()
            }
        })
        v.setImageDrawable(d)
        d.start()
        return true
    }

    // ── « Chercher cet article ? » after a drop ──
    private val askTimeout = Runnable { hideAsk() }

    private fun askSearch(drop: Point) {
        hideAsk()
        val ringSize = dp(84)
        val ring = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.argb(40, 255, 106, 0))
                setStroke(dp(3), Color.rgb(255, 106, 0))
            }
        }
        runCatching { wm.addView(ring, overlayLp(ringSize, ringSize, drop.x - ringSize / 2, drop.y - ringSize / 2, touchable = false)) }
        ringView = ring
        fun button(label: String, primary: Boolean, onTap: () -> Unit) = TextView(this).apply {
            text = label
            textSize = 14f
            setTypeface(typeface, android.graphics.Typeface.BOLD)
            setTextColor(if (primary) Color.WHITE else Color.rgb(30, 30, 30))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = GradientDrawable().apply {
                cornerRadius = dp(16).toFloat()
                setColor(if (primary) Color.rgb(255, 106, 0) else Color.rgb(242, 242, 242))
            }
            setOnClickListener { onTap() }
        }
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(10), dp(8), dp(10), dp(8))
            elevation = dp(8).toFloat()
            background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(16).toFloat() }
            addView(TextView(this@FennecService).apply {
                text = "Chercher cet article ?"
                textSize = 14f
                setTextColor(Color.rgb(30, 30, 30))
                setPadding(dp(2), 0, dp(8), 0)
            })
            addView(button("Oui", true) { hideAsk(); capture(drop) })
            addView(View(this@FennecService), LinearLayout.LayoutParams(dp(6), 1))
            addView(button("Non", false) { hideAsk() })
        }
        box.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        val b = bubbleLp ?: return
        val size = dp(62)
        val s = screenSize()
        val x = if (b.x > s.x / 2) (b.x - box.measuredWidth - dp(6)).coerceAtLeast(dp(4)) else b.x + size + dp(6)
        val y = (b.y + size / 2 - box.measuredHeight / 2).coerceIn(dp(24), s.y - box.measuredHeight - dp(24))
        runCatching { wm.addView(box, overlayLp(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT, x, y, touchable = true)) }
        askView = box
        main.postDelayed(askTimeout, 7_000)
    }

    private fun hideAsk() {
        main.removeCallbacks(askTimeout)
        askView?.let { runCatching { wm.removeView(it) } }
        ringView?.let { runCatching { wm.removeView(it) } }
        askView = null
        ringView = null
    }

    private fun overlayLp(w: Int, h: Int, x: Int, y: Int, touchable: Boolean) = WindowManager.LayoutParams(w, h,
        WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
            (if (touchable) 0 else WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE),
        PixelFormat.TRANSLUCENT).apply {
        gravity = Gravity.TOP or Gravity.START
        this.x = x
        this.y = y
    }

    private fun closeCenter(): Point {
        val s = screenSize()
        return Point(s.x / 2, s.y - dp(110))
    }

    private fun nearClose(lp: WindowManager.LayoutParams, size: Int): Boolean {
        val c = closeCenter()
        return hypot((lp.x + size / 2 - c.x).toFloat(), (lp.y + size / 2 - c.y).toFloat()) < dp(70)
    }

    private fun addCloseTarget() {
        if (closeView != null) return
        val size = dp(60)
        val c = closeCenter()
        val v = TextView(this).apply {
            text = "✕"
            textSize = 24f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            alpha = 0.6f
            visibility = View.GONE
            background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(0xCC222222.toInt()) }
        }
        val lp = WindowManager.LayoutParams(size, size,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            x = c.x - size / 2
            y = c.y - size / 2
        }
        runCatching { wm.addView(v, lp) }
        closeView = v
    }

    private fun showClose() { closeView?.visibility = View.VISIBLE }

    private fun hideClose() { closeView?.visibility = View.GONE }
}
