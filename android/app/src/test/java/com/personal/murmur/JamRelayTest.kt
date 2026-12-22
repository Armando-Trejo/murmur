package com.personal.murmur

import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28])
class JamRelayTest {
    @Test fun theLinkOpensTheJamAndNothingElse() {
        val secret = JamRelay.newSecret()
        assertTrue(secret.matches(Regex("[A-Za-z0-9_-]{20}")))
        val sealed = JamCrypto(secret).seal("q", "{\"name\":\"añade\"}")
        assertEquals("{\"name\":\"añade\"}", JamCrypto(secret).open("q", sealed))
        assertTrue("another JAM's secret", runCatching { JamCrypto(JamRelay.newSecret()).open("q", sealed) }.isFailure)
        assertTrue("an answer is not a request", runCatching { JamCrypto(secret).open("r", sealed) }.isFailure)
        assertFalse("the broker never sees the secret", JamCrypto.topic(secret).contains(secret))
    }
    /** Fixed values the guest page has to reach on its own (public/jam/index.html). */
    @Test fun theMeetingPointIsStable() {
        assertEquals("murmur-jam/" + java.security.MessageDigest.getInstance("SHA-256").digest("id:abc".toByteArray())
            .take(10).joinToString("") { "%02x".format(it) }, JamCrypto.topic("abc"))
    }
    /** A guest's app asks only a JAM of the same Wi-Fi, never any other address. */
    @Test fun aGuestOnlyReachesAJamNearby() {
        val good = JamGuestUrl.parse("http://192.168.1.20:8737/j/abcDEF123/api/search?q=hola%20t%C3%BA")!!
        assertEquals("192.168.1.20", good.ip); assertEquals(8737, good.port)
        assertEquals("/j/abcDEF123/api/search?q=hola%20t%C3%BA", good.target)
        listOf("http://8.8.8.8:8737/j/abcDEF123/api/state", "http://127.0.0.1:8737/j/abcDEF123/api/state", "http://192.168.1.999:8737/j/abcDEF123/api/state",
            "http://192.168.1.20:80/j/abcDEF123/api/state", "https://192.168.1.20:8737/j/abcDEF123/api/state", "http://192.168.1.20:8737/admin",
            "http://192.168.1.20:8737/j/abcDEF123/api/state\r\nX: 1", "").forEach { assertNull(it, JamGuestUrl.parse(it)) }
    }
    @Test fun packetsSurviveAnyFraming() {
        val big = ByteArray(40_000) { it.toByte() }
        val stream = Mqtt.publish("a/q", big, false) + Mqtt.publish("a/s", byteArrayOf(1, 2), true) + byteArrayOf(0xD0.toByte(), 0)
        val found = mutableListOf<Mqtt.Packet>()
        var rest = ByteArray(0)
        stream.toList().chunked(977).forEach { piece ->
            val (packets, left) = Mqtt.split(rest + piece.toByteArray())
            found += packets; rest = left
        }
        assertEquals(listOf(3, 3, 13), found.map { it.type })
        assertEquals(0, rest.size)
        val (topic, payload) = Mqtt.message(found[0])!!
        assertEquals("a/q", topic); assertArrayEquals(big, payload)
        assertEquals(1, found[1].flags and 1)
    }
    @Test fun pocketSensorReadsBothKindsOfHardware() {
        assertTrue(PocketGuard.isNear(0f, 5f)); assertFalse(PocketGuard.isNear(5f, 5f))
        assertTrue(PocketGuard.isNear(0f, 1f)); assertFalse(PocketGuard.isNear(1f, 1f))
        assertTrue(PocketGuard.isNear(2f, 10f)); assertFalse(PocketGuard.isNear(8f, 10f))
    }
}
