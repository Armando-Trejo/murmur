package com.personal.murmur

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.*
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.*
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.FrameLayout
import android.widget.TextView
import kotlin.math.roundToInt

/** The song's bar on the music screen, drawn by MURMUR: a round line and a knob that grows under the finger. */
@SuppressLint("ViewConstructor")
class ProgressTrack(context: Context, accent: Int) : View(context) {
    var accent = accent
        set(value) { if (field != value) { field = value; invalidate() } }
    /** Told while the finger moves. */
    var onPreview: (Float) -> Unit = {}
    /** Told once, when the finger lets go. */
    var onSeek: (Float) -> Unit = {}
    var seeking = false
        private set
    /** Locked: a plain progress line, no knob to catch a stray touch. */
    var locked = false
        set(value) { if (field != value) { field = value; if (value) letGo(); invalidate() } }
    var fraction = 0f
        set(value) { val next = value.coerceIn(0f, 1f); if (field != next) { field = next; invalidate() } }
    private val ink = Paint(Paint.ANTI_ALIAS_FLAG)
    private val density = resources.displayMetrics.density
    private fun dp(value: Float) = value * density
    init { isFocusable = true }

    private val inset get() = dp(10f)
    private fun at(x: Float) = ((x - inset) / (width - inset * 2).coerceAtLeast(1f)).coerceIn(0f, 1f)

    override fun onDraw(canvas: Canvas) {
        val y = height / 2f
        val end = width - inset
        val x = inset + (end - inset) * fraction
        ink.strokeCap = Paint.Cap.ROUND
        ink.strokeWidth = dp(if (seeking) 9f else 5f)
        ink.color = 0x3DFFFFFF
        canvas.drawLine(inset, y, end, y, ink)
        ink.color = accent
        if (x > inset) canvas.drawLine(inset, y, x, y, ink)
        if (!locked && isEnabled) {
            if (seeking || isFocused) { ink.alpha = 60; canvas.drawCircle(x, y, dp(17f), ink); ink.alpha = 255 }
            canvas.drawCircle(x, y, dp(if (seeking) 9f else 6f), ink)
        }
    }
    private fun letGo() { seeking = false; invalidate() }
    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (locked || !isEnabled) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                parent?.requestDisallowInterceptTouchEvent(true)
                seeking = true
                performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                fraction = at(event.x); onPreview(fraction); invalidate()
            }
            MotionEvent.ACTION_MOVE -> if (seeking) { fraction = at(event.x); onPreview(fraction) }
            MotionEvent.ACTION_UP -> if (seeking) { fraction = at(event.x); letGo(); onSeek(fraction) }
            MotionEvent.ACTION_CANCEL -> letGo()
        }
        return true
    }
    private fun nudge(step: Float): Boolean {
        if (locked || !isEnabled) return false
        fraction += step; onPreview(fraction); onSeek(fraction)
        return true
    }
    override fun onKeyDown(keyCode: Int, event: KeyEvent?) = when (keyCode) {
        KeyEvent.KEYCODE_DPAD_LEFT -> nudge(-.05f)
        KeyEvent.KEYCODE_DPAD_RIGHT -> nudge(.05f)
        else -> super.onKeyDown(keyCode, event)
    }
    override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
        super.onInitializeAccessibilityNodeInfo(info)
        // Screen readers offer their own "swipe to adjust" for what says it is a seek bar.
        info.className = "android.widget.SeekBar"
        @Suppress("DEPRECATION")
        info.rangeInfo = AccessibilityNodeInfo.RangeInfo.obtain(AccessibilityNodeInfo.RangeInfo.RANGE_TYPE_PERCENT, 0f, 100f, fraction * 100)
        if (!locked && isEnabled) {
            info.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_FORWARD)
            info.addAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_BACKWARD)
        }
    }
    override fun performAccessibilityAction(action: Int, arguments: Bundle?) = when (action) {
        AccessibilityNodeInfo.ACTION_SCROLL_FORWARD -> nudge(.05f)
        AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD -> nudge(-.05f)
        else -> super.performAccessibilityAction(action, arguments)
    }
}

/** A round button with a cross. */
@SuppressLint("ViewConstructor")
class CloseButton(context: Context, label: String, onClose: () -> Unit) : View(context) {
    private val ink = Paint(Paint.ANTI_ALIAS_FLAG)
    init { contentDescription = label; isFocusable = true; isClickable = true; setOnClickListener { onClose() } }
    override fun drawableStateChanged() { super.drawableStateChanged(); invalidate() }
    override fun getAccessibilityClassName(): CharSequence = "android.widget.Button"
    override fun onDraw(canvas: Canvas) {
        val x = width / 2f; val y = height / 2f; val unit = resources.displayMetrics.density
        ink.style = Paint.Style.FILL; ink.color = (if (isPressed) 0xFF34343B else 0xFF1E1E1E).toInt()
        canvas.drawCircle(x, y, 20 * unit, ink)
        ink.style = Paint.Style.STROKE; ink.strokeCap = Paint.Cap.ROUND; ink.color = Color.WHITE
        if (isFocused) { ink.strokeWidth = 2 * unit; canvas.drawCircle(x, y, 20 * unit, ink) }
        ink.strokeWidth = 2.2f * unit
        val arm = 6 * unit
        canvas.drawLine(x - arm, y - arm, x + arm, y + arm, ink)
        canvas.drawLine(x + arm, y - arm, x - arm, y + arm, ink)
    }
}

/** A short message inside MURMUR's own screen, instead of the system's grey bubble. */
object Notice {
    private const val TAG = "murmur-notice"
    fun show(root: FrameLayout, message: String) {
        val density = root.resources.displayMetrics.density
        fun dp(value: Int) = (value * density).roundToInt()
        root.findViewWithTag<View>(TAG)?.let(root::removeView)
        val view = TextView(root.context).apply {
            tag = TAG; text = message; textSize = 14f; setTextColor(0xFFF7F3FD.toInt()); gravity = Gravity.CENTER
            setPadding(dp(20), dp(13), dp(20), dp(13))
            background = GradientDrawable().apply { setColor(0xF21A1A22.toInt()); cornerRadius = 24 * density; setStroke(dp(1), 0x30FFFFFF) }
            accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
            alpha = 0f; translationY = 12 * density
        }
        root.addView(view, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { setMargins(dp(20), dp(56), dp(20), 0) })
        view.animate().alpha(1f).translationY(0f).setDuration(220).start()
        view.postDelayed({ view.animate().alpha(0f).setDuration(180).withEndAction { root.removeView(view) }.start() }, 3_500)
    }
}
