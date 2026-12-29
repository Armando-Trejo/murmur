package com.personal.murmur

import java.io.File
import java.net.ServerSocket
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** A cover seen once is there without a signal, however short a life its server gives it. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class CoversTest {
    @get:Rule val folder = TemporaryFolder()

    private class Server(status: String, type: String, body: ByteArray) : AutoCloseable {
        val socket = ServerSocket(0)
        val asked = AtomicInteger()
        init {
            thread(isDaemon = true) {
                while (!socket.isClosed) {
                    val line = runCatching { socket.accept() }.getOrNull() ?: break
                    asked.incrementAndGet()
                    runCatching {
                        line.use {
                            val head = it.getInputStream().bufferedReader()
                            while (head.readLine().isNotEmpty()) Unit
                            it.getOutputStream().apply {
                                write(("HTTP/1.1 $status\r\nContent-Type: $type\r\nCache-Control: private, max-age=0, no-store\r\n" +
                                    "Pragma: no-cache\r\nExpires: 0\r\nVary: *\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n").toByteArray())
                                write(body)
                                flush()
                            }
                        }
                    }
                }
            }
        }
        val url get() = "http://127.0.0.1:${socket.localPort}/cover.jpg"
        override fun close() = socket.close()
    }

    private fun covers(name: String = "covers"): OkHttpClient = Covers.open(File(folder.root, name))
    private fun OkHttpClient.get(url: String) = newCall(Request.Builder().url(url).build()).execute().use { it.code to it.body!!.string() }

    @Test fun aCoverSeenOnceIsThereWithoutASignal() {
        val client = covers()
        val server = Server("200 OK", "image/jpeg", "cover".toByteArray())
        val url = server.url
        assertEquals(200 to "cover", client.get(url))
        assertEquals(1, server.asked.get())
        server.close()
        assertEquals(200 to "cover", client.get(url))
    }

    @Test fun whatIsNotACoverIsNotKept() {
        val client = covers()
        Server("404 Not Found", "image/jpeg", "grey".toByteArray()).use { server ->
            assertEquals(404, client.get(server.url).first)
            client.get(server.url)
            assertEquals(2, server.asked.get())
        }
        Server("200 OK", "text/html", "sorry".toByteArray()).use { server ->
            client.get(server.url)
            client.get(server.url)
            assertEquals(2, server.asked.get())
        }
    }

    @Test fun theSameCoverHasOneAddressForAll() {
        fun of(url: String?) = Covers.address(JSONObject().put("artworkUrl", url))
        assertEquals("https://lh3.googleusercontent.com/abc=w1080-h1080-l90-rj", of("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj"))
        val small = YouTubeArtwork.hd("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj", 300)
        assertEquals(of("https://lh3.googleusercontent.com/abc=w120-h120-l90-rj"), of(small))
        assertEquals("https://i.scdn.co/image/ab67616d0000b273abc", of("https://i.scdn.co/image/ab67616d0000b273abc"))
        for (none in listOf(null, "", "http://example.com/a.jpg", "data:image/png;base64,AAAA", "file:///a.jpg")) assertNull(of(none))
    }
}
