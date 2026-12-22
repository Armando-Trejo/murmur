package com.personal.murmur

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Dialog
import android.graphics.*
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.*
import android.webkit.*
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import kotlin.math.roundToInt

/** What the sign-in pages may open and how a finished session is recognised. */
object LoginRules {
    // Google hands the session over through the country's own address (accounts.google.com.mx).
    private val google = Regex("(.+\\.)?google\\.(com|[a-z]{2}|com?\\.[a-z]{2})")
    fun allowed(provider: String, scheme: String?, host: String?): Boolean {
        if (scheme != "https" || host == null) return false
        fun at(domain: String) = host == domain || host.endsWith(".$domain")
        return google.matches(host) || if (provider == "spotify") at("spotify.com") || host == "appleid.apple.com" else at("youtube.com")
    }
    fun signedIn(provider: String, cookie: String?): Boolean {
        val names = if (provider == "spotify") listOf("sp_dc") else listOf("SAPISID", "__Secure-3PAPISID")
        return cookie.orEmpty().split(';').any { part -> names.any { part.trim().startsWith("$it=") && part.trim().length > it.length + 1 } }
    }
    fun home(provider: String) = if (provider == "spotify") "https://open.spotify.com" else "https://music.youtube.com"
    /** Straight to the sign-in form; whoever already has a session goes on to YouTube Music at once. */
    fun start(provider: String): String {
        if (provider == "spotify") return "https://accounts.spotify.com/login"
        val back = "https://www.youtube.com/signin?action_handle_signin=true&next=" + java.net.URLEncoder.encode("https://music.youtube.com/", "UTF-8")
        return "https://accounts.google.com/ServiceLogin?ltmpl=music&service=youtube&passive=true&continue=" + java.net.URLEncoder.encode(back, "UTF-8")
    }
}

/**
 * MURMUR's sign-in screen: the provider's own page under a header of ours. Nothing to press at the
 * end: as soon as the session exists it is handed over and the screen closes.
 */
@SuppressLint("SetJavaScriptEnabled")
class LoginSheet(
    private val activity: Activity,
    private val provider: String,
    private val onSession: (cookie: String, config: JSONObject?) -> Unit,
    private val onCancel: () -> Unit,
) {
    private val dialog = Dialog(activity, android.R.style.Theme_Material_NoActionBar)
    private val handler = Handler(Looper.getMainLooper())
    private val cookies = CookieManager.getInstance()
    private val browser = WebView(activity)
    private val density = activity.resources.displayMetrics.density
    private fun dp(value: Int) = (value * density).roundToInt()
    private var finished = false
    private var asking = false
    private var sentHome = false
    private val name = if (provider == "spotify") "Spotify" else "YouTube Music"
    private val line = LoadingLine()
    private lateinit var status: TextView

    /** The page's loading, as a thin line under the header. */
    private inner class LoadingLine : View(activity) {
        private val ink = Paint(Paint.ANTI_ALIAS_FLAG)
        var progress = 0f
            set(value) { field = value; invalidate() }
        override fun onDraw(canvas: Canvas) {
            ink.color = 0xFF242424.toInt(); canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), ink)
            if (progress < 1f) { ink.color = 0xFFB69AFF.toInt(); canvas.drawRect(0f, 0f, width * progress, height.toFloat(), ink) }
        }
    }
    private fun text(value: String, size: Float, color: Int, bold: Boolean = false) = TextView(activity).apply {
        text = value; textSize = size; setTextColor(color)
        if (bold) typeface = Typeface.create("sans-serif-medium", Typeface.BOLD)
    }

    private val watch = object : Runnable {
        override fun run() {
            if (finished) return
            look()
            handler.postDelayed(this, 900)
        }
    }

    /** The session appears without any fixed last page, so the cookies are what counts. */
    private fun look() {
        val cookie = cookies.getCookie(LoginRules.home(provider))
        if (asking || !LoginRules.signedIn(provider, cookie)) return
        if (provider == "spotify") { done(cookie!!, null); return }
        val host = Uri.parse(browser.url.orEmpty()).host
        if (host != "music.youtube.com") {
            // Signed in but left on another page: YouTube Music gives the rest of the session.
            if (!sentHome && host != null && host.endsWith("youtube.com") && line.progress >= 1f) { sentHome = true; browser.loadUrl(LoginRules.home(provider)) }
            return
        }
        status.text = "Sesión lista. Conectando…"
        asking = true
        browser.evaluateJavascript(YouTubeSessionConfiguration.SCRIPT) { raw ->
            asking = false
            if (finished) return@evaluateJavascript
            // Still loading: the next look asks again.
            val config = runCatching { YouTubeSessionConfiguration.fromJavascript(raw) }.getOrNull() ?: return@evaluateJavascript
            done(cookies.getCookie(LoginRules.home(provider)) ?: cookie!!, config)
        }
    }
    private fun done(cookie: String, config: JSONObject?) {
        if (finished) return
        finished = true
        cookies.flush()
        onSession(cookie, config)
        dialog.dismiss()
    }

    fun show() {
        browser.setBackgroundColor(Color.BLACK)
        browser.settings.apply {
            javaScriptEnabled = true; domStorageEnabled = true; allowFileAccess = false; allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        cookies.setAcceptCookie(true); cookies.setAcceptThirdPartyCookies(browser, true)
        browser.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
                !LoginRules.allowed(provider, request.url.scheme, request.url.host)
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) status.text = "No se pudo abrir la página. Revisa tu conexión y vuelve a intentarlo."
            }
        }
        browser.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, value: Int) { line.progress = value / 100f }
        }
        val header = LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(22), dp(12), dp(10), dp(12))
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                addView(text("Conectar $name", 19f, Color.WHITE, bold = true))
                status = text("Tu sesión se guarda cifrada, solo en este teléfono", 13f, 0xFFA1A1AA.toInt())
                status.accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
                addView(status, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(3) })
            }, LinearLayout.LayoutParams(0, -2, 1f))
            addView(CloseButton(activity, "Cancelar") { dialog.cancel() }, LinearLayout.LayoutParams(dp(52), dp(52)))
        }
        val layout = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.BLACK)
            addView(header)
            addView(line, LinearLayout.LayoutParams(-1, dp(2)))
            addView(browser, LinearLayout.LayoutParams(-1, 0, 1f))
        }
        dialog.setContentView(layout)
        dialog.window?.let { window ->
            window.setLayout(-1, -1)
            androidx.core.view.WindowCompat.setDecorFitsSystemWindows(window, false)
        }
        // The keyboard must not cover the page's password field.
        ViewCompat.setOnApplyWindowInsetsListener(layout) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }
        dialog.setOnKeyListener { _, key, event ->
            // Back goes to the page before; on the first one it closes.
            if (key == KeyEvent.KEYCODE_BACK && event.action == KeyEvent.ACTION_UP && browser.canGoBack()) { browser.goBack(); true } else false
        }
        dialog.setOnDismissListener {
            handler.removeCallbacks(watch)
            browser.destroy()
            if (!finished) { finished = true; onCancel() }
        }
        dialog.show()
        browser.loadUrl(LoginRules.start(provider))
        handler.postDelayed(watch, 900)
    }
    fun dismiss() = dialog.dismiss()
}
