package com.personal.murmur

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.View
import android.webkit.WebView
import java.lang.ref.WeakReference

/**
 * The queue, the recommendations and the JAM are decided in the app's WebView. About a minute after
 * the app is hidden or the phone is locked, Android's WebView freezes the page: it answers nothing
 * until MURMUR is opened again, so guests waited in vain and the queue did not grow.
 *
 * Telling the WebView its window is visible thaws it. That is done only while there is something to
 * decide (a song changed, a guest asked) and all along a JAM; the rest of the time it rests.
 */
object WebAwake {
    private const val HOLD_MS = 25_000L
    private val main = Handler(Looper.getMainLooper())
    private var web = WeakReference<WebView>(null)
    private var until = 0L
    private var awake = false
    /** True while the app is really on screen: then Android already keeps the page alive. */
    private var shown = true
    private var jam = false
    private val rest = Runnable { update() }

    fun attach(view: WebView) { web = WeakReference(view); awake = false }
    fun onShown() { shown = true; awake = false }
    /** After Android has told the WebView that its window is gone. */
    fun onHidden() { shown = false; main.postDelayed({ awake = false; update() }, 1_500) }
    fun setJam(active: Boolean) = main.post { jam = active; update() }
    fun pulse(ms: Long = HOLD_MS) = main.post { until = maxOf(until, SystemClock.uptimeMillis() + ms); update() }

    private fun update() {
        if (shown) return
        val left = until - SystemClock.uptimeMillis()
        val wanted = jam || left > 0
        main.removeCallbacks(rest)
        if (wanted && !jam) main.postDelayed(rest, left + 50)
        if (wanted == awake) return
        val view = web.get() ?: return
        awake = wanted
        view.dispatchWindowVisibilityChanged(if (wanted) View.VISIBLE else View.GONE)
    }
}
