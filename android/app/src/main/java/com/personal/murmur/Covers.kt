package com.personal.murmur

import android.content.Context
import android.net.ConnectivityManager
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread
import okhttp3.Cache
import okhttp3.CacheControl
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.blackholeSink
import org.json.JSONObject

/**
 * The covers of the notification, the lock screen and the widget, kept on the phone: without a signal they are
 * still there. The picture at one address never changes, so one that is here is not asked for again.
 */
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
internal object Covers {
    private const val ROOM = 40L * 1024 * 1024
    private const val KEEP = 100
    @Volatile private var http: OkHttpClient? = null
    private val busy = AtomicBoolean()

    fun client(context: Context): OkHttpClient = http ?: synchronized(this) {
        http ?: open(File(context.applicationContext.cacheDir, "covers")).also { http = it }
    }

    fun open(folder: File): OkHttpClient = NativeNetwork.client.newBuilder()
        .cache(Cache(folder, ROOM))
        .callTimeout(12, TimeUnit.SECONDS)
        .addNetworkInterceptor { chain ->
            val answer = chain.proceed(chain.request())
            if (answer.code != 200 || answer.header("Content-Type")?.startsWith("image/") != true) answer
            // YouTube marks its covers as old after two hours, and an old one is not used without a signal.
            else answer.newBuilder().header("Cache-Control", "public, max-age=31536000")
                .removeHeader("Pragma").removeHeader("Expires").removeHeader("Vary").build()
        }.build()

    /** The one the notification shows for this song, unless the owner chose an image (that one is always here). */
    fun address(track: JSONObject): String? = track.optString("artworkUrl").takeIf { it.startsWith("https://") }
        ?.let { YouTubeArtwork.hd(it, 1080) }

    /** The cover of the song that comes next: the signal may be gone by its turn. */
    fun bring(context: Context, track: JSONObject) {
        val request = Request.Builder().url(address(track) ?: return).build()
        client(context).newCall(request).enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) = Unit
            override fun onResponse(call: Call, response: Response) { runCatching { whole(response) } }
        })
    }

    /** Those of the songs that go on without signal, one by one and only where the data is free. */
    fun keep(context: Context) {
        val app = context.applicationContext
        if (!busy.compareAndSet(false, true)) return
        thread(name = "covers", isDaemon = true, priority = Thread.MIN_PRIORITY) {
            try {
                val urls = OfflineReserve.list(app).asSequence().filter { OfflineReserve.source(app, it) != null }
                    .mapNotNull(::address).distinct().take(KEEP)
                for (url in urls) if (!has(app, url)) {
                    if (!free(app)) break
                    runCatching { whole(client(app).newCall(Request.Builder().url(url).build()).execute()) }
                }
            } finally { busy.set(false) }
        }
    }

    private fun has(context: Context, url: String) = runCatching {
        client(context).newCall(Request.Builder().url(url).cacheControl(CacheControl.FORCE_CACHE).build()).execute()
            .use { it.isSuccessful }
    }.getOrDefault(false)

    /** It is only kept when it was read to the end. */
    private fun whole(response: Response) = response.use { it.body?.source()?.readAll(blackholeSink()) }

    private fun free(context: Context) = NetworkState.online(context) &&
        context.getSystemService(ConnectivityManager::class.java)?.isActiveNetworkMetered == false
}
