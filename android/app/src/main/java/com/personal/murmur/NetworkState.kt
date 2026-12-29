package com.personal.murmur

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.SystemClock
import java.io.IOException
import java.util.WeakHashMap
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlinx.coroutines.delay
import okhttp3.Call
import okhttp3.Connection
import okhttp3.ConnectionPool
import okhttp3.EventListener
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.internal.connection.RealConnection
import okio.Buffer
import okio.ForwardingSource
import okio.buffer

object NetworkState {
    fun online(context: Context): Boolean = runCatching {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        manager.getNetworkCapabilities(manager.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    }.getOrDefault(true)

    /** Returns true when the phone was offline and had to be waited for. */
    suspend fun awaitOnline(context: Context, limitMs: Long): Boolean {
        val started = SystemClock.elapsedRealtime()
        var waited = false
        while (!online(context) && SystemClock.elapsedRealtime() - started < limitMs) { waited = true; delay(1_000) }
        return waited
    }

    /**
     * Asks for an empty answer on a line of its own, as Android does to know if a network brings internet.
     * In a thread of its own too: the limit of a call does not cover looking for the address of the site, which
     * took from 6 to 19 s on a network that brought nothing.
     */
    fun reaches(context: Context, url: String = "https://connectivitycheck.gstatic.com/generate_204", limitMs: Long = 4_000,
                client: OkHttpClient = NativeNetwork.client): Boolean {
        if (!online(context)) return false
        val call = client.newBuilder().connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS)).callTimeout(limitMs, TimeUnit.MILLISECONDS)
            .build().newCall(Request.Builder().url(url).build())
        val answer = FutureTask { runCatching { call.execute().close() }.isSuccess }
        thread(isDaemon = true, name = "murmur-reaches") { answer.run() }
        val answers = runCatching { answer.get(limitMs, TimeUnit.MILLISECONDS) }.getOrDefault(false)
        // The lines that were open are just as dead: when the data is back, nobody new waits on them.
        if (!answers) OpenConnections.leaveOpen()
        return answers
    }
}

/**
 * A connection that was open when the signal went still looks alive when it comes back, and the first request
 * waits on it until it gives up (35 s of silence). They are closed with the network they were made on.
 *
 * HTTP/2 puts all the requests to a site on one connection. When one of them got stuck because no data came, that
 * connection tries again at longer and longer intervals (up to 13 s), and whatever joins it waits just as long.
 */
object OpenConnections : EventListener(), Interceptor {
    /** Someone waiting for what comes next: an answer, or the rest of it. */
    private class Wait(val connection: Connection) { val since = System.nanoTime() }

    /** A connection waited on this long without a word is left to those who are already on it. */
    internal var silentMs = 3_000L
    private val waits = ConcurrentHashMap.newKeySet<Wait>()
    /** When each open connection last brought something. */
    private val heard = WeakHashMap<Connection, Long>()
    private var network: Network? = null
    private var watching = false

    override fun callStart(call: Call) = waits.forEach(::leaveIfSilent)

    override fun intercept(chain: Interceptor.Chain): Response {
        val connection = chain.connection() ?: return chain.proceed(chain.request())
        synchronized(heard) { if (connection !in heard) heard[connection] = System.nanoTime() }
        val response = waiting(connection) { chain.proceed(chain.request()) }
        val body = response.body ?: return response
        val content = object : ForwardingSource(body.source()) {
            override fun read(sink: Buffer, byteCount: Long) = waiting(connection) { super.read(sink, byteCount) }
        }
        return response.newBuilder().body(content.buffer().asResponseBody(body.contentType(), body.contentLength())).build()
    }

    private inline fun <T> waiting(connection: Connection, next: () -> T): T {
        val one = Wait(connection).also(waits::add)
        try {
            return next().also { synchronized(heard) { heard[connection] = System.nanoTime() } }
        } catch (gaveUp: IOException) {
            // By a person or by its time limit: the connection would look free to the next one.
            leaveIfSilent(one)
            throw gaveUp
        } finally { waits.remove(one) }
    }

    private fun leaveIfSilent(one: Wait) {
        val now = System.nanoTime()
        val last = synchronized(heard) { heard[one.connection] } ?: one.since
        if (minOf(now - one.since, now - last) >= silentMs * 1_000_000) leave(one.connection)
    }
    /** Nobody new is put on it; what is on its way there can still arrive. */
    private fun leave(connection: Connection) {
        if (connection is RealConnection) synchronized(connection) { connection.noNewExchanges = true }
    }
    private fun open() = synchronized(heard) { heard.keys.toList() }

    @Synchronized fun watch(context: Context) {
        if (watching) return
        watching = runCatching {
            context.applicationContext.getSystemService(ConnectivityManager::class.java)
                .registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                    override fun onLost(network: Network) { drop(inUse = true) }
                    // From Wi-Fi to mobile data the old network lasts a little: what it was bringing can finish.
                    override fun onAvailable(network: Network) {
                        if (this@OpenConnections.network.let { it != null && it != network }) drop(inUse = false)
                        this@OpenConnections.network = network
                    }
                })
        }.isSuccess
    }

    /** Closes the ones at rest and leaves the rest to what they are bringing. */
    fun leaveOpen() {
        open().forEach(::leave)
        runCatching { NativeNetwork.client.connectionPool.evictAll() }
    }

    fun drop(inUse: Boolean) = thread(isDaemon = true, name = "murmur-connections") {
        leaveOpen()
        if (inUse) open().forEach { runCatching { it.socket().close() } }
    }
}
