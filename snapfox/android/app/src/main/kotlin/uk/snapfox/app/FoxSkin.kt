package uk.snapfox.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.drawable.AnimationDrawable
import android.graphics.drawable.BitmapDrawable
import android.telephony.TelephonyManager
import java.io.File
import java.util.Locale

// The fox wears the colours of the country it is used in.
//
// The artwork (res/drawable-nodpi/fox_still.png + res/raw/fox_*.webp strips) is the Algerian fennec:
// left half GREEN, right half WHITE, right ear + star RED, on a sand disc. Each region is recognised by
// hue/saturation and repainted with the flag's colour, keeping the original shading (value channel), so
// the drawing stays the same. Tuned on the real artwork (prototype: Python, same thresholds).
//   A = green half, B = white half (null = stays white, else a light tint), C = red ear + star.
// Country = SIM, then mobile network, then the phone's locale; the user can override it (prefs).
object FoxSkin {
    data class Flag(val a: Int, val b: Int?, val c: Int, val currency: String)

    private fun c(hex: String) = Color.parseColor(hex)
    private val EU = "EUR"
    val FLAGS: Map<String, Flag?> = mapOf(
        "DZ" to null,                                           // the original artwork
        "GB" to Flag(c("#1D3F9A"), null, c("#D0142E"), "GBP"),
        "FR" to Flag(c("#1A4FB5"), null, c("#E8353F"), EU),
        "US" to Flag(c("#2E3A87"), null, c("#C3243A"), "USD"),
        "IT" to Flag(c("#1E9A4C"), null, c("#D52B37"), EU),
        "IE" to Flag(c("#1E9A5C"), null, c("#FF8A3D"), EU),
        "DE" to Flag(c("#2A2A2A"), c("#FFD34D"), c("#E01E1E"), EU),
        "ES" to Flag(c("#C8161E"), c("#FFD23F"), c("#C8161E"), EU),
        "NL" to Flag(c("#C8202E"), null, c("#2A4FA0"), EU),
        "BE" to Flag(c("#2A2A2A"), c("#FFD23F"), c("#E3242B"), EU),
        "PT" to Flag(c("#046A38"), null, c("#DA291C"), EU),
        "PL" to Flag(c("#DC143C"), null, c("#DC143C"), "EUR"),
        "MA" to Flag(c("#C8202E"), null, c("#1F7A45"), "EUR"),
        "TN" to Flag(c("#E70013"), null, c("#E70013"), "EUR"),
        "CA" to Flag(c("#D52B1E"), null, c("#D52B1E"), "USD"),
        "AU" to Flag(c("#1D3F9A"), null, c("#D0142E"), "USD"),
    )
    // Unknown country: SnapFox orange.
    private val DEFAULT = Flag(c("#FF6A00"), null, c("#E04A00"), "USD")

    private const val SKIN_VERSION = 1      // bump when the artwork or the colours change (disk cache)
    const val FRAME_PX = 216
    const val FRAME_MS = 67
    private const val PREFS = "snapfox"
    private const val KEY_COUNTRY = "country"

    fun detectCountry(ctx: Context): String {
        val tm = ctx.getSystemService(TelephonyManager::class.java)
        val iso = listOf(tm?.simCountryIso, tm?.networkCountryIso, Locale.getDefault().country)
            .firstOrNull { !it.isNullOrBlank() && it.length == 2 }
        return (iso ?: "GB").uppercase(Locale.ROOT)
    }

    fun country(ctx: Context): String =
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY_COUNTRY, null) ?: detectCountry(ctx)

    fun setCountry(ctx: Context, iso: String?) {
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().apply {
            if (iso.isNullOrBlank()) remove(KEY_COUNTRY) else putString(KEY_COUNTRY, iso.uppercase(Locale.ROOT))
        }.apply()
    }

    fun flagOf(iso: String): Flag? = if (FLAGS.containsKey(iso)) FLAGS[iso] else DEFAULT

    // GBP for the UK, EUR for the euro area and its neighbours, USD elsewhere.
    fun currency(iso: String): String = flagOf(iso)?.currency ?: when (iso) {
        "AT", "FI", "GR", "LU", "SK", "SI", "EE", "LV", "LT", "MT", "CY", "HR" -> "EUR"
        else -> "USD"
    }

    // ── Recolouring ──
    private val hsv = FloatArray(3)
    private val tgt = FloatArray(3)

    // Returns a new bitmap (or the same one for the original artwork). Synchronized: hsv/tgt are shared.
    @Synchronized
    fun recolor(src: Bitmap, flag: Flag?): Bitmap {
        if (flag == null) return src
        val w = src.width
        val h = src.height
        val px = IntArray(w * h)
        src.getPixels(px, 0, w, 0, 0, w, h)
        val ta = FloatArray(3).also { Color.colorToHSV(flag.a, it) }
        val tc = FloatArray(3).also { Color.colorToHSV(flag.c, it) }
        for (i in px.indices) {
            val p = px[i]
            val alpha = p ushr 24
            if (alpha == 0) continue
            Color.colorToHSV(p, hsv)
            val hue = hsv[0]; val s = hsv[1]; val v = hsv[2]
            px[i] = when {
                s > 0.22f && v > 0.12f && hue in 70f..170f -> paint(alpha, ta, v, 0.78f)
                s > 0.45f && v > 0.25f && (hue <= 8f || hue >= 335f) -> paint(alpha, tc, v, 0.80f)
                flag.b != null && s < 0.16f && v > 0.55f -> tint(p, flag.b, v)
                else -> p
            }
        }
        return Bitmap.createBitmap(px, w, h, Bitmap.Config.ARGB_8888)
    }

    // Target hue/saturation, original shading scaled to the target's brightness. Dark targets (black)
    // are drawn as a shaded charcoal.
    private fun paint(alpha: Int, t: FloatArray, v: Float, refV: Float): Int {
        if (t[2] > 0.2f) {
            tgt[0] = t[0]; tgt[1] = t[1]; tgt[2] = minOf(1f, v * t[2] / refV)
        } else {
            tgt[0] = 0f; tgt[1] = 0f; tgt[2] = v * 0.35f
        }
        return Color.HSVToColor(alpha, tgt)
    }

    // White fur, 45 % towards the colour (a yellow/red fox face would look odd).
    private fun tint(p: Int, col: Int, v: Float): Int {
        val m = 0.45f
        val r = ((1 - m) * Color.red(p) + m * Color.red(col) * v).toInt()
        val g = ((1 - m) * Color.green(p) + m * Color.green(col) * v).toInt()
        val b = ((1 - m) * Color.blue(p) + m * Color.blue(col) * v).toInt()
        return Color.argb(p ushr 24, r, g, b)
    }

    // ── Assets for one country, cached on disk (recolouring all strips takes ~1 s the first time) ──
    val CLIPS = intArrayOf(R.raw.fox_wink, R.raw.fox_cover, R.raw.fox_hold, R.raw.fox_reveal, R.raw.fox_uncover)

    private fun cached(ctx: Context, iso: String, name: String, make: (Flag?) -> Bitmap): Bitmap {
        val flag = flagOf(iso)
        val key = if (flag == null) "orig" else iso
        val f = File(File(ctx.cacheDir, "fox_skin_${SKIN_VERSION}_$key").apply { mkdirs() }, "$name.png")
        if (f.exists()) BitmapFactory.decodeFile(f.absolutePath)?.let { return it }
        val b = make(flag)
        if (flag != null) runCatching { f.outputStream().use { b.compress(Bitmap.CompressFormat.PNG, 100, it) } }
        return b
    }

    // The still fox (~50 ms): fine on the main thread.
    fun still(ctx: Context, iso: String): Bitmap = cached(ctx, iso, "still") { flag ->
        recolor(BitmapFactory.decodeResource(ctx.resources, R.drawable.fox_still,
            BitmapFactory.Options().apply { inScaled = false }), flag)
    }

    // Every clip, frame by frame. Heavy the first time: call off the main thread.
    fun clips(ctx: Context, iso: String): Map<Int, List<Bitmap>> = CLIPS.associateWith { res ->
        val strip = cached(ctx, iso, "clip_$res") { flag ->
            recolor(BitmapFactory.decodeStream(ctx.resources.openRawResource(res)), flag)
        }
        (0 until strip.width / FRAME_PX).map { Bitmap.createBitmap(strip, it * FRAME_PX, 0, FRAME_PX, FRAME_PX) }
    }

    fun animation(ctx: Context, frames: List<Bitmap>, loop: Boolean): AnimationDrawable =
        AnimationDrawable().apply {
            frames.forEach { addFrame(BitmapDrawable(ctx.resources, it), FRAME_MS) }
            isOneShot = !loop
        }
}
