package com.adm.privatephone.core

import io.kotest.property.Arb
import io.kotest.property.arbitrary.byte
import io.kotest.property.arbitrary.byteArray
import io.kotest.property.arbitrary.element
import io.kotest.property.arbitrary.enum
import io.kotest.property.arbitrary.int
import io.kotest.property.checkAll
import java.security.interfaces.ECPublicKey
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

private val bytes = Arb.byteArray(Arb.int(0..300), Arb.byte())
private const val RUNS = 100

class CryptoTest {
    private val key = SoftKey()

    private fun hex(b: ByteArray) = b.joinToString("") { "%02x".format(it) }

    @Test
    fun `any message sealed to a key opens with that key`() = property {
        checkAll(RUNS, bytes, bytes, Arb.enum<Purpose>()) { message, aad, purpose ->
            assertArrayEquals(message, SealedBox.open(key, SealedBox.seal(key.publicRaw, message, purpose, aad), purpose, aad))
        }
    }

    @Test
    fun `a box with any one bit flipped never opens`() = property {
        checkAll(RUNS, bytes, Arb.int(0..Int.MAX_VALUE), Arb.int(0..7)) { message, at, bit ->
            val box = SealedBox.seal(key.publicRaw, message, Purpose.MESSAGE, message)
            val i = at % box.size
            box[i] = (box[i].toInt() xor (1 shl bit)).toByte()
            assertFails<Exception> { SealedBox.open(key, box, Purpose.MESSAGE, message) }
        }
    }

    @Test
    fun `a box cut short never opens`() = property {
        val box = SealedBox.seal(key.publicRaw, ByteArray(40), Purpose.MESSAGE, ByteArray(0))
        checkAll(RUNS, Arb.int(0 until box.size)) { length ->
            assertFails<Exception> { SealedBox.open(key, box.copyOf(length), Purpose.MESSAGE, ByteArray(0)) }
        }
        assertFails<IllegalArgumentException>("not a sealed box") {
            SealedBox.open(key, box.copyOf(93), Purpose.MESSAGE, ByteArray(0))
        }
        box[0] = 2
        assertFails<IllegalArgumentException>("not a sealed box") { SealedBox.open(key, box, Purpose.MESSAGE, ByteArray(0)) }
    }

    @Test
    fun `a box opens only with its own key, purpose and associated data`() {
        val aad = "SM1|inbound".encodeToByteArray()
        val box = SealedBox.seal(key.publicRaw, byteArrayOf(1, 2, 3), Purpose.MESSAGE, aad)
        assertFails<Exception> { SealedBox.open(SoftKey(), box, Purpose.MESSAGE, aad) }
        assertFails<Exception> { SealedBox.open(key, box, Purpose.MEDIA, aad) }
        assertFails<Exception> { SealedBox.open(key, box, Purpose.MESSAGE, "SM1|outbound".encodeToByteArray()) }
    }

    @Test
    fun `two boxes of one message share nothing but the version`() {
        val boxes = List(2) { SealedBox.seal(key.publicRaw, ByteArray(20), Purpose.MESSAGE, ByteArray(0)) }
        for (range in listOf(1..65, 66..77, 78..97)) {
            assertEquals(false, boxes[0].sliceArray(range).contentEquals(boxes[1].sliceArray(range)))
        }
    }

    @Test
    fun `public keys survive the trip through 65 bytes, whatever their leading zeros`() = property {
        repeat(600) {
            val public = newPair().public as ECPublicKey
            val raw = P256.raw(public)
            assertEquals(65, raw.size)
            assertEquals(public.w, P256.publicKey(raw).w)
        }
    }

    @Test
    fun `a point off the curve, or not a point at all, is refused before any key agreement`() = property {
        checkAll(RUNS, Arb.int(1..64), Arb.int(1..255)) { at, change ->
            val raw = key.publicRaw.copyOf()
            raw[at] = (raw[at].toInt() xor change).toByte()
            assertFails<IllegalArgumentException>("not a point on P-256") { P256.publicKey(raw) }
        }
        val shape = "not an uncompressed P-256 point"
        assertFails<IllegalArgumentException>(shape) { P256.publicKey(key.publicRaw.copyOf(64)) }
        assertFails<IllegalArgumentException>(shape) { P256.publicKey(key.publicRaw.copyOf().also { it[0] = 2 }) }
    }

    @Test
    fun `coordinates at or past the field's size are refused even when they name a point`() {
        // (0, y) is on the curve; x = p names the same point written wrongly.
        val y = "66485c780e2f83d72433bd5d84a06bb6541c2af31dae871728bf856a174f93f4"
        val p = "ffffffff00000001000000000000000000000000ffffffffffffffffffffffff"
        fun point(x: String) = "04$x$y".chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        P256.publicKey(point("0".repeat(64)))
        assertFails<IllegalArgumentException>("not a point on P-256") { P256.publicKey(point(p)) }
    }

    @Test
    fun `key derivation matches Node's hkdfSync, with and without a salt`() {
        val secret = ByteArray(32) { it.toByte() }
        assertEquals("d568b81f6fb07ba8271a99f02a9d56abd1214f008669b009c8a7767024a00e99", hex(hkdf(secret, byteArrayOf(9, 8, 7), "message")))
        assertEquals("8c138d32eac7144630f218375acd4ec7c79cde381f7f418fa7c359c35274bc72", hex(hkdf(secret, ByteArray(0), "recovery-wrap")))
    }

    @Test
    fun `any bytes survive base64url`() = property {
        checkAll(RUNS, bytes) { assertArrayEquals(it, it.toBase64Url().fromBase64Url()) }
        assertEquals("-_-_AQ", byteArrayOf(-5, -1, -65, 1).toBase64Url())
    }
}

/** Writes a recovery key as the web app does, so any key can be tried. */
fun recoveryText(key: ByteArray): String {
    val bits = (key + crc8(key)).joinToString("") { (it.toInt() and 0xff).toString(2).padStart(8, '0') } + "0"
    return bits.chunked(5).map { BASE32[it.toInt(2)] }.joinToString("").chunked(4).joinToString("-")
}

class RecoveryKeyTest {
    private val anyKey = Arb.byteArray(Arb.int(32..32), Arb.byte())
    private val incomplete = "That isn't a complete recovery key; check it and try again."

    @Test
    fun `any recovery key reads the same however it is typed`() = property {
        checkAll(RUNS, anyKey) { key ->
            val text = recoveryText(key)
            val expected = hkdf(key, ByteArray(0), "recovery-verifier")
            val sloppy = text.lowercase().replace("-", " ").replace('0', 'o').replace('1', 'l')
            for (typed in listOf(text, sloppy, " ${text.replace("-", "")}\n", text.replace('1', 'I'))) {
                assertArrayEquals(expected, RecoveryKey.parse(typed).verifier())
            }
        }
    }

    @Test
    fun `one mistyped character is always caught`() = property {
        checkAll(300, anyKey, Arb.int(0..52), Arb.element(BASE32.toList())) { key, at, typed ->
            val chars = recoveryText(key).replace("-", "").toCharArray()
            if (chars[at] != typed) {
                chars[at] = typed
                assertFails<RecoveryKeyException>(incomplete) { RecoveryKey.parse(String(chars)) }
            }
        }
    }

    @Test
    fun `a missing, extra or impossible character is caught`() {
        val text = recoveryText(ByteArray(32) { it.toByte() })
        for (typed in listOf("", text.dropLast(1), text + "0", "U" + text.drop(1))) {
            assertFails<RecoveryKeyException>(incomplete) { RecoveryKey.parse(typed) }
        }
    }

    @Test
    fun `a wrap of another kind is refused before it is opened`() {
        val recovery = RecoveryKey.parse(recoveryText(ByteArray(32)))
        val unknown = "unknown recovery wrap"
        assertFails<IllegalArgumentException>(unknown) { recovery.unwrap(ByteArray(80) { 2 }, ByteArray(65)) }
        assertFails<IllegalArgumentException>(unknown) { recovery.unwrap(ByteArray(13) { 1 }, ByteArray(65)) }
    }
}
