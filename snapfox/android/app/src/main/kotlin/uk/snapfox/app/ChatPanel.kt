package uk.snapfox.app

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.text.TextUtils
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

// 💬 Talk to the fox, right in the bubble (over the app the user is in). Shown at the TOP of the screen so
// the keyboard never hides it. Text field + send, 🎤 (Google's voice typing, see VoiceActivity), ✕.
// `subject` = what the fox is talking about (a product, or null = in general); tap it to forget it.
@SuppressLint("SetTextI18n", "ViewConstructor")
class ChatPanel(
    ctx: Context,
    subject: String?,
    log: List<Pair<String, String>>,          // (user|fox, text), so a reopened chat shows the conversation
    private val onSend: (String) -> Unit,
    private val onMic: () -> Unit,
    private val onForgetSubject: () -> Unit,
    private val onClose: () -> Unit,
) : LinearLayout(ctx) {
    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
    private val orange = Color.rgb(255, 106, 0)
    private val msgs = LinearLayout(ctx).apply { orientation = VERTICAL }
    private val scroll = ScrollView(ctx)
    private val main = Handler(Looper.getMainLooper())
    val input = EditText(ctx)

    init {
        orientation = VERTICAL
        background = GradientDrawable().apply { setColor(Color.WHITE); cornerRadius = dp(18).toFloat() }
        elevation = dp(12).toFloat()
        setPadding(dp(12), dp(10), dp(12), dp(10))

        addView(LinearLayout(ctx).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(ctx).apply {
                text = "🦊 SnapFox"
                textSize = 17f
                setTypeface(typeface, Typeface.BOLD)
                setTextColor(Color.rgb(25, 25, 25))
            }, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
            addView(TextView(ctx).apply {
                text = "✕"
                textSize = 20f
                setTextColor(Color.GRAY)
                setPadding(dp(12), dp(2), dp(4), dp(2))
                setOnClickListener { onClose() }
                contentDescription = "Close"
            })
        })
        addView(TextView(ctx).apply {
            text = if (subject != null) "About: $subject  ·  ✕ talk about anything" else "Ask me anything: sizes, delivery, how SnapFox works…"
            textSize = 12f
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.MIDDLE
            setTextColor(Color.rgb(120, 120, 120))
            setPadding(0, dp(2), 0, dp(6))
            if (subject != null) setOnClickListener { onForgetSubject() }
        })

        scroll.addView(msgs)
        addView(scroll, LayoutParams(LayoutParams.MATCH_PARENT, 0, 1f))
        if (log.isEmpty()) {
            add(if (subject != null) "Hi! Ask me anything about this product: size, colours in stock, delivered price, the seller…"
                else "Hi! Drop me on a product or snap one, and ask me whatever you like. You can also talk to me with 🎤.", false)
        } else log.forEach { (who, t) -> add(t, who == "user") }

        // Input row
        val row = LinearLayout(ctx).apply { orientation = HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
        input.apply {
            hint = "Ask the fox…"
            textSize = 15f
            maxLines = 3
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES or InputType.TYPE_TEXT_FLAG_MULTI_LINE
            imeOptions = EditorInfo.IME_ACTION_SEND
            setPadding(dp(12), dp(9), dp(12), dp(9))
            background = GradientDrawable().apply {
                setColor(Color.rgb(247, 243, 239)); cornerRadius = dp(18).toFloat()
            }
            setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_SEND) { send(); true } else false }
        }
        row.addView(input, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
        row.addView(round("🎤", Color.rgb(240, 240, 240), Color.BLACK) { onMic() }.apply { contentDescription = "Talk to the fox" },
            LayoutParams(dp(44), dp(44)).apply { leftMargin = dp(6) })
        row.addView(round("➤", orange, Color.WHITE) { send() }.apply { contentDescription = "Send" },
            LayoutParams(dp(44), dp(44)).apply { leftMargin = dp(6) })
        addView(row, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT).apply { topMargin = dp(8) })
    }

    private fun round(label: String, bg: Int, fg: Int, onTap: () -> Unit) = TextView(context).apply {
        text = label
        textSize = 18f
        gravity = Gravity.CENTER
        setTextColor(fg)
        background = GradientDrawable().apply { shape = GradientDrawable.OVAL; setColor(bg) }
        setOnClickListener { onTap() }
    }

    private fun send() {
        val q = input.text.toString().trim()
        if (q.isEmpty()) return
        input.setText("")
        onSend(q)
    }

    // A bubble in the conversation; returns it so "…" can be replaced by the answer.
    fun add(text: String, fromUser: Boolean): TextView {
        val t = TextView(context).apply {
            this.text = if (fromUser) text else "🦊 $text"
            textSize = 14.5f
            setTextColor(if (fromUser) Color.WHITE else Color.rgb(30, 30, 30))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            background = GradientDrawable().apply {
                setColor(if (fromUser) orange else Color.rgb(246, 239, 233)); cornerRadius = dp(16).toFloat()
            }
            setTextIsSelectable(!fromUser)
        }
        msgs.addView(t, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply {
            topMargin = dp(6)
            gravity = if (fromUser) Gravity.END else Gravity.START
            if (fromUser) leftMargin = dp(40) else rightMargin = dp(40)
        })
        main.post { scroll.fullScroll(View.FOCUS_DOWN) }
        return t
    }

    fun update(view: TextView, text: String) {
        view.text = "🦊 $text"
        main.post { scroll.fullScroll(View.FOCUS_DOWN) }
    }

    // This window takes the keyboard focus: Back closes it.
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.keyCode == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP) { onClose(); return true }
        return super.dispatchKeyEvent(event)
    }
}
