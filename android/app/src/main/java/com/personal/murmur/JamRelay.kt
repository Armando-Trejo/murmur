package com.personal.murmur

import android.util.Base64
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * The JAM over the internet: guests on mobile data or another Wi-Fi reach this phone too.
 *
 * Phone and guests meet in public MQTT brokers (over secure WebSockets) and talk there with
 * end-to-end encryption: the key travels only in the part of the link after "#", which browsers
 * never send to any server. The brokers see an opaque topic and opaque bytes.
 *
 * Topics: <id>/s the JAM's state (retained, so whoever arrives sees it at once), <id>/q requests
 * from guests, <id>/r/<guest> the answers.
 */
class JamRelay(
    private val secret: String,
    private val onRequest: (request: JSONObject, reply: (String) -> Unit) -> Unit,
    private val onStatus: (connected: Boolean) -> Unit,
) {
    private val topic = JamCrypto.topic(secret)
    private val crypto = JamCrypto(secret)
    private val client = OkHttpClient.Builder().connectTimeout(12, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS).build()
    private val timer = Executors.newSingleThreadScheduledExecutor { Thread(it, "murmur-jam-relay").apply { isDaemon = true } }
    private val links = BROKERS.map { Link(it) }
    /** Requests already answered: a repeated packet must not add the same song twice. */
    private val answered = object : LinkedHashMap<String, Boolean>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?) = size > 400
    }
    @Volatile private var closed = false
    @Volatile private var lastState: String? = null

    val connected get() = links.any { it.ready }

    fun start() {
        links.forEach { it.connect() }
        timer.scheduleWithFixedDelay({ runCatching { links.forEach { it.tick() } } }, 5, 5, TimeUnit.SECONDS)
    }

    fun publish(state: String) {
        lastState = state
        val bytes = crypto.seal("s", state)
        links.forEach { it.publish("$topic/s", bytes, retain = true) }
    }

    /** Guests see "La JAM terminó" and the brokers forget everything about it. */
    fun stop() {
        closed = true
        val bye = crypto.seal("s", "{\"active\":false}")
        links.forEach { it.publish("$topic/s", bye, retain = false); it.publish("$topic/s", ByteArray(0), retain = true); it.close() }
        timer.schedule({ client.dispatcher.executorService.shutdown(); timer.shutdown() }, 2, TimeUnit.SECONDS)
    }

    private fun received(link: Link, topicName: String, payload: ByteArray) {
        if (topicName != "$topic/q" || payload.size > MAX_REQUEST) return
        val request = runCatching { JSONObject(crypto.open("q", payload)) }.getOrNull() ?: return
        val rid = request.optString("rid").takeIf { it.matches(Regex("[a-z0-9]{6,40}")) } ?: return
        val guest = request.optString("guest").substringBefore('|').takeIf { it.matches(Regex("[a-z0-9]{6,24}")) } ?: return
        synchronized(answered) { if (answered.put(rid, true) != null) return }
        onRequest(request) { answer -> link.publish("$topic/r/$guest", crypto.seal("r", answer), retain = false) }
    }

    private inner class Link(private val url: String) : WebSocketListener() {
        private var socket: WebSocket? = null
        private val buffer = ByteArrayOutputStream()
        private var lastHeard = 0L
        private var lastSent = 0L
        private var retryAt = 0L
        private var failures = 0
        @Volatile var ready = false; private set

        @Synchronized fun connect() {
            if (closed) return
            buffer.reset()
            lastHeard = now(); retryAt = Long.MAX_VALUE
            socket = client.newWebSocket(Request.Builder().url(url).header("Sec-WebSocket-Protocol", "mqtt").build(), this)
        }
        fun tick() {
            val time = now()
            when {
                closed -> Unit
                time >= retryAt -> connect()
                // A phone that changed from Wi-Fi to mobile data keeps a dead socket: start over.
                time - lastHeard > KEEP_ALIVE_MS * 2 && retryAt == Long.MAX_VALUE -> { socket?.cancel(); lost() }
                ready && time - lastSent > KEEP_ALIVE_MS / 2 -> send(byteArrayOf(0xC0.toByte(), 0))
            }
        }
        @Synchronized private fun lost() {
            val was = ready
            ready = false
            if (closed) return
            retryAt = now() + minOf(30_000L, 2_000L shl minOf(failures++, 4))
            if (was) onStatus(connected)
        }
        private fun send(bytes: ByteArray) { lastSent = now(); socket?.send(bytes.toByteString()) }
        fun publish(name: String, payload: ByteArray, retain: Boolean) { if (ready) send(Mqtt.publish(name, payload, retain)) }
        fun close() { runCatching { send(byteArrayOf(0xE0.toByte(), 0)); socket?.close(1000, null) }; ready = false }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (webSocket !== socket) return
            // If the phone disappears without saying goodbye, the broker clears the JAM's state.
            send(Mqtt.connect("m" + JamCrypto.random(9).filter { it.isLetterOrDigit() }, KEEP_ALIVE_MS / 1000, "$topic/s"))
        }
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (webSocket !== socket) return
            lastHeard = now()
            buffer.write(bytes.toByteArray())
            val (packets, rest) = Mqtt.split(buffer.toByteArray())
            buffer.reset(); buffer.write(rest)
            if (rest.size > MAX_REQUEST * 2) { webSocket.cancel(); return }
            for (packet in packets) when (packet.type) {
                2 -> if (packet.body.getOrNull(1) == 0.toByte()) send(Mqtt.subscribe("$topic/q")) else webSocket.cancel()
                9 -> {
                    ready = true; failures = 0
                    lastState?.let { publish("$topic/s", crypto.seal("s", it), retain = true) }
                    onStatus(true)
                }
                3 -> Mqtt.message(packet)?.let { (name, payload) -> received(this, name, payload) }
            }
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) { if (webSocket === socket) lost() }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null); if (webSocket === socket) lost() }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) { if (webSocket === socket) lost() }
    }

    private fun now() = android.os.SystemClock.elapsedRealtime()

    companion object {
        const val PAGE = "https://armando-trejo.github.io/murmur/jam/"
        private val BROKERS = listOf("wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt")
        private const val KEEP_ALIVE_MS = 40_000
        private const val MAX_REQUEST = 48_000
        fun newSecret() = JamCrypto.random(15)
        fun link(secret: String) = "$PAGE#$secret"
    }
}

/** The link's secret gives both the meeting point and the key; the guest page derives them the same way. */
class JamCrypto(secret: String) {
    private val key = SecretKeySpec(sha("key:$secret"), "AES")

    /** `way` (s, q, r) is authenticated: an answer can not be replayed as a request. */
    fun seal(way: String, text: String): ByteArray {
        val iv = ByteArray(12).also { RANDOM.nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        cipher.updateAAD(way.toByteArray())
        return iv + cipher.doFinal(text.toByteArray())
    }
    fun open(way: String, bytes: ByteArray): String {
        require(bytes.size > 28)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12))
        cipher.updateAAD(way.toByteArray())
        return String(cipher.doFinal(bytes, 12, bytes.size - 12), Charsets.UTF_8)
    }
    companion object {
        private val RANDOM = SecureRandom()
        private fun sha(text: String) = MessageDigest.getInstance("SHA-256").digest(text.toByteArray())
        fun topic(secret: String) = "murmur-jam/" + sha("id:$secret").take(10).joinToString("") { "%02x".format(it) }
        fun random(bytes: Int): String = Base64.encodeToString(ByteArray(bytes).also { RANDOM.nextBytes(it) }, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING)
    }
}

/** The few MQTT 3.1.1 packets the JAM needs (QoS 0). */
object Mqtt {
    class Packet(val type: Int, val flags: Int, val body: ByteArray)

    private fun text(value: String): ByteArray { val b = value.toByteArray(); return byteArrayOf((b.size shr 8).toByte(), b.size.toByte()) + b }
    private fun packet(header: Int, body: ByteArray): ByteArray {
        val out = ByteArrayOutputStream(body.size + 5)
        out.write(header)
        var length = body.size
        do { val digit = length % 128; length /= 128; out.write(if (length > 0) digit or 128 else digit) } while (length > 0)
        out.write(body)
        return out.toByteArray()
    }
    /** Clean session; the last will empties the retained state. */
    fun connect(id: String, keepAliveSeconds: Int, willTopic: String) = packet(0x10,
        text("MQTT") + byteArrayOf(4, 0x26, (keepAliveSeconds shr 8).toByte(), keepAliveSeconds.toByte()) + text(id) + text(willTopic) + byteArrayOf(0, 0))
    fun subscribe(topic: String) = packet(0x82, byteArrayOf(0, 1) + text(topic) + byteArrayOf(0))
    fun publish(topic: String, payload: ByteArray, retain: Boolean) = packet(if (retain) 0x31 else 0x30, text(topic) + payload)

    /** WebSocket frames do not follow packet limits: complete packets and what is left over. */
    fun split(data: ByteArray): Pair<List<Packet>, ByteArray> {
        val packets = mutableListOf<Packet>()
        var at = 0
        while (at < data.size) {
            var length = 0; var shift = 0; var i = at + 1; var complete = false
            while (i < data.size && shift <= 21) {
                val digit = data[i++].toInt()
                length = length or ((digit and 127) shl shift); shift += 7
                if (digit and 128 == 0) { complete = true; break }
            }
            if (!complete || i + length > data.size) break
            val header = data[at].toInt() and 0xFF
            packets += Packet(header shr 4, header and 15, data.copyOfRange(i, i + length))
            at = i + length
        }
        return packets to data.copyOfRange(at, data.size)
    }
    fun message(packet: Packet): Pair<String, ByteArray>? {
        val body = packet.body
        if (body.size < 2) return null
        val length = ((body[0].toInt() and 0xFF) shl 8) or (body[1].toInt() and 0xFF)
        if (body.size < 2 + length) return null
        // QoS 0 carries no packet id.
        val start = 2 + length + if ((packet.flags shr 1) and 3 > 0) 2 else 0
        if (start > body.size) return null
        return String(body, 2, length, Charsets.UTF_8) to body.copyOfRange(start, body.size)
    }
}
