package uk.snapfox.app

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

// HTTP for the bubble (runs inside FoxService, so it works while SnapFox's Flutter UI is closed).
object SnapApi {
    // Same VPS as Tchipa for now; api.snapfox.uk once the domain is bought.
    const val BASE = "https://api.tchipa.co.uk"

    data class Item(val id: String, val titleCn: String, var title: String, val image: String?, val lot: Int,
                    val priceCny: Double, val priceMinor: Long, val deliveredMinor: Long, val sales: Int,
                    val url: String)
    data class Result(val currency: String, val items: List<Item>, val searchId: String?) {
        // 1688's own search for the same photo (hundreds of offers), via the server's redirect, so the
        // target can change without a new APK.
        val searchUrl: String? get() = searchId?.let { "$BASE/sf/go/$it" }
    }

    // SnapFox's own page for an offer (English sheet, variants, delivered price, ask the fox).
    fun productUrl(item: Item, currency: String) = "$BASE/sf/o/${item.id}?c=$currency&l=$lang"

    // Phone language if the server translates to it, else English.
    val lang: String = java.util.Locale.getDefault().language.takeIf {
        it in setOf("en", "fr", "es", "it", "de", "nl", "pt", "pl", "ar") } ?: "en"

    val io = Executors.newFixedThreadPool(4)

    // POST /sf/lens?currency=GBP&lang=en, body = JPEG. Throws with a message for the user.
    fun lens(jpeg: ByteArray, currency: String): Result {
        val c = URL("$BASE/sf/lens?currency=$currency&lang=$lang").openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 15_000
            c.readTimeout = 60_000
            c.doOutput = true
            c.setRequestProperty("Content-Type", "image/jpeg")
            c.outputStream.use { it.write(jpeg) }
            val code = c.responseCode
            val body = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.readText() ?: ""
            val j = runCatching { JSONObject(body) }.getOrNull()
            if (code != 200 || j == null) {
                throw RuntimeException(when (code) {
                    429 -> "Too many searches — try again in a little while"
                    413 -> "Picture too large"
                    else -> "Search unavailable, try again in a moment"
                })
            }
            val arr = j.getJSONArray("items")
            val items = (0 until arr.length()).map {
                val o = arr.getJSONObject(it)
                Item(o.getString("id"), o.optString("title_cn"), o.optString("title").ifBlank { o.optString("title_cn") },
                     o.optString("image").ifBlank { null }, o.optInt("lot", 1), o.optDouble("price_cny"),
                     o.optLong("price_minor"), o.optLong("delivered_minor"), o.optInt("sales"), o.getString("url"))
            }
            return Result(j.optString("currency", currency), items, j.optString("search_id").ifBlank { null })
        } finally {
            c.disconnect()
        }
    }

    // POST /sf/ask → the fox's answer. offerId = the product being discussed (null = in general, with
    // `context` = the last search's offers). history = (user|fox, text). Throws with a message for the user.
    fun ask(question: String, history: List<Pair<String, String>>, offerId: String?, context: String?, currency: String): String {
        val c = URL("$BASE/sf/ask").openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 15_000
            c.readTimeout = 60_000
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            val h = org.json.JSONArray()
            history.takeLast(6).forEach { (who, t) ->
                h.put(JSONObject().put("role", if (who == "user") "user" else "assistant").put("content", t))
            }
            val body = JSONObject().put("question", question).put("l", lang).put("c", currency).put("history", h)
            if (offerId != null) body.put("id", offerId)
            if (!context.isNullOrBlank()) body.put("context", context)
            c.outputStream.use { it.write(body.toString().toByteArray()) }
            val code = c.responseCode
            val text = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.readText() ?: ""
            val j = runCatching { JSONObject(text) }.getOrNull()
            if (code != 200 || j == null) throw RuntimeException(j?.optString("error")?.ifBlank { null }
                ?: "I can't think right now, try again in a moment")
            return j.getString("answer")
        } finally {
            c.disconnect()
        }
    }

    // POST /sf/translate {texts, lang} → translations in the same order. Throws on any failure.
    fun translate(texts: List<String>): List<String> {
        val c = URL("$BASE/sf/translate").openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 15_000
            c.readTimeout = 45_000
            c.doOutput = true
            c.setRequestProperty("Content-Type", "application/json")
            val body = JSONObject().put("lang", lang).put("texts", org.json.JSONArray(texts))
            c.outputStream.use { it.write(body.toString().toByteArray()) }
            if (c.responseCode != 200) throw RuntimeException("translate HTTP ${c.responseCode}")
            val arr = JSONObject(c.inputStream.bufferedReader().readText()).getJSONArray("texts")
            if (arr.length() != texts.size) throw RuntimeException("translate: wrong count")
            return (0 until arr.length()).map { arr.getString(it) }
        } finally {
            c.disconnect()
        }
    }

    fun bitmap(url: String, maxPx: Int): Bitmap? = runCatching {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 10_000
        c.readTimeout = 15_000
        // 1688's image CDN answers without a referer; a browser UA avoids the odd 403.
        c.setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36")
        val bytes = c.inputStream.use { it.readBytes() }
        c.disconnect()
        val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, o)
        var s = 1
        while (o.outWidth / (s * 2) >= maxPx && o.outHeight / (s * 2) >= maxPx) s *= 2
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = s })
    }.getOrNull()

    // "£4.86" / "4,86 €" / "$4.86" from minor units.
    fun money(minor: Long, currency: String): String {
        val f = java.text.NumberFormat.getCurrencyInstance(when (currency) {
            "GBP" -> java.util.Locale.UK
            "EUR" -> java.util.Locale.FRANCE
            else -> java.util.Locale.US
        })
        f.currency = java.util.Currency.getInstance(currency)
        return f.format(minor / 100.0)
    }
}
