package uk.snapfox.app

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Point
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.AnimationDrawable
import android.graphics.drawable.GradientDrawable
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.Image
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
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
import java.io.ByteArrayOutputStream
import kotlin.math.hypot

// 🦊 SnapFox bubble, over every other app. Ported from Tchipa's FennecService, with these changes:
//   • the fox wears the colours of the user's country (FoxSkin);
//   • moving the fox NEVER triggers anything by itself (Tarik, 16/12: Tchipa's fennec searched as soon
//     as it was let go, even when the user only wanted it out of the way). Let go somewhere → it asks
//     « Find this cheaper? » next to a ring marking the spot; tap the fox → small menu
//     (Find it cheaper · Translate this page · Last results);
//   • the search runs here (POST /sf/lens) and the results show as a mini table over the current app
//     (ResultsPanel); a row or the big button opens the offer on 1688 in the browser;
//   • « Translate » = screenshot → on-device OCR + translation → labels over the Chinese text.
// Capture = MediaProjection: Android asks once per session; when the session ends, the next capture
// asks again (FoxPermissionActivity) and the pending action runs after the consent.
class FoxService : Service() {
    companion object {
        const val ACTION_START = "uk.snapfox.app.fox.START"
        const val ACTION_CONSENT = "uk.snapfox.app.fox.CONSENT"
        const val ACTION_STOP = "uk.snapfox.app.fox.STOP"
        const val ACTION_RESKIN = "uk.snapfox.app.fox.RESKIN"     // country changed in the app
        const val ACTION_PHOTO = "uk.snapfox.app.fox.PHOTO"       // search a photo (PhotoActivity), EXTRA_PATH
        const val EXTRA_PATH = "path"
        const val ACTION_VOICE = "uk.snapfox.app.fox.VOICE"       // spoken question (VoiceActivity), EXTRA_TEXT
        const val EXTRA_TEXT = "text"
        const val EXTRA_CODE = "code"
        const val EXTRA_DATA = "data"
        const val EXTRA_CAPTURE = "capture"
        @Volatile var running = false
        private const val CHANNEL = "fox"
        private const val NOTIF_ID = 7302
        private const val MAX_W = 720            // server limit 300 KB: 720 px JPEG q70 ≈ 60-150 KB
        private const val MAX_H = 1280
        private const val ASK_MS = 7_000L        // the « Find this cheaper? » question disappears after
    }

    private sealed class Action {
        data class Search(val drop: Point?) : Action()
        object Translate : Action()
    }

    private lateinit var wm: WindowManager
    private val main = Handler(Looper.getMainLooper())
    private var bubble: ImageView? = null
    private var bubbleLp: WindowManager.LayoutParams? = null
    private var closeView: TextView? = null
    private var chip: View? = null                 // question / menu / hint next to the fox
    private var marker: View? = null               // ring where the fox was let go
    private var panel: ResultsPanel? = null
    private var translation: View? = null
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var lastImage: Image? = null
    private var pending: Action? = null            // action waiting for a new capture consent
    private var capturing = false
    private var busy = false                       // a search or a translation is running
    private var lastResult: SnapApi.Result? = null
    private var translator: ScreenTranslator? = null
    // 💬 Chat in the bubble
    private var chat: ChatPanel? = null
    private val chatLog = ArrayList<Pair<String, String>>()   // (user|fox, text)
    private var chatItem: SnapApi.Item? = null                // product being discussed (last one opened)
    private var chatCurrency = "GBP"
    private var chatBusy = false
    private var tts: android.speech.tts.TextToSpeech? = null
    private var ttsReady = false
    // Fox look
    private var country = "GB"
    private var still: Bitmap? = null
    private var clips: Map<Int, List<Bitmap>> = emptyMap()
    private var hiding = false
    private var coverDone = false
    private var pendingFound: Boolean? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        wm = getSystemService(WindowManager::class.java)
        loadSkin()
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
                    val a = pending
                    pending = null
                    // Let the consent dialog fade out first, or it ends up in the capture.
                    if (a != null) main.postDelayed({ perform(a) }, 700)
                }
            }
            ACTION_RESKIN -> loadSkin()
            ACTION_VOICE -> if (!running) stopSelf() else intent.getStringExtra(EXTRA_TEXT)?.let { q ->
                showChat()
                askFox(q, spoken = true)
            }
            ACTION_PHOTO -> if (!running) stopSelf() else {
                val bmp = intent.getStringExtra(EXTRA_PATH)?.let { runCatching { BitmapFactory.decodeFile(it) }.getOrNull() }
                if (bmp == null) toast("Couldn't read the photo, try again")
                else if (busy || capturing) toast("The fox is already busy, one moment…")
                else { hideChip(); hideMarker(); closePanel(); closeTranslation(); search(bmp, null) }
            }
            ACTION_STOP -> stopSelf()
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
        hideChip(); hideMarker(); closePanel(); closeTranslation(); closeChat()
        tts?.shutdown()
        listOf(bubble, closeView).forEach { v -> v?.let { runCatching { wm.removeView(it) } } }
        bubble = null
        closeView = null
        releaseProjection(stop = true)
        translator?.close()
        super.onDestroy()
    }

    // ── Skin ──
    private fun loadSkin() {
        country = FoxSkin.country(this)
        still = FoxSkin.still(this, country)
        bubble?.setImageBitmap(still)
        val c = country
        SnapApi.io.execute {
            val m = runCatching { FoxSkin.clips(this, c) }.getOrDefault(emptyMap())
            main.post { if (c == country) clips = m }
        }
    }

    // ── Notification (required for a foreground service) ──
    private fun goForeground() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "SnapFox bubble", NotificationManager.IMPORTANCE_MIN))
        val stop = PendingIntent.getService(this, 1,
            Intent(this, FoxService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_fox_notif)
            .setContentTitle("SnapFox is on")
            .setContentText("Drop the fox on a product to find it cheaper on 1688")
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Close", stop).build())
            .build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        else startForeground(NOTIF_ID, n)
    }

    // ── Screen capture ──
    @Suppress("DEPRECATION")
    private fun screenSize(): Point = if (Build.VERSION.SDK_INT >= 30) {
        val b = wm.maximumWindowMetrics.bounds
        Point(b.width(), b.height())
    } else Point().also { wm.defaultDisplay.getRealSize(it) }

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
            mp.createVirtualDisplay("snapfox", size.x, size.y, resources.displayMetrics.densityDpi,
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

    private fun perform(a: Action) {
        when (a) {
            is Action.Search -> capture(a) { bmp -> search(bmp, a.drop) }
            Action.Translate -> capture(a) { bmp -> translate(bmp) }
        }
    }

    // Screenshot WITHOUT any SnapFox view on it, then `then(bitmap)`.
    private fun capture(a: Action, then: (Bitmap) -> Unit) {
        if (capturing || busy) return
        val d = display
        val r = reader
        if (projection == null || d == null || r == null) { askConsent(a); return }
        capturing = true
        hideChip(); hideMarker(); closePanel(); closeTranslation(); closeChat()
        stopFox()
        lastImage?.close(); lastImage = null
        d.surface = r.surface
        // Hide the fox just after: the screen changes, so a fresh frame without it is produced.
        main.postDelayed({ bubble?.visibility = View.INVISIBLE }, 40)
        main.postDelayed({ grab(then, 0) }, 420)
    }

    private fun grab(then: (Bitmap) -> Unit, attempt: Int) {
        val img = lastImage
        if (img == null && attempt < 2) { main.postDelayed({ grab(then, attempt + 1) }, 350); return }
        lastImage = null
        display?.surface = null
        bubble?.visibility = View.VISIBLE
        capturing = false
        val bmp = img?.let { i -> runCatching { toBitmap(i) }.getOrNull().also { i.close() } }
        if (bmp == null) { toast("Couldn't capture the screen, try again"); scheduleWink(); return }
        then(bmp)
    }

    private fun toBitmap(img: Image): Bitmap {
        val plane = img.planes[0]
        val pxStride = plane.pixelStride
        val rowPadding = plane.rowStride - pxStride * img.width
        val full = Bitmap.createBitmap(img.width + rowPadding / pxStride, img.height, Bitmap.Config.ARGB_8888)
        full.copyPixelsFromBuffer(plane.buffer)
        return if (rowPadding == 0) full else Bitmap.createBitmap(full, 0, 0, img.width, img.height)
    }

    private fun askConsent(a: Action) {
        pending = a
        startActivity(Intent(this, FoxPermissionActivity::class.java)
            .putExtra(EXTRA_CAPTURE, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
    }

    // ── Search ──
    private fun jpegFor(bmp: Bitmap, drop: Point?): ByteArray {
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
        return bytes
    }

    private fun jpeg(b: Bitmap, q: Int): ByteArray =
        ByteArrayOutputStream().also { b.compress(Bitmap.CompressFormat.JPEG, q, it) }.toByteArray()

    private fun search(bmp: Bitmap, drop: Point?) {
        busy = true
        startHiding()
        val currency = FoxSkin.currency(country)
        SnapApi.io.execute {
            val res = runCatching { SnapApi.lens(jpegFor(bmp, drop), currency) }
            main.post {
                busy = false
                res.onSuccess { r ->
                    searchDone(r.items.isNotEmpty())
                    lastResult = r
                    chatCurrency = r.currency
                    showPanel(r)
                    translateTitles(r)
                }.onFailure { e ->
                    searchDone(false)
                    toast(e.message ?: "Search unavailable, try again in a moment")
                }
            }
        }
    }

    // Titles come translated from the server; only those still in Chinese (server translator down) go
    // through ML Kit on the phone.
    private fun translateTitles(r: SnapApi.Result) {
        val han = Regex("\\p{IsHan}")
        if (r.items.none { han.containsMatchIn(it.title) }) return
        val t = translator ?: ScreenTranslator(this).also { translator = it }
        t.translateAll(r.items.map { it.titleCn }) { out ->
            if (out == null) return@translateAll
            r.items.forEachIndexed { i, it -> it.title = out[i].ifBlank { it.titleCn } }
            panel?.updateTitles()
        }
    }

    private fun showPanel(r: SnapApi.Result) {
        closePanel()
        val s = screenSize()
        val v = ResultsPanel(this, r, onOpen = { remember(it, r); open1688(it.url) },
            onDetails = { remember(it, r); open1688(SnapApi.productUrl(it, r.currency)) }, onSeeAll = { url -> open1688(url) },
            onClose = { closePanel() })
        val lp = WindowManager.LayoutParams(s.x - dp(16), (s.y * 0.62).toInt(),
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
            y = dp(16)
        }
        runCatching { wm.addView(v, lp) }
        panel = v
        bubbleToFront()
    }

    private fun closePanel() {
        panel?.let { runCatching { wm.removeView(it) } }
        panel = null
    }

    // The offer page in the user's browser (or the 1688 app when it is installed and claims the link).
    // The fox stays on top: a hint says it can translate the page.
    private fun open1688(url: String) {
        closePanel()
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: Exception) {
            toast("No browser found to open 1688"); return
        }
        if (url.contains("1688.com")) main.postDelayed({ showHint("Tap me: translate 文→A or talk about it 💬") }, 1500)
    }

    // ── Translate ──
    // Safety net: OCR / model download that never answers must not lock the fox.
    private val busyTimeout = Runnable { if (busy) { busy = false; toast("Translation took too long, try again") } }

    private fun translate(bmp: Bitmap) {
        // Apps that forbid screenshots (FLAG_SECURE) hand MediaProjection a black frame.
        if (isBlank(bmp)) {
            toast("This app hides its screen from SnapFox. Open the page in your browser instead.")
            return
        }
        busy = true
        main.removeCallbacks(busyTimeout)
        main.postDelayed(busyTimeout, 90_000)
        val t = translator ?: ScreenTranslator(this).also { translator = it }
        toast("🦊 Reading the page…")
        t.ocr(bmp) { lines, err ->
            if (lines == null) { done(); toast("Couldn't read the page ($err)"); return@ocr }
            if (lines.isEmpty()) { done(); toast("No Chinese text on this screen"); return@ocr }
            val texts = lines.map { it.text }
            // Server first (better on 1688 jargon, cached); ML Kit on the phone if it can't be reached.
            SnapApi.io.execute {
                val server = runCatching { SnapApi.translate(texts) }
                main.post {
                    server.onSuccess { out ->
                        done()
                        showTranslation(bmp, lines.mapIndexed { i, l -> l.box to out[i] })
                    }.onFailure {
                        t.translateAll(texts, onModel = { toast("Downloading the translator (first time only)…") }) { out ->
                            done()
                            if (out == null) { toast("Translator unavailable — check your connection"); return@translateAll }
                            showTranslation(bmp, lines.mapIndexed { i, l -> l.box to out[i] })
                        }
                    }
                }
            }
        }
    }

    private fun done() { busy = false; main.removeCallbacks(busyTimeout) }

    // True when nearly every sampled pixel is black.
    private fun isBlank(b: Bitmap): Boolean {
        var dark = 0
        var n = 0
        for (y in 0 until b.height step maxOf(1, b.height / 40)) for (x in 0 until b.width step maxOf(1, b.width / 25)) {
            val p = b.getPixel(x, y)
            n++
            if (Color.red(p) + Color.green(p) + Color.blue(p) < 24) dark++
        }
        return n > 0 && dark > n * 0.98
    }

    private fun showTranslation(shot: Bitmap, lines: List<Pair<Rect, String>>) {
        closeTranslation()
        val s = screenSize()
        val v = TranslationOverlay(this, shot, lines) { closeTranslation() }
        val lp = WindowManager.LayoutParams(s.x, s.y,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            if (Build.VERSION.SDK_INT >= 28) {
                layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }
        runCatching { wm.addView(v, lp) }
        translation = v
        bubbleToFront()
        showHint("Tap anywhere to close · « Original » to compare")
    }

    private fun closeTranslation() {
        translation?.let { runCatching { wm.removeView(it) } }
        translation = null
    }

    private fun toast(msg: String) = Toast.makeText(this, msg, Toast.LENGTH_SHORT).show()

    // ── The bubble ──
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    private fun showBubble() {
        val size = dp(62)
        val screen = screenSize()
        val v = ImageView(this).apply {
            setImageBitmap(still)
            elevation = dp(6).toFloat()
            contentDescription = "SnapFox: find it cheaper on 1688"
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
                    if (!dragging && hypot(dx, dy) > slop) { dragging = true; hideChip(); hideMarker(); showClose() }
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
                        if (up && !busy && !capturing) toggleMenu()
                    } else {
                        val close = up && nearClose(lp, size)
                        hideClose()
                        if (close) {
                            stopSelf()
                        } else {
                            val drop = Point(lp.x + size / 2, lp.y + size / 2)
                            // Back to the nearest side, out of the way. Nothing is searched yet: ask first.
                            lp.x = if (drop.x < screenSize().x / 2) dp(6) else screenSize().x - size - dp(6)
                            runCatching { wm.updateViewLayout(v, lp) }
                            if (up && !busy && !capturing) askSearch(drop)
                        }
                    }
                }
            }
            true
        }
        addCloseTarget()   // added first, so the fox is drawn above it
        wm.addView(v, lp)
        bubble = v
        bubbleLp = lp
        scheduleWink()
    }

    // Views added later are drawn above: put the fox back on top.
    private fun bubbleToFront() {
        val v = bubble ?: return
        val lp = bubbleLp ?: return
        runCatching { wm.removeView(v); wm.addView(v, lp) }
    }

    // ── Question, menu and hints next to the fox ──
    private fun chipButton(label: String, primary: Boolean, onTap: () -> Unit) = TextView(this).apply {
        text = label
        textSize = 14f
        setTypeface(typeface, Typeface.BOLD)
        setTextColor(if (primary) Color.WHITE else Color.rgb(30, 30, 30))
        setPadding(dp(12), dp(8), dp(12), dp(8))
        background = GradientDrawable().apply {
            cornerRadius = dp(16).toFloat()
            setColor(if (primary) Color.rgb(255, 106, 0) else Color.rgb(242, 242, 242))
        }
        setOnClickListener { onTap() }
    }

    private fun showChip(content: View, autoHideMs: Long, touchable: Boolean = true) {
        hideChip()
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(10), dp(8), dp(10), dp(8))
            background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(16).toFloat() }
            elevation = dp(8).toFloat()
            addView(content)
        }
        box.measure(View.MeasureSpec.UNSPECIFIED, View.MeasureSpec.UNSPECIFIED)
        val b = bubbleLp ?: return
        val s = screenSize()
        val size = dp(62)
        val onRight = b.x > s.x / 2
        val lp = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or
                (if (touchable) 0 else WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE),
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            x = if (onRight) (b.x - box.measuredWidth - dp(6)).coerceAtLeast(dp(4)) else b.x + size + dp(6)
            y = (b.y + size / 2 - box.measuredHeight / 2).coerceIn(dp(24), s.y - box.measuredHeight - dp(24))
        }
        runCatching { wm.addView(box, lp) }
        chip = box
        if (autoHideMs > 0) main.postDelayed(chipTimeout, autoHideMs)
    }

    private val chipTimeout = Runnable { hideChip(); hideMarker() }

    private fun hideChip() {
        main.removeCallbacks(chipTimeout)
        chip?.let { runCatching { wm.removeView(it) } }
        chip = null
    }

    private fun showHint(text: String) {
        showChip(TextView(this).apply {
            this.text = text
            textSize = 13.5f
            setTextColor(Color.rgb(30, 30, 30))
        }, 6_000, touchable = false)
    }

    // Let go somewhere: ring on the spot + « Find this cheaper? »
    private fun askSearch(drop: Point) {
        showMarker(drop)
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(this@FoxService).apply {
                text = "Find this cheaper?"
                textSize = 14f
                setTextColor(Color.rgb(30, 30, 30))
                setPadding(dp(2), 0, dp(8), 0)
            })
            addView(chipButton("Yes", true) { hideChip(); hideMarker(); perform(Action.Search(drop)) })
            addView(View(this@FoxService), LinearLayout.LayoutParams(dp(6), 1))
            addView(chipButton("No", false) { hideChip(); hideMarker() })
        }
        showChip(row, ASK_MS)
    }

    private fun showMarker(at: Point) {
        hideMarker()
        val size = dp(84)
        val v = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.argb(40, 255, 106, 0))
                setStroke(dp(3), Color.rgb(255, 106, 0))
            }
        }
        val lp = WindowManager.LayoutParams(size, size,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.START
            x = at.x - size / 2
            y = at.y - size / 2
        }
        runCatching { wm.addView(v, lp) }
        marker = v
    }

    private fun hideMarker() {
        marker?.let { runCatching { wm.removeView(it) } }
        marker = null
    }

    // Tap on the fox: menu (tap again to close it).
    private fun toggleMenu() {
        if (chip != null) { hideChip(); hideMarker(); return }
        val col = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun add(v: View) = col.addView(v, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(6) })
        add(chipButton("🔍  Find it cheaper (whole screen)", true) { hideChip(); perform(Action.Search(null)) })
        add(chipButton("💬  Talk to me", false) { hideChip(); showChat() })
        add(chipButton("文→A  Translate this page", false) { hideChip(); perform(Action.Translate) })
        add(chipButton("📷  Take a photo of a product", false) { hideChip(); openPhoto(gallery = false) })
        add(chipButton("🖼  Search a photo from my gallery", false) { hideChip(); openPhoto(gallery = true) })
        lastResult?.let { r -> add(chipButton("↩  Last results", false) { hideChip(); showPanel(r) }) }
        add(TextView(this).apply {
            text = "Tip: drag me onto a product"
            textSize = 12f
            setTextColor(Color.GRAY)
            gravity = Gravity.CENTER
        })
        showChip(col, 8_000)
    }

    // ── 💬 Chat in the bubble ──
    private fun showChat() {
        if (chat != null) return
        hideChip(); hideMarker(); closePanel()
        val s = screenSize()
        val v = ChatPanel(this, chatItem?.title, chatLog,
            onSend = { askFox(it, spoken = false) },
            onMic = { openVoice() },
            onForgetSubject = { chatItem = null; chatLog.clear(); closeChat(); showChat() },
            onClose = { closeChat() })
        // Focusable (keyboard), touches outside go to the app below. At the top: the keyboard can't hide it.
        val lp = WindowManager.LayoutParams(s.x - dp(16), (s.y * 0.46).toInt(),
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = dp(36)
            softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
        }
        runCatching { wm.addView(v, lp) }
        chat = v
        bubbleToFront()
    }

    private fun closeChat() {
        chat?.let { runCatching { wm.removeView(it) } }
        chat = null
    }

    // The offer the user opens becomes what the fox talks about.
    private fun remember(item: SnapApi.Item, r: SnapApi.Result) {
        if (chatItem?.id != item.id) chatLog.clear()
        chatItem = item
        chatCurrency = r.currency
    }

    // Last search's offers, as text for the fox when no product is open.
    private fun searchContext(): String? = lastResult?.let { r ->
        r.items.take(10).mapIndexed { i, it ->
            "${i + 1}. ${it.title} — ${SnapApi.money(it.priceMinor, r.currency)} on 1688, ≈ ${SnapApi.money(it.deliveredMinor, r.currency)} delivered" +
                (if (it.sales > 0) ", ${it.sales} sold" else "")
        }.joinToString("\n")
    }

    private fun askFox(q: String, spoken: Boolean) {
        val cp = chat ?: return
        if (chatBusy) { toast("One question at a time 🦊"); return }
        chatBusy = true
        cp.add(q, true)
        val wait = cp.add("…", false)
        val history = chatLog.toList()
        val item = chatItem
        val ctx = if (item == null) searchContext() else null
        val cur = chatCurrency
        SnapApi.io.execute {
            val res = runCatching { SnapApi.ask(q, history, item?.id, ctx, cur) }
            main.post {
                chatBusy = false
                res.onSuccess { a ->
                    chatLog.add("user" to q); chatLog.add("fox" to a)
                    chat?.update(wait, a)
                    if (spoken) speak(a)
                }.onFailure { e -> chat?.update(wait, e.message ?: "Oops, try again") }
            }
        }
    }

    private fun openVoice() {
        try {
            startActivity(Intent(this, VoiceActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
        } catch (e: Exception) { toast("Voice typing unavailable") }
    }

    // The fox answers out loud when it was asked out loud (phone's language, no emoji read out).
    private fun speak(text: String) {
        val clean = text.replace(Regex("[\\p{So}\\p{Cn}]"), "").trim()
        val t = tts
        if (t != null && ttsReady) { t.speak(clean, android.speech.tts.TextToSpeech.QUEUE_FLUSH, null, "fox"); return }
        tts = android.speech.tts.TextToSpeech(this) { status ->
            ttsReady = status == android.speech.tts.TextToSpeech.SUCCESS
            if (ttsReady) {
                tts?.language = java.util.Locale.getDefault()
                tts?.speak(clean, android.speech.tts.TextToSpeech.QUEUE_FLUSH, null, "fox")
            }
        }
    }

    // 📷 Camera / gallery (PhotoActivity) → back here with ACTION_PHOTO.
    private fun openPhoto(gallery: Boolean) {
        try {
            startActivity(Intent(this, PhotoActivity::class.java).putExtra(PhotoActivity.EXTRA_GALLERY, gallery)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION))
        } catch (e: Exception) { toast("Camera unavailable") }
    }

    // ── The fox animations (frames recoloured for the country, see FoxSkin) ──
    //   fox_wink idle every 12-22 s · fox_cover ears over the eyes when the search starts · fox_hold loop
    //   while searching · fox_reveal big grin: found · fox_uncover: nothing found / error / 30 s timeout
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
        bubble?.setImageBitmap(still)
    }

    private fun startHiding() {
        main.removeCallbacks(winkTick)
        hiding = true
        coverDone = false
        pendingFound = null
        main.postDelayed(hideTimeout, 30_000)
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

    // Plays one clip on the bubble; `then` runs when it ends (never for a loop). Clips still being
    // recoloured (first start) are skipped as if they had ended at once.
    private fun play(res: Int, loop: Boolean = false, then: (() -> Unit)? = null) {
        val v = bubble
        val frames = clips[res]
        if (v == null || frames.isNullOrEmpty()) { then?.invoke(); return }
        val d: AnimationDrawable = FoxSkin.animation(this, frames, loop)
        v.setImageDrawable(d)
        d.start()
        if (!loop) main.postDelayed({
            if (bubble?.drawable !== d) return@postDelayed   // replaced in the meantime
            bubble?.setImageBitmap(still)
            then?.invoke()
        }, frames.size.toLong() * FoxSkin.FRAME_MS)
    }

    // ── Close target ──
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
