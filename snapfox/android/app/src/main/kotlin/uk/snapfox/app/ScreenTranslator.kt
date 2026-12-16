package uk.snapfox.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.StaticLayout
import android.text.TextPaint
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.google.mlkit.common.model.DownloadConditions
import com.google.mlkit.nl.translate.TranslateLanguage
import com.google.mlkit.nl.translate.Translation
import com.google.mlkit.nl.translate.Translator
import com.google.mlkit.nl.translate.TranslatorOptions
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import java.util.Locale

// Translation of a 1688 page on screen (browser or 1688 app), entirely on the phone:
//   screenshot → ML Kit Chinese OCR (lines + their boxes) → 1688 glossary → ML Kit zh→user's language
//   → TranslationOverlay draws each translation over the Chinese line it replaces.
// The translation model (~30 MB) is downloaded once, the first time.
// ML Kit alone is literal on 1688 jargon (包邮 → "package mail"), so known terms are replaced before
// translating: Latin text goes through the translator unchanged.
class ScreenTranslator(ctx: Context) {
    data class Line(val box: Rect, val text: String)

    val targetLang: String = TranslateLanguage.fromLanguageTag(Locale.getDefault().language)
        ?.takeIf { it != TranslateLanguage.CHINESE } ?: TranslateLanguage.ENGLISH

    private val recognizer = TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build())
    private val translator: Translator = Translation.getClient(TranslatorOptions.Builder()
        .setSourceLanguage(TranslateLanguage.CHINESE).setTargetLanguage(targetLang).build())
    private var modelReady = false
    private val cache = HashMap<String, String>()

    companion object {
        private val HAN = Regex("\\p{IsHan}")
        // Longest first, so 一件代发 wins over 一件.
        val GLOSSARY_EN: List<Pair<String, String>> = listOf(
            "一件代发" to "dropshipping (single piece OK)", "支持一件代发" to "dropshipping supported",
            "包邮" to "free shipping in China", "全国包邮" to "free shipping in China", "现货" to "in stock",
            "预售" to "pre-order", "起批量" to "minimum order", "起批" to "minimum order", "起订量" to "minimum order",
            "混批" to "mixed sizes/colours allowed", "库存" to "stock", "已售" to "sold", "成交" to "sold",
            "月销" to "monthly sales", "回头率" to "repeat-buyer rate", "48小时发货" to "ships within 48 h",
            "24小时发货" to "ships within 24 h", "发货" to "ships", "厂家直销" to "factory direct",
            "源头工厂" to "source factory", "实力商家" to "verified power seller", "诚信通" to "TrustPass seller",
            "超级工厂" to "super factory", "颜色" to "colour", "尺码" to "size", "规格" to "variant",
            "偏小" to "runs small", "偏大" to "runs large", "均码" to "one size", "加绒" to "fleece-lined",
            "加厚" to "thickened", "新款" to "new style", "爆款" to "best seller", "批发" to "wholesale",
            "采购" to "purchase", "加采购车" to "add to purchase cart", "立即订购" to "order now",
            "联系供应商" to "contact supplier", "旺旺" to "seller chat", "退换货" to "returns/exchanges",
            "七天无理由" to "7-day no-reason returns", "运费" to "shipping fee",   // no single characters: 件 is also in 条件
        ).sortedByDescending { it.first.length }
    }

    fun close() {
        recognizer.close()
        translator.close()
    }

    private fun ensureModel(then: (Boolean) -> Unit) {
        if (modelReady) return then(true)
        translator.downloadModelIfNeeded(DownloadConditions.Builder().build())
            .addOnSuccessListener { modelReady = true; then(true) }
            .addOnFailureListener { then(false) }
    }

    private fun preGlossary(s: String): String {
        if (targetLang != TranslateLanguage.ENGLISH) return s
        var out = s
        for ((zh, en) in GLOSSARY_EN) if (out.contains(zh)) out = out.replace(zh, " $en ")
        return out.replace(Regex("\\s+"), " ").trim()
    }

    // Translates every string (results are in the same order). Strings without Chinese pass unchanged.
    // onModel = the model is being downloaded (first use), to tell the user why it takes a while.
    fun translateAll(texts: List<String>, onModel: () -> Unit = {}, done: (List<String>?) -> Unit) {
        if (!modelReady) onModel()
        ensureModel { ok ->
            if (!ok) return@ensureModel done(null)
            val out = arrayOfNulls<String>(texts.size)
            var left = texts.size
            if (left == 0) return@ensureModel done(emptyList())
            texts.forEachIndexed { i, t ->
                val finish = { r: String -> out[i] = r; if (--left == 0) done(out.map { it ?: "" }) }
                val pre = preGlossary(t)
                when {
                    !HAN.containsMatchIn(t) -> finish(t)
                    !HAN.containsMatchIn(pre) -> finish(pre)
                    cache.containsKey(pre) -> finish(cache.getValue(pre))
                    else -> translator.translate(pre)
                        .addOnSuccessListener { r -> cache[pre] = r; finish(r) }
                        .addOnFailureListener { finish(t) }
                }
            }
        }
    }

    // OCR → lines that contain Chinese, with their boxes in screenshot pixels.
    // err = the failure's message (shown to the user, to tell us what went wrong).
    fun ocr(bmp: Bitmap, done: (List<Line>?, String?) -> Unit) {
        try {
            recognizer.process(InputImage.fromBitmap(bmp, 0))
                .addOnSuccessListener { text ->
                    done(text.textBlocks.flatMap { it.lines }
                        .mapNotNull { l -> l.boundingBox?.let { Line(it, l.text) } }
                        .filter { HAN.containsMatchIn(it.text) }, null)
                }
                .addOnFailureListener { e -> done(null, e.message ?: e.javaClass.simpleName) }
        } catch (e: Throwable) {
            done(null, e.message ?: e.javaClass.simpleName)
        }
    }
}

// Full-screen overlay, Google Lens style: each Chinese line is covered with the page's own background
// colour (sampled around it on the screenshot) and its translation is written in its place, in a clean
// font that fits the line's box (wrapping, shrinking, or growing the label a little when the English is
// longer). Fades in. Bottom pill: « Original » / « Translated » to compare, ✕ to close. Tap elsewhere =
// close.
@SuppressLint("ViewConstructor")
class TranslationOverlay(ctx: Context, shot: Bitmap, lines: List<Pair<Rect, String>>, private val onClose: () -> Unit) :
    FrameLayout(ctx) {
    private class Label(val area: RectF, val bg: Int, val layout: StaticLayout)

    private val density = resources.displayMetrics.density
    private val labels: List<Label>
    private val page: View
    private var showingOriginal = false

    init {
        val font = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        val screenW = resources.displayMetrics.widthPixels.toFloat()
        labels = lines.mapNotNull { (box, text) ->
            if (text.isBlank() || box.width() < 4 || box.height() < 4) return@mapNotNull null
            val bg = backgroundAround(shot, box)
            val ink = if (luminance(bg) > 0.55) Color.rgb(17, 17, 17) else Color.WHITE
            makeLabel(RectF(box), text, bg, ink, font, screenW)
        }
        page = object : View(ctx) {
            private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
            private val loc = IntArray(2)
            override fun onDraw(canvas: Canvas) {
                // Boxes are in screen pixels; this view may not start at the very top (status bar, cutout).
                getLocationOnScreen(loc)
                canvas.save()
                canvas.translate(-loc[0].toFloat(), -loc[1].toFloat())
                val r = 3 * density
                for (l in labels) {
                    bgPaint.color = l.bg
                    canvas.drawRoundRect(l.area, r, r, bgPaint)
                    canvas.save()
                    canvas.translate(l.area.left + PAD_X * density,
                        l.area.top + (l.area.height() - l.layout.height) / 2f)
                    l.layout.draw(canvas)
                    canvas.restore()
                }
                canvas.restore()
            }
        }.apply { setOnClickListener { onClose() } }
        addView(page, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
        addView(pill(ctx), LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = (56 * density).toInt() })
        alpha = 0f
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        animate().alpha(1f).setDuration(220).start()
    }

    private fun pill(ctx: Context): View {
        val dp = { v: Int -> (v * density).toInt() }
        val toggle = TextView(ctx)
        fun refresh() {
            toggle.text = if (showingOriginal) "文→A  Translated" else "文  Original"
        }
        toggle.apply {
            textSize = 14f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(Color.WHITE)
            setPadding(dp(16), dp(10), dp(12), dp(10))
            setOnClickListener {
                showingOriginal = !showingOriginal
                page.animate().alpha(if (showingOriginal) 0f else 1f).setDuration(160).start()
                refresh()
            }
        }
        refresh()
        val close = TextView(ctx).apply {
            text = "✕"
            textSize = 15f
            setTextColor(Color.argb(220, 255, 255, 255))
            setPadding(dp(12), dp(10), dp(16), dp(10))
            setOnClickListener { onClose() }
            contentDescription = "Close the translation"
        }
        return LinearLayout(ctx).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            elevation = 8 * density
            background = GradientDrawable().apply {
                setColor(Color.argb(235, 32, 32, 36)); cornerRadius = 24 * density
            }
            addView(toggle)
            addView(View(ctx).apply { setBackgroundColor(Color.argb(70, 255, 255, 255)) },
                LinearLayout.LayoutParams(dp(1), dp(20)))
            addView(close)
        }
    }

    // Font size: about the height of the Chinese line, shrunk until the translation fits the box (on
    // several lines if the box is tall enough). If it still doesn't fit at the minimum size, the label
    // grows to the right (up to the screen edge), then downwards.
    private fun makeLabel(box: RectF, text: String, bg: Int, ink: Int, font: Typeface, screenW: Float): Label {
        val padX = PAD_X * density
        val minSize = 9.5f * density
        val tp = TextPaint(Paint.ANTI_ALIAS_FLAG).apply { color = ink; typeface = font }
        val area = RectF(box).apply { inset(-2 * density, -1.5f * density) }
        var size = (box.height() * 0.68f).coerceIn(minSize, 22 * density)
        var layout: StaticLayout
        while (true) {
            tp.textSize = size
            layout = layout(text, tp, (area.width() - 2 * padX).toInt().coerceAtLeast(1))
            if (layout.height <= area.height() + 1 && maxLineWidth(layout) <= area.width() - 2 * padX + 1) break
            if (size <= minSize) break
            size = maxOf(minSize, size - 0.5f * density)
        }
        if (layout.height > area.height()) {
            area.right = maxOf(area.right, minOf(screenW - 2 * density,
                area.left + tp.measureText(text) + 2 * padX))
            layout = layout(text, tp, (area.width() - 2 * padX).toInt().coerceAtLeast(1))
            if (layout.height > area.height()) area.bottom = area.top + layout.height + 2 * density
        }
        return Label(area, bg, layout)
    }

    private fun layout(text: String, tp: TextPaint, width: Int): StaticLayout =
        StaticLayout.Builder.obtain(text, 0, text.length, tp, width)
            .setLineSpacing(0f, 0.92f).setIncludePad(false).setMaxLines(6)
            .setEllipsize(android.text.TextUtils.TruncateAt.END).build()

    private fun maxLineWidth(l: StaticLayout): Float = (0 until l.lineCount).maxOfOrNull { l.getLineWidth(it) } ?: 0f

    companion object {
        private const val PAD_X = 2f

        // Page colour around a line: pixels sampled on a ring just outside the box; the most common colour
        // (quantised) wins, so a few dark text pixels in the ring don't tint the label.
        fun backgroundAround(b: Bitmap, box: Rect): Int {
            val ring = Rect(box).apply { inset(-3, -3) }
            ring.intersect(0, 0, b.width - 1, b.height - 1)
            val counts = HashMap<Int, Int>()
            val sums = HashMap<Int, IntArray>()
            fun add(x: Int, y: Int) {
                val p = b.getPixel(x, y)
                val key = (Color.red(p) shr 4 shl 8) or (Color.green(p) shr 4 shl 4) or (Color.blue(p) shr 4)
                counts[key] = (counts[key] ?: 0) + 1
                val s = sums.getOrPut(key) { IntArray(3) }
                s[0] += Color.red(p); s[1] += Color.green(p); s[2] += Color.blue(p)
            }
            val stepX = maxOf(1, ring.width() / 24)
            val stepY = maxOf(1, ring.height() / 8)
            for (x in ring.left..ring.right step stepX) { add(x, ring.top); add(x, ring.bottom) }
            for (y in ring.top..ring.bottom step stepY) { add(ring.left, y); add(ring.right, y) }
            val best = counts.maxByOrNull { it.value } ?: return Color.WHITE
            val s = sums.getValue(best.key)
            return Color.rgb(s[0] / best.value, s[1] / best.value, s[2] / best.value)
        }

        fun luminance(c: Int): Double = (0.299 * Color.red(c) + 0.587 * Color.green(c) + 0.114 * Color.blue(c)) / 255.0
    }
}
