package com.personal.murmur

import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.SecureRandom
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * JAM: guests add songs to MURMUR's queue from their own browser, without installing anything.
 *
 * Two ways in, at the same time: the public page through [JamRelay] (any network, end-to-end
 * encrypted; this is the QR) and, as a fallback without internet, a small web server on the local
 * network (same Wi-Fi or the phone's hotspot) at http://<ip>:<port>/j/<token>/. Guests only reach
 * this API, and only with the secret of the JAM that is running. The queue logic stays in MURMUR's
 * web layer: requests go there as "jamRequest" events and come back through respond().
 */
@CapacitorPlugin(name = "Jam")
class JamPlugin : Plugin() {
    private var server: ServerSocket? = null
    private val pool = Executors.newFixedThreadPool(10)
    @Volatile private var token = ""
    /** Latest state the app published (now playing + queue), served directly so polling never waits on the web layer. */
    @Volatile private var state = "{\"active\":false}"
    private val pending = ConcurrentHashMap<String, CompletableFuture<Pair<Int, String>>>()
    private val counter = AtomicInteger()
    private var relay: JamRelay? = null
    private var secret = ""
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    @PluginMethod fun start(call: PluginCall) {
        if (server == null || server!!.isClosed) {
            token = newToken()
            val socket = ServerSocket()
            socket.reuseAddress = true
            PORTS.firstOrNull { runCatching { socket.bind(InetSocketAddress(it)) }.isSuccess }
                ?: runCatching { socket.bind(InetSocketAddress(0)); socket.localPort }.getOrNull()
                ?: return call.reject("No se pudo abrir el JAM en este teléfono.")
            server = socket
            Thread({ acceptLoop(socket) }, "murmur-jam").apply { isDaemon = true }.start()
        }
        if (relay == null) {
            secret = JamRelay.newSecret()
            relay = JamRelay(secret, ::fromRelay) { online -> notifyListeners("jamOnline", JSObject().put("online", online)) }.also { it.start() }
            JamService.start(context)
            WebAwake.setJam(true)
            android.util.Log.i(DEBUG_TAG, "jam started")
        }
        call.resolve(addresses())
    }

    private fun addresses(): JSObject {
        val ip = localAddress()
        val running = server?.isClosed == false && token.isNotEmpty()
        return JSObject().put("running", running).put("online", relay?.connected == true)
            .put("url", if (running) JamRelay.link(secret) else null)
            .put("localUrl", if (running && ip != null) "http://$ip:${server!!.localPort}/j/$token/" else null)
    }

    @PluginMethod fun stop(call: PluginCall) {
        runCatching { server?.close() }
        server = null
        token = ""
        state = "{\"active\":false}"
        relay?.stop()
        relay = null
        JamService.stop(context)
        WebAwake.setJam(false)
        pending.values.forEach { it.complete(410 to "{\"error\":\"La JAM terminó\"}") }
        pending.clear()
        call.resolve()
    }

    /** The network address can change (another Wi-Fi, hotspot on): the app asks again for a fresh QR. */
    @PluginMethod fun address(call: PluginCall) {
        call.resolve(addresses())
    }

    @PluginMethod fun publish(call: PluginCall) {
        call.getString("state")?.takeIf { it.length < 400_000 }?.let {
            state = it
            // Over the internet only what changed travels; the guest's page moves the clock on its own.
            if (call.getBoolean("relay", true) == true) relay?.publish(it)
        }
        call.resolve()
    }

    @PluginMethod fun respond(call: PluginCall) {
        val id = call.getString("id") ?: return call.reject("Falta la solicitud")
        pending.remove(id)?.complete((call.getInt("status") ?: 200) to (call.getString("body") ?: "{}"))
        call.resolve()
    }

    /**
     * The other side: this phone is a guest in someone's JAM on the same Wi-Fi or hotspot. The web layer
     * cannot open plain http, so the request goes from here, and only to a JAM at a private address.
     */
    @PluginMethod fun guestRequest(call: PluginCall) {
        val url = JamGuestUrl.parse(call.getString("url") ?: "") ?: return call.reject("Ese enlace no es de una JAM")
        val guest = (call.getString("guest") ?: "").filter { it.code in 33..126 }.take(120)
        val body = call.getString("body")?.toByteArray()
        runCatching {
            pool.execute {
                runCatching {
                    Socket().use { s ->
                        s.connect(InetSocketAddress(url.ip, url.port), 5_000)
                        s.soTimeout = 22_000
                        val head = "${if (body == null) "GET" else "POST"} ${url.target} HTTP/1.1\r\nHost: ${url.ip}:${url.port}\r\nX-Jam-Guest: $guest\r\n" +
                            "Connection: close\r\n" + (body?.let { "Content-Type: application/json\r\nContent-Length: ${it.size}\r\n" } ?: "") + "\r\n"
                        s.getOutputStream().run { write(head.toByteArray(Charsets.ISO_8859_1)); body?.let { write(it) }; flush() }
                        val input = BufferedInputStream(s.getInputStream())
                        val status = readLine(input)?.split(" ")?.getOrNull(1)?.toIntOrNull() ?: error("Sin respuesta")
                        while (!readLine(input).isNullOrEmpty()) { /* Headers: the answer ends when the phone closes. */ }
                        val answer = ByteArrayOutputStream()
                        val chunk = ByteArray(8192)
                        while (answer.size() < MAX_ANSWER) { val n = input.read(chunk); if (n < 0) break; answer.write(chunk, 0, n) }
                        JSObject().put("status", status).put("body", answer.toString("UTF-8"))
                    }
                }.onSuccess { call.resolve(it) }.onFailure { call.reject("No hay conexión con el teléfono de la JAM") }
            }
        }.onFailure { call.reject("No hay conexión con el teléfono de la JAM") }
    }

    override fun handleOnDestroy() {
        runCatching { server?.close() }
        relay?.stop()
        relay = null
        JamService.stop(context)
        WebAwake.setJam(false)
        pool.shutdownNow()
        super.handleOnDestroy()
    }

    private fun acceptLoop(socket: ServerSocket) {
        while (!socket.isClosed) {
            val client = runCatching { socket.accept() }.getOrNull() ?: break
            runCatching { pool.execute { serve(client) } }.onFailure { runCatching { client.close() } }
        }
    }

    private fun serve(client: Socket) = client.use { s ->
        runCatching {
            s.soTimeout = 15_000
            val input = BufferedInputStream(s.getInputStream())
            val line = readLine(input) ?: return@use
            val parts = line.split(" ")
            if (parts.size < 2) return@use
            val method = parts[0]
            val target = parts[1]
            val headers = mutableMapOf<String, String>()
            while (true) {
                val header = readLine(input) ?: break
                if (header.isEmpty()) break
                val colon = header.indexOf(':')
                if (colon > 0) headers[header.substring(0, colon).trim().lowercase()] = header.substring(colon + 1).trim()
                if (headers.size > 60) break
            }
            val length = headers["content-length"]?.toIntOrNull() ?: 0
            if (length > MAX_BODY) return@use send(s.getOutputStream(), 413, "application/json", "{\"error\":\"Demasiado grande\"}".toByteArray())
            val body = ByteArray(length).also { var read = 0; while (read < length) { val n = input.read(it, read, length - read); if (n < 0) break; read += n } }
            route(s.getOutputStream(), method, target, headers, String(body, Charsets.UTF_8), s.inetAddress?.hostAddress ?: "")
        }
    }

    private fun route(out: OutputStream, method: String, target: String, headers: Map<String, String>, body: String, ip: String) {
        val path = target.substringBefore('?')
        val query = target.substringAfter('?', "")
        if (path == "/" || path == "/favicon.ico") return send(out, 404, "text/plain; charset=utf-8", "MURMUR JAM".toByteArray())
        val match = Regex("^/j/([A-Za-z0-9]{6,16})(/.*)?$").find(path)
        val current = token
        if (match == null || current.isEmpty() || match.groupValues[1] != current)
            return sendAsset(out, "ended.html", 404)
        if (match.groupValues[2].isEmpty()) {
            out.write("HTTP/1.1 301 Moved Permanently\r\nLocation: /j/$current/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.ISO_8859_1))
            return out.flush()
        }
        val rest = match.groupValues[2]
        when {
            rest == "/" || rest == "/index.html" -> {
                // Link previews (WhatsApp, Telegram…) need absolute addresses: the page gets this JAM's own.
                val host = headers["host"]?.takeIf { it.matches(Regex("[A-Za-z0-9.:-]{3,80}")) }
                    ?: "${localAddress()}:${server?.localPort}"
                sendAsset(out, "index.html", origin = "http://$host/j/$current/")
            }
            rest == "/api/state" -> send(out, 200, "application/json; charset=utf-8", state.toByteArray())
            rest.startsWith("/api/") -> {
                if (method != "GET" && method != "POST") return send(out, 405, "application/json", "{}".toByteArray())
                val name = rest.removePrefix("/api/")
                if (!name.matches(Regex("[a-z]{2,20}"))) return send(out, 404, "application/json", "{}".toByteArray())
                val params = JSObject()
                query.split('&').filter { it.contains('=') }.take(20).forEach {
                    params.put(URLDecoder.decode(it.substringBefore('='), "UTF-8"), URLDecoder.decode(it.substringAfter('='), "UTF-8").take(300))
                }
                val (status, response) = ask(name, method, params, body, (headers["x-jam-guest"] ?: "").take(80), ip)
                send(out, status, "application/json; charset=utf-8", response.toByteArray())
            }
            rest.matches(Regex("^/[a-z0-9_-]{1,40}\\.(png|jpg|svg|css|js|webmanifest)$")) -> sendAsset(out, rest.removePrefix("/"))
            else -> send(out, 404, "text/plain; charset=utf-8", "No encontrado".toByteArray())
        }
    }

    /** Hands a guest's request to MURMUR's web layer and waits for its answer. */
    private fun ask(name: String, method: String, params: JSObject, body: String, guest: String, ip: String): Pair<Int, String> {
        val id = "j" + counter.incrementAndGet()
        val future = CompletableFuture<Pair<Int, String>>()
        pending[id] = future
        notifyListeners("jamRequest", JSObject().put("id", id).put("name", name).put("method", method).put("params", params)
            .put("body", body.take(MAX_BODY)).put("guest", guest).put("ip", ip).put("at", System.currentTimeMillis()))
        val wait = if (name == "control") CONTROL_WAIT_MS else 20_000L
        val answer = runCatching { future.get(wait, TimeUnit.MILLISECONDS) }.getOrNull()
        pending.remove(id)
        // Locked for long, Android may hold the web layer back: pause and skip still work from here.
        // (The web layer drops a control request that reaches it this late, so it never runs twice.)
        return answer ?: (if (name == "control") nativeControl(guest.substringBefore('|'), body) else null)
            ?: (504 to "{\"error\":\"MURMUR tardó en responder. Intenta de nuevo.\"}")
    }

    private fun nativeControl(guest: String, body: String): Pair<Int, String>? {
        val djs = runCatching { JSONObject(state).optJSONArray("djs") }.getOrNull() ?: return null
        if ((0 until djs.length()).none { djs.optString(it) == guest }) return 403 to "{\"error\":\"Solo los DJ de la JAM pueden hacer esto.\"}"
        val action = runCatching { JSONObject(body).optString("action") }.getOrNull() ?: return null
        val done = CompletableFuture<Boolean>()
        main.post {
            done.complete(runCatching {
                val service = HybridMediaService.instance
                if (service?.track == null) false else when (action) {
                    "toggle" -> MurmurWidget.toggle(service)
                    "next" -> { service.advanceNative(); true }
                    "previous" -> { service.previousNative(); true }
                    else -> false
                }
            }.getOrDefault(false))
        }
        return if (runCatching { done.get(3, TimeUnit.SECONDS) }.getOrDefault(false)) 200 to "{\"ok\":true}" else null
    }

    /** A request that came over the internet (already decrypted). */
    private fun fromRelay(request: JSONObject, reply: (String) -> Unit) {
        val name = request.optString("name").takeIf { it.matches(Regex("[a-z]{2,20}")) } ?: return
        val params = JSObject()
        request.optJSONObject("params")?.let { given -> given.keys().asSequence().take(20).forEach { params.put(it.take(20), given.optString(it).take(300)) } }
        runCatching {
            pool.execute {
                val (status, body) = ask(name, "POST", params, request.optJSONObject("body")?.toString() ?: "", request.optString("guest").take(80), "")
                reply(JSONObject().put("rid", request.optString("rid")).put("status", status).put("body", runCatching { JSONObject(body) }.getOrDefault(JSONObject())).toString())
            }
        }
    }

    private fun sendAsset(out: OutputStream, name: String, status: Int = 200, origin: String? = null) {
        val raw = runCatching { context.assets.open("public/jam/$name").use { it.readBytes() } }.getOrNull()
            ?: return send(out, 404, "text/plain; charset=utf-8", "No encontrado".toByteArray())
        val bytes = if (origin != null) String(raw, Charsets.UTF_8).replace("{{ORIGIN}}", origin).toByteArray() else raw
        val type = when (name.substringAfterLast('.')) {
            "html" -> "text/html; charset=utf-8"; "png" -> "image/png"; "jpg" -> "image/jpeg"; "svg" -> "image/svg+xml"
            "css" -> "text/css; charset=utf-8"; "js" -> "text/javascript; charset=utf-8"; else -> "application/manifest+json"
        }
        send(out, status, type, bytes, cache = name.endsWith(".png") || name.endsWith(".jpg") || name.endsWith(".svg"))
    }

    private fun send(out: OutputStream, status: Int, type: String, bytes: ByteArray, cache: Boolean = false) {
        val reason = mapOf(200 to "OK", 404 to "Not Found", 405 to "Method Not Allowed", 410 to "Gone", 413 to "Payload Too Large", 429 to "Too Many Requests", 400 to "Bad Request", 504 to "Gateway Timeout")[status] ?: "OK"
        val head = "HTTP/1.1 $status $reason\r\nContent-Type: $type\r\nContent-Length: ${bytes.size}\r\n" +
            "Cache-Control: ${if (cache) "max-age=86400" else "no-store"}\r\nX-Content-Type-Options: nosniff\r\n" +
            "Referrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
        out.write(head.toByteArray(Charsets.ISO_8859_1))
        out.write(bytes)
        out.flush()
    }

    private fun readLine(input: BufferedInputStream): String? {
        val buffer = ByteArrayOutputStream()
        while (true) {
            val b = input.read()
            if (b < 0) return if (buffer.size() == 0) null else buffer.toString("UTF-8")
            if (b == '\n'.code) break
            if (b != '\r'.code) buffer.write(b)
            if (buffer.size() > 8192) return null
        }
        return buffer.toString("UTF-8")
    }

    private fun newToken(): String {
        val alphabet = "abcdefghjkmnpqrstuvwxyz23456789"
        val random = SecureRandom()
        return (1..8).map { alphabet[random.nextInt(alphabet.length)] }.joinToString("")
    }

    /** The phone's address on the Wi-Fi or on its own hotspot (IPv4, private range). */
    private fun localAddress(): String? {
        val candidates = runCatching { NetworkInterface.getNetworkInterfaces().toList() }.getOrDefault(emptyList())
            .filter { runCatching { it.isUp && !it.isLoopback }.getOrDefault(false) }
            .flatMap { nic -> nic.inetAddresses.toList().filterIsInstance<Inet4Address>().filter { it.isSiteLocalAddress }.map { nic.name to it.hostAddress } }
        val rank = { name: String -> when { name.startsWith("wlan") -> 0; name.startsWith("ap") || name.startsWith("swlan") || name.contains("softap") -> 1; name.startsWith("eth") -> 2; name.startsWith("rndis") -> 3; else -> 4 } }
        // Mobile data addresses (rmnet, ccmni) are not reachable by people nearby.
        return candidates.filterNot { it.first.startsWith("rmnet") || it.first.startsWith("ccmni") || it.first.startsWith("v4-") }
            .minByOrNull { rank(it.first) }?.second
    }

    private companion object {
        val PORTS = listOf(8737, 8738, 8739, 8747)
        const val MAX_BODY = 32_000
        const val MAX_ANSWER = 1_000_000
        const val CONTROL_WAIT_MS = 4_000L
    }
}

/** An address of a JAM's API on a home network or hotspot, and nothing else. */
internal data class JamGuestUrl(val ip: String, val port: Int, val target: String) {
    companion object {
        private val SHAPE = Regex("^http://(\\d{1,3}(?:\\.\\d{1,3}){3}):(\\d{4,5})(/j/[A-Za-z0-9_-]{6,64}/api/[a-z]{2,20}(?:\\?[!-~]{0,2000})?)$")
        fun parse(url: String): JamGuestUrl? {
            val (ip, port, target) = SHAPE.find(url)?.destructured ?: return null
            val parts = ip.split('.').map { it.toInt() }
            val nearby = parts.all { it < 256 } &&
                (parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && parts[1] in 16..31)
            return if (nearby && port.toInt() in 1024..65535) JamGuestUrl(ip, port.toInt(), target) else null
        }
    }
}
