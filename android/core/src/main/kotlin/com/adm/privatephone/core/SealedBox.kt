package com.adm.privatephone.core

import java.security.KeyPairGenerator
import java.security.SecureRandom
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** What a box is for; part of its key, so a box made for one purpose never opens as another. */
enum class Purpose(internal val label: String) {
    ACCOUNT_KEY("account-key"),
    MESSAGE("message"),
    MEDIA("media"),
    DEVICE_PROOF("device-proof"),
}

/** The holder of a P-256 private key. The device's own stays inside Android Keystore. */
interface KeyHolder {
    val publicRaw: ByteArray

    /** The ECDH secret shared with another public key. */
    fun agree(otherRaw: ByteArray): ByteArray
}

class UnopenedException(cause: AEADBadTagException) :
    Exception("Something from the server couldn't be opened: it was changed, or it isn't for this account.", cause)

internal object Aes {
    const val IV_BYTES = 12
    const val TAG_BYTES = 16

    fun encrypt(key: ByteArray, iv: ByteArray, plaintext: ByteArray, aad: ByteArray): ByteArray =
        cipher(Cipher.ENCRYPT_MODE, key, iv, aad).doFinal(plaintext)

    fun decrypt(key: ByteArray, iv: ByteArray, ciphertext: ByteArray, aad: ByteArray): ByteArray =
        cipher(Cipher.DECRYPT_MODE, key, iv, aad).doFinal(ciphertext)

    private fun cipher(mode: Int, key: ByteArray, iv: ByteArray, aad: ByteArray): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BYTES * 8, iv))
            updateAAD(aad)
        }
}

/** HKDF-SHA256 (RFC 5869) for one 32-byte output, which is all this app derives. */
internal fun hkdf(secret: ByteArray, salt: ByteArray, purpose: String): ByteArray {
    fun hmac(key: ByteArray, data: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, "HmacSHA256"))
            doFinal(data)
        }
    // RFC 5869: no salt means 32 zero bytes.
    val pseudoRandomKey = hmac(if (salt.isEmpty()) ByteArray(32) else salt, secret)
    return hmac(pseudoRandomKey, "private-voip/v1/$purpose".encodeToByteArray() + 1)
}

/**
 * Sealed boxes, byte for byte as server/src/sealed.ts writes them:
 * 0x01 | ephemeral public key (65) | iv (12) | AES-256-GCM ciphertext and tag.
 */
object SealedBox {
    private const val VERSION: Byte = 1
    private const val IV_AT = 1 + P256.PUBLIC_KEY_BYTES
    private const val BODY_AT = IV_AT + Aes.IV_BYTES

    fun seal(recipientRaw: ByteArray, plaintext: ByteArray, purpose: Purpose, aad: ByteArray): ByteArray {
        val pair = KeyPairGenerator.getInstance("EC").run {
            initialize(ECGenParameterSpec("secp256r1"))
            generateKeyPair()
        }
        val ephemeral = P256.raw(pair.public as ECPublicKey)
        val key = hkdf(P256.agree(pair.private, recipientRaw), ephemeral + recipientRaw, purpose.label)
        val iv = ByteArray(Aes.IV_BYTES).also(SecureRandom()::nextBytes)
        return byteArrayOf(VERSION) + ephemeral + iv + Aes.encrypt(key, iv, plaintext, aad)
    }

    /** Throws UnopenedException if anything doesn't match. */
    fun open(holder: KeyHolder, box: ByteArray, purpose: Purpose, aad: ByteArray): ByteArray {
        require(box.size >= BODY_AT + Aes.TAG_BYTES && box[0] == VERSION) { "not a sealed box" }
        val ephemeral = box.copyOfRange(1, IV_AT)
        val key = hkdf(holder.agree(ephemeral), ephemeral + holder.publicRaw, purpose.label)
        try {
            return Aes.decrypt(key, box.copyOfRange(IV_AT, BODY_AT), box.copyOfRange(BODY_AT, box.size), aad)
        } catch (e: AEADBadTagException) {
            throw UnopenedException(e)
        }
    }
}
