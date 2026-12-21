package com.adm.privatephone.core

import javax.crypto.AEADBadTagException

class RecoveryKeyException(message: String) : Exception(message)

/** The recovery key the web app showed once: 53 characters holding 32 bytes and a check byte. */
class RecoveryKey private constructor(private val key: ByteArray) {

    /** What the server compares, so it knows this device holds the recovery key. */
    fun verifier(): ByteArray = hkdf(key, ByteArray(0), "recovery-verifier")

    /** The account private key (PKCS #8) from the copy wrapped with the recovery key. */
    fun unwrap(wrap: ByteArray, accountRaw: ByteArray): ByteArray {
        require(wrap.size > 1 + Aes.IV_BYTES && wrap[0] == VERSION) { "unknown recovery wrap" }
        val iv = wrap.copyOfRange(1, 1 + Aes.IV_BYTES)
        val body = wrap.copyOfRange(1 + Aes.IV_BYTES, wrap.size)
        try {
            return Aes.decrypt(hkdf(key, ByteArray(0), "recovery-wrap"), iv, body, accountRaw)
        } catch (_: AEADBadTagException) {
            throw RecoveryKeyException("That recovery key doesn't match this account.")
        }
    }

    companion object {
        private const val VERSION: Byte = 1
        private const val KEY_BYTES = 32
        private const val CHARS = 53

        /** Reads the key as typed or pasted: any case, any grouping, O for 0 and I or L for 1. */
        fun parse(typed: String): RecoveryKey {
            val chars = typed.uppercase().replace('O', '0').replace('I', '1').replace('L', '1')
                .filter { it in '0'..'9' || it in 'A'..'Z' }
            val values = chars.map { BASE32.indexOf(it) }
            if (chars.length != CHARS || -1 in values) throw incomplete()
            val bytes = ArrayList<Byte>(KEY_BYTES + 1)
            var bits = 0
            var count = 0
            for (value in values) {
                bits = (bits shl BASE32_BITS) or value
                count += BASE32_BITS
                if (count >= 8) {
                    count -= 8
                    bytes += (bits shr count).toByte()
                    bits = bits and ((1 shl count) - 1)
                }
            }
            val key = bytes.take(KEY_BYTES).toByteArray()
            // The last character has one spare bit, always 0.
            if (bits != 0 || crc8(key) != bytes[KEY_BYTES]) throw incomplete()
            return RecoveryKey(key)
        }

        private fun incomplete() = RecoveryKeyException("That isn't a complete recovery key; check it and try again.")
    }
}

/** CRC-8, polynomial 0x07: always catches one mistyped character. */
internal fun crc8(bytes: ByteArray): Byte {
    var crc = 0
    for (b in bytes) {
        crc = crc xor (b.toInt() and 0xff)
        repeat(8) { crc = if (crc and 0x80 != 0) ((crc shl 1) xor 0x07) and 0xff else crc shl 1 }
    }
    return crc.toByte()
}
