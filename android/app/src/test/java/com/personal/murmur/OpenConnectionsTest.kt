package com.personal.murmur

import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.io.DataInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.UnknownHostException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import okhttp3.Dns
import okhttp3.Protocol
import okhttp3.Request
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowNetworkCapabilities

/** When the signal comes back the app asks on a new line, not on the one that died with it. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class OpenConnectionsTest {
    /** Each line answers once and then goes dead: open, and without a word. */
    private class Server : AutoCloseable {
        val socket = ServerSocket(0)
        val lines = AtomicInteger()
        init {
            thread(isDaemon = true) {
                while (!socket.isClosed) {
                    val line = runCatching { socket.accept() }.getOrNull() ?: break
                    lines.incrementAndGet()
                    thread(isDaemon = true) {
                        runCatching {
                            val asked = line.getInputStream().bufferedReader()
                            while (asked.readLine().isNotEmpty()) Unit
                            line.getOutputStream().apply { write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".toByteArray()); flush() }
                            Thread.sleep(60_000)
                        }
                    }
                }
            }
        }
        fun ask() = NativeNetwork.client.newCall(Request.Builder().url("http://127.0.0.1:${socket.localPort}/").build())
            .execute().use { it.body!!.string() }
        override fun close() = socket.close()
    }

    /**
     * HTTP/2: one line for everybody. [quiet] takes what is asked and says nothing, like a network that brings no
     * data; [half] begins the next answer and stops there; [forget] never answers the next one.
     */
    private class Shared : AutoCloseable {
        private class Line(val socket: Socket) { @Volatile var quiet = false; @Volatile var half = false; @Volatile var forget = false }
        private val socket = ServerSocket(0)
        private val open = CopyOnWriteArrayList<Line>()
        private val client = NativeNetwork.client.newBuilder().protocols(listOf(Protocol.H2_PRIOR_KNOWLEDGE)).build()
        val lines get() = open.size
        init {
            thread(isDaemon = true) {
                while (!socket.isClosed) {
                    val line = Line(runCatching { socket.accept() }.getOrNull() ?: break).also { open.add(it) }
                    thread(isDaemon = true) { runCatching { serve(line) } }
                }
            }
        }
        private fun serve(line: Line) {
            val input = DataInputStream(line.socket.getInputStream())
            val output = line.socket.getOutputStream()
            fun send(type: Int, flags: Int, stream: Int, body: ByteArray = ByteArray(0)) {
                output.write(byteArrayOf(0, 0, body.size.toByte(), type.toByte(), flags.toByte(), 0, 0, (stream shr 8).toByte(), stream.toByte()) + body)
                output.flush()
            }
            input.readFully(ByteArray(24))
            send(type = 4, flags = 0, stream = 0)
            while (true) {
                val length = input.readUnsignedByte() shl 16 or input.readUnsignedShort()
                val type = input.readUnsignedByte(); val flags = input.readUnsignedByte(); val stream = input.readInt()
                input.readFully(ByteArray(length))
                if (line.quiet) continue
                if (type == 4 && flags and 1 == 0) send(type = 4, flags = 1, stream = 0)
                if (type != 1) continue
                if (line.forget) { line.forget = false; continue }
                // Complete headers and end of the answer (5), or more to come (4): «200» is the entry 8 of the table.
                send(type = 1, flags = if (line.half) 4 else 5, stream = stream, body = byteArrayOf(0x88.toByte()))
                if (line.half) line.quiet = true
            }
        }
        fun quiet(on: Boolean) = open.forEach { it.quiet = on }
        fun half() = open.forEach { it.half = true }
        fun forget() = open.forEach { it.forget = true }
        fun call() = client.newCall(Request.Builder().url("http://127.0.0.1:${socket.localPort}/").build())
        fun ask() = call().execute().use { it.body?.string(); it.code }
        fun askApart() = thread(isDaemon = true) { runCatching { ask() } }.also { Thread.sleep(250) }
        override fun close() { socket.close(); open.forEach { runCatching { it.socket.close() } } }
    }
    @After fun backToNormal() { OpenConnections.silentMs = 3_000 }

    @Test fun nobodyNewIsPutOnALineWhereAnAnswerDoesNotCome() = Shared().use { server ->
        OpenConnections.silentMs = 900
        assertEquals(200, server.ask()); assertEquals(200, server.ask())
        assertEquals("They do not share the line", 1, server.lines)
        server.quiet(true)
        val stuck = server.askApart()
        val soon = server.askApart()
        assertTrue("The line was not silent", stuck.isAlive && soon.isAlive)
        assertEquals("Too soon to know", 1, server.lines)
        Thread.sleep(700)
        val began = System.currentTimeMillis()
        assertEquals(200, server.ask())
        assertTrue("It waited on the silent line", System.currentTimeMillis() - began < 1_000)
        assertEquals(2, server.lines)
        assertTrue("What was on its way was cut", stuck.isAlive && soon.isAlive)
    }

    /** The answer began and its content stopped on the way: whatever joined that line would wait behind it. */
    @Test fun nobodyJoinsALineWhoseAnswerStoppedHalfWay() = Shared().use { server ->
        OpenConnections.silentMs = 500
        assertEquals(200, server.ask())
        server.half()
        val stuck = server.askApart()
        Thread.sleep(500)
        val began = System.currentTimeMillis()
        assertEquals(200, server.ask())
        assertTrue("It waited on the silent line", System.currentTimeMillis() - began < 1_000)
        assertEquals(2, server.lines)
        assertTrue("What was on its way was cut", stuck.isAlive)
    }

    /** One answer takes long and the others come as always: the line is fine. */
    @Test fun aSlowAnswerDoesNotCostTheOthersTheirLine() = Shared().use { server ->
        OpenConnections.silentMs = 600
        assertEquals(200, server.ask())
        server.forget()
        val slow = server.askApart()
        repeat(4) { assertEquals(200, server.ask()); Thread.sleep(200) }
        assertTrue("It did answer", slow.isAlive)
        assertEquals("It opened another one for nothing", 1, server.lines)
    }

    @Test fun whoGivesUpLeavesTheSilentLineToNobody() = Shared().use { server ->
        OpenConnections.silentMs = 500
        assertEquals(200, server.ask())
        server.quiet(true)
        val call = server.call()
        thread(isDaemon = true) { Thread.sleep(800); call.cancel() }
        assertTrue(runCatching { call.execute() }.isFailure)
        val began = System.currentTimeMillis()
        assertEquals(200, server.ask())
        assertTrue("It waited on the silent line", System.currentTimeMillis() - began < 1_000)
        assertEquals(2, server.lines)
    }

    /** Each letter typed in the search gives up on the previous one: the line is as good as before. */
    @Test fun whoGivesUpAtOnceKeepsTheLine() = Shared().use { server ->
        assertEquals(200, server.ask())
        server.quiet(true)
        val call = server.call()
        thread(isDaemon = true) { Thread.sleep(150); call.cancel() }
        assertTrue(runCatching { call.execute() }.isFailure)
        server.quiet(false)
        assertEquals(200, server.ask())
        assertEquals("It opened another one for nothing", 1, server.lines)
    }

    @Test fun aNetworkThatBringsNothingLeavesWhatIsComingAndNobodyJoins() = Shared().use { server ->
        assertEquals(200, server.ask())
        server.quiet(true)
        val coming = server.askApart()
        OpenConnections.leaveOpen()
        assertEquals(200, server.ask())
        assertEquals(2, server.lines)
        assertTrue("It was cut in the middle", coming.isAlive)
    }

    @Test fun theFirstRequestAfterALossDoesNotWaitOnTheDeadLine() = Server().use { server ->
        assertEquals("ok", server.ask())
        OpenConnections.drop(inUse = true).join()
        val began = System.currentTimeMillis()
        assertEquals("ok", server.ask())
        assertTrue("It waited on the old line", System.currentTimeMillis() - began < 5_000)
        assertEquals(2, server.lines.get())
    }

    @Test fun aRequestCaughtByTheLossIsFreed() = Server().use { server ->
        assertEquals("ok", server.ask())
        val caught = thread(isDaemon = true) { runCatching { server.ask() } }
        Thread.sleep(400)
        assertTrue("The line was not dead", caught.isAlive)
        OpenConnections.drop(inUse = true).join()
        caught.join(5_000)
        assertFalse("It would wait 35 s", caught.isAlive)
    }

    /** A network that is there and brings nothing counts as none: it is asked for real, and quickly. */
    @Test fun aNetworkThatDoesNotAnswerIsTakenForDead() {
        val context = RuntimeEnvironment.getApplication()
        val manager = context.getSystemService(ConnectivityManager::class.java)
        fun signal(on: Boolean) = ShadowNetworkCapabilities.newInstance().let {
            if (on) shadowOf(it).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            else shadowOf(it).removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            shadowOf(manager).setNetworkCapabilities(manager.activeNetwork, it)
        }
        signal(true)
        Server().use { server ->
            val url = "http://127.0.0.1:${server.socket.localPort}/"
            assertTrue(NetworkState.reaches(context, url)); assertTrue("Each time on a new line", NetworkState.reaches(context, url))
            assertEquals(2, server.lines.get())
            signal(false); assertFalse(NetworkState.reaches(context, url)); assertEquals("It asked without a network", 2, server.lines.get())
        }
        signal(true)
        ServerSocket(0).use { silent ->
            val began = System.currentTimeMillis()
            assertFalse(NetworkState.reaches(context, "http://127.0.0.1:${silent.localPort}/", 700))
            assertTrue("It took too long to know", System.currentTimeMillis() - began < 3_000)
        }
        // Looking for the address of the site is outside the limit of a request: without data it takes up to 19 s.
        val lost = NativeNetwork.client.newBuilder().dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> { Thread.sleep(6_000); throw UnknownHostException(hostname) }
        }).build()
        val began = System.currentTimeMillis()
        assertFalse(NetworkState.reaches(context, "http://murmur.test/", 500, lost))
        assertTrue("It waited for the address", System.currentTimeMillis() - began < 3_000)
    }

    @Test fun aNetworkThatBroughtNothingLeavesNoLineToWaitOn() = Server().use { server ->
        val context = RuntimeEnvironment.getApplication()
        val manager = context.getSystemService(ConnectivityManager::class.java)
        shadowOf(manager).setNetworkCapabilities(manager.activeNetwork, ShadowNetworkCapabilities.newInstance()
            .also { shadowOf(it).addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) })
        assertEquals("ok", server.ask())
        ServerSocket(0).use { silent -> assertFalse(NetworkState.reaches(context, "http://127.0.0.1:${silent.localPort}/", 500)) }
        val began = System.currentTimeMillis()
        assertEquals("ok", server.ask())
        assertTrue("It waited on the old line", System.currentTimeMillis() - began < 5_000)
        assertEquals(2, server.lines.get())
    }

    @Test fun aChangeOfNetworkLetsWhatIsComingFinish() = Server().use { server ->
        assertEquals("ok", server.ask())
        val coming = thread(isDaemon = true) { runCatching { server.ask() } }
        Thread.sleep(400)
        OpenConnections.drop(inUse = false).join()
        coming.join(600)
        assertTrue("It was cut in the middle", coming.isAlive)
    }
}
