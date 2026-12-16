package uk.snapfox.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.text.TextPaint
import android.view.View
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

// Full-screen overlay: each translated line on a light label over its Chinese original. Tap = close.
@SuppressLint("ViewConstructor")
class TranslationOverlay(ctx: Context, private val lines: List<Pair<Rect, String>>, private val onClose: () -> Unit) : View(ctx) {
    private val bg = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.argb(238, 255, 250, 240) }
    private val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.argb(200, 255, 106, 0); style = Paint.Style.STROKE; strokeWidth = 2f
    }
    private val tp = TextPaint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.rgb(20, 20, 20) }
    private val loc = IntArray(2)

    init { setOnClickListener { onClose() } }

    override fun onDraw(canvas: Canvas) {
        // Boxes are in screen pixels; this view may not start at the very top (status bar, cutout).
        getLocationOnScreen(loc)
        val minText = 9 * resources.displayMetrics.scaledDensity
        for ((box, text) in lines) {
            val r = RectF(box).apply { offset(-loc[0].toFloat(), -loc[1].toFloat()); inset(-3f, -2f) }
            // Font size: fill the box height, shrink until the text fits its width (but stay readable,
            // widening the label to the right when needed).
            var size = (r.height() * 0.78f).coerceAtLeast(minText)
            tp.textSize = size
            while (tp.measureText(text) > r.width() && size > minText) { size -= 1f; tp.textSize = size }
            val w = maxOf(r.width(), tp.measureText(text) + 6f)
            val label = RectF(r.left, r.top, minOf(width.toFloat(), r.left + w), maxOf(r.bottom, r.top + size * 1.2f))
            canvas.drawRoundRect(label, 6f, 6f, bg)
            canvas.drawRoundRect(label, 6f, 6f, edge)
            canvas.drawText(text, label.left + 3f, label.centerY() - (tp.ascent() + tp.descent()) / 2, tp)
        }
    }
}
