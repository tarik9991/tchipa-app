package uk.snapfox.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

// The mini table shown over the app the user is in (TikTok, Instagram, a shop…) once the fox has
// searched: ~10 offers found on 1688, cheapest first. Each row = photo, title (translated), 1688 price
// in the user's currency and "≈ delivered by SnapFox". A row opens that offer on 1688 (the fox remembers it:
// « Talk to me » there talks about it); its 🦊 opens SnapFox's English page for it; the big button
// opens 1688's own search for the same photo (hundreds of offers, to choose from).
@SuppressLint("SetTextI18n", "ViewConstructor")
class ResultsPanel(
    ctx: Context,
    private val result: SnapApi.Result,
    private val onOpen: (SnapApi.Item) -> Unit,          // the offer on 1688
    private val onDetails: (SnapApi.Item) -> Unit,       // 🦊 SnapFox's page for it (English sheet)
    private val onSeeAll: (String) -> Unit,
    private val onClose: () -> Unit,
) : LinearLayout(ctx) {
    private val main = Handler(Looper.getMainLooper())
    private val titles = ArrayList<TextView>()
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private val orange = Color.rgb(255, 106, 0)

    init {
        orientation = VERTICAL
        background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(18).toFloat() }
        elevation = dp(12).toFloat()
        setPadding(dp(14), dp(10), dp(14), dp(12))

        // Header
        addView(LinearLayout(ctx).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(ctx).apply {
                text = if (result.items.isEmpty()) "🦊 Nothing found on 1688"
                       else "🦊 Found on 1688 · ${result.items.size} matches"
                textSize = 17f
                setTypeface(typeface, Typeface.BOLD)
                setTextColor(Color.rgb(25, 25, 25))
            }, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
            addView(TextView(ctx).apply {
                text = "✕"
                textSize = 20f
                setTextColor(Color.GRAY)
                setPadding(dp(12), dp(4), dp(4), dp(4))
                setOnClickListener { onClose() }
                contentDescription = "Close"
            })
        })
        addView(TextView(ctx).apply {
            text = if (result.items.isEmpty())
                "Try again with the product bigger on the screen, or drop me right on it."
            else "Factory price on 1688 · ≈ delivered to you by SnapFox. Cheapest first."
            textSize = 12.5f
            setTextColor(Color.rgb(110, 110, 110))
            setPadding(0, dp(2), 0, dp(6))
        })
        if (result.items.isNotEmpty()) addView(TextView(ctx).apply {
            text = "⚠️ SnapFox doesn't sell branded goods. Copies of a brand (logo, name or design) are " +
                   "counterfeits: illegal to import and seized by customs."
            textSize = 11.5f
            setTextColor(Color.rgb(122, 72, 0))
            setPadding(dp(10), dp(6), dp(10), dp(6))
            background = GradientDrawable().apply { setColor(Color.rgb(255, 243, 224)); cornerRadius = dp(8).toFloat() }
        }, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply { bottomMargin = dp(6) })

        if (result.items.isNotEmpty()) {
            val list = LinearLayout(ctx).apply { orientation = VERTICAL }
            result.items.forEachIndexed { i, it -> list.addView(row(it, i == 0)) }
            addView(ScrollView(ctx).apply { addView(list); isVerticalScrollBarEnabled = true },
                LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f))
            addView(TextView(ctx).apply {
                text = "See all the offers on 1688  ↗"
                textSize = 15.5f
                setTypeface(typeface, Typeface.BOLD)
                setTextColor(Color.WHITE)
                gravity = Gravity.CENTER
                setPadding(dp(12), dp(13), dp(12), dp(13))
                background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT,
                    intArrayOf(orange, Color.rgb(255, 61, 31))).apply { cornerRadius = dp(12).toFloat() }
                setOnClickListener { result.searchUrl?.let(onSeeAll) ?: onOpen(result.items.first()) }
            }, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply { topMargin = dp(10) })
            addView(TextView(ctx).apply {
                text = "Tap an offer to open it on 1688 (then tap me to translate or talk about it) · 🦊 = details in English"
                textSize = 11.5f
                gravity = Gravity.CENTER
                setTextColor(Color.rgb(130, 130, 130))
                setPadding(0, dp(6), 0, 0)
            })
        }
    }

    private fun row(it: SnapApi.Item, cheapest: Boolean): View {
        val ctx = context
        val r = LinearLayout(ctx).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, dp(7), 0, dp(7))
            setOnClickListener { _ -> onOpen(it) }
            isClickable = true
        }
        val img = ImageView(ctx).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            background = GradientDrawable().apply { setColor(Color.rgb(240, 240, 240)); cornerRadius = dp(8).toFloat() }
            clipToOutline = true
        }
        r.addView(img, LayoutParams(dp(58), dp(58)))
        it.image?.let { url ->
            SnapApi.io.execute {
                val b = SnapApi.bitmap(url, dp(58))
                if (b != null) main.post { img.setImageBitmap(b) }
            }
        }
        val col = LinearLayout(ctx).apply { orientation = VERTICAL; setPadding(dp(10), 0, dp(6), 0) }
        val title = TextView(ctx).apply {
            text = it.title
            textSize = 13.5f
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            setTextColor(Color.rgb(30, 30, 30))
        }
        titles.add(title)
        col.addView(title)
        col.addView(TextView(ctx).apply {
            val lot = if (it.lot > 1) " · lot of ${it.lot}" else ""
            text = "${SnapApi.money(it.priceMinor, result.currency)} on 1688$lot" +
                   (if (cheapest) "  · cheapest" else "")
            textSize = 15f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(if (cheapest) Color.rgb(22, 122, 58) else Color.rgb(25, 25, 25))
        })
        col.addView(TextView(ctx).apply {
            text = "≈ ${SnapApi.money(it.deliveredMinor, result.currency)} delivered" +
                   (if (it.sales > 0) " · ${it.sales} sold" else "")
            textSize = 12f
            setTextColor(Color.rgb(110, 110, 110))
        })
        r.addView(col, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
        r.addView(TextView(ctx).apply {
            text = "🦊"
            textSize = 18f
            setPadding(dp(8), dp(8), dp(4), dp(8))
            contentDescription = "Details in English"
            setOnClickListener { _ -> onDetails(it) }
        })
        r.addView(TextView(ctx).apply { text = "↗"; textSize = 18f; setTextColor(orange); setPadding(dp(4), 0, 0, 0) })
        return r
    }

    // Translated titles arrive after the panel is shown (the model may be downloading).
    fun updateTitles() {
        result.items.forEachIndexed { i, it -> titles.getOrNull(i)?.text = it.title }
    }
}
