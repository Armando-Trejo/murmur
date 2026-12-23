package com.personal.murmur

import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.app.KeyguardManager
import android.content.Context
import android.graphics.*
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Bundle
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import android.view.animation.PathInterpolator
import kotlin.math.abs
import kotlin.math.hypot

/**
 * «Protección de bolsillo»: with the phone locked, the fabric of a pocket must not move the song.
 *
 * Two layers: while something covers the screen (proximity sensor) no touch counts, neither on
 * MURMUR's music screen nor on the player Android shows on the lock screen; and the music screen's
 * controls open with a slide, which fabric does not do by accident. Headphones, the car and the
 * watch are never blocked.
 */
object PocketGuard : SensorEventListener {
    private const val KEY = "pocket_guard"
    /** A hand taking the phone out still brushes the glass right after the sensor is uncovered. */
    private const val SETTLE_MS = 450L
    private var watchers = 0
    @Volatile private var covered = false
    @Volatile private var uncoveredAt = 0L

    fun enabled(context: Context) = context.getSharedPreferences("playback", 0).getBoolean(KEY, true)
    fun set(context: Context, value: Boolean) = context.getSharedPreferences("playback", 0).edit().putBoolean(KEY, value).apply()
    fun locked(context: Context) = context.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == true

    @Synchronized fun watch(context: Context) {
        if (watchers++ > 0) return
        val sensors = context.applicationContext.getSystemService(SensorManager::class.java) ?: return
        sensors.getDefaultSensor(Sensor.TYPE_PROXIMITY)?.let { sensors.registerListener(this, it, SensorManager.SENSOR_DELAY_NORMAL) }
    }
    @Synchronized fun unwatch(context: Context) {
        if (watchers == 0 || --watchers > 0) return
        context.applicationContext.getSystemService(SensorManager::class.java)?.unregisterListener(this)
        covered = false
    }
    fun covered() = covered || SystemClock.elapsedRealtime() - uncoveredAt < SETTLE_MS
    /** A touch on the system's own player while the phone is locked and covered. */
    fun blocksSystem(context: Context, caller: String) =
        caller == "com.android.systemui" && enabled(context) && covered() && locked(context)

    override fun onSensorChanged(event: SensorEvent) {
        val near = isNear(event.values.firstOrNull() ?: return, event.sensor.maximumRange)
        if (covered && !near) uncoveredAt = SystemClock.elapsedRealtime()
        covered = near
    }
    /** Most sensors only say "near" (0) or "far" (their maximum); others give centimetres. */
    fun isNear(distance: Float, maximum: Float) = distance < minOf(maximum, 5f)
    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
}

/** "Desliza para usar los controles": the knob has to be dragged almost to the other end. */
@SuppressLint("ViewConstructor")
class SlideToControl(context: Context, accent: Int, private val onOpen: () -> Unit) : View(context) {
    var accent = accent
        set(value) { if (field != value) { field = value; invalidate() } }
    private val ink = Paint(Paint.ANTI_ALIAS_FLAG)
    private val words = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL); textAlign = Paint.Align.CENTER
    }
    private val track = RectF()
    private val density = resources.displayMetrics.density
    private var offset = 0f
    private var grabbedAt = -1f
    private var grabbedY = 0f
    private var grabbedTime = 0L
    private val label = "Desliza para usar los controles"
    init { contentDescription = label; isFocusable = true }

    private fun dp(value: Float) = value * density
    private val knob get() = track.height() / 2 - dp(5f)
    private val travel get() = (track.width() - track.height()).coerceAtLeast(1f)

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        val tall = minOf(dp(64f), h.toFloat())
        track.set(0f, (h - tall) / 2, w.toFloat(), (h + tall) / 2)
    }
    override fun onDraw(canvas: Canvas) {
        val done = (offset / travel).coerceIn(0f, 1f)
        ink.style = Paint.Style.FILL
        ink.color = 0xFF16161E.toInt(); ink.alpha = 214
        canvas.drawRoundRect(track, track.height() / 2, track.height() / 2, ink)
        val x = track.left + track.height() / 2 + offset
        val y = track.centerY()
        ink.color = accent; ink.alpha = 46
        canvas.drawRoundRect(track.left, track.top, x + track.height() / 2, track.bottom, track.height() / 2, track.height() / 2, ink)
        ink.style = Paint.Style.STROKE; ink.strokeWidth = dp(1f); ink.color = 0x30FFFFFF
        canvas.drawRoundRect(track, track.height() / 2, track.height() / 2, ink)
        words.textSize = dp(14.5f)
        words.color = 0xFFF1EBF9.toInt(); words.alpha = ((1 - done * 1.8f).coerceIn(0f, 1f) * 235).toInt()
        canvas.drawText(label, track.centerX() + track.height() * .36f, y - (words.ascent() + words.descent()) / 2, words)
        ink.style = Paint.Style.FILL; ink.color = accent; ink.alpha = 255
        canvas.drawCircle(x, y, knob, ink)
        // Two chevrons: which way it goes.
        ink.style = Paint.Style.STROKE; ink.strokeWidth = dp(2.4f); ink.strokeCap = Paint.Cap.ROUND; ink.strokeJoin = Paint.Join.ROUND
        ink.color = 0xFF20182B.toInt()
        for (i in 0..1) {
            val cx = x + dp(-5.5f + i * 8f); val s = dp(6f)
            canvas.drawLine(cx - s * .45f, y - s, cx + s * .55f, y, ink)
            canvas.drawLine(cx + s * .55f, y, cx - s * .45f, y + s, ink)
        }
    }
    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                val x = track.left + track.height() / 2 + offset
                if (hypot(event.x - x, event.y - track.centerY()) > track.height() * .75f) return false
                grabbedAt = event.x - offset; grabbedY = event.y; grabbedTime = event.eventTime
                parent?.requestDisallowInterceptTouchEvent(true)
                performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
            }
            // A second contact is a palm or fabric, not a thumb.
            MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_CANCEL -> back()
            MotionEvent.ACTION_MOVE -> if (grabbedAt >= 0) {
                if (abs(event.y - grabbedY) > dp(90f)) back()
                else { offset = (event.x - grabbedAt).coerceIn(0f, travel); invalidate() }
            }
            MotionEvent.ACTION_UP -> if (grabbedAt >= 0) {
                if (offset >= travel * .82f && event.eventTime - grabbedTime > 90) open() else back()
            }
        }
        return true
    }
    private fun open() {
        grabbedAt = -1f
        performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
        onOpen()
        reset()
    }
    fun reset() { grabbedAt = -1f; offset = 0f; invalidate() }
    private fun back() {
        grabbedAt = -1f
        if (!ValueAnimator.areAnimatorsEnabled()) { reset(); return }
        ValueAnimator.ofFloat(offset, 0f).apply {
            duration = 240; interpolator = PathInterpolator(.16f, 1f, .3f, 1f)
            addUpdateListener { if (grabbedAt < 0) { offset = it.animatedValue as Float; invalidate() } }
        }.start()
    }
    override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
        super.onInitializeAccessibilityNodeInfo(info)
        info.addAction(AccessibilityNodeInfo.AccessibilityAction(AccessibilityNodeInfo.ACTION_CLICK, "Mostrar los controles"))
    }
    override fun performAccessibilityAction(action: Int, arguments: Bundle?): Boolean {
        if (action != AccessibilityNodeInfo.ACTION_CLICK) return super.performAccessibilityAction(action, arguments)
        open(); return true
    }
}
