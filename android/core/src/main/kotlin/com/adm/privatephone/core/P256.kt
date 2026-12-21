package com.adm.privatephone.core

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.PrivateKey
import java.security.interfaces.ECPublicKey
import java.security.spec.ECFieldFp
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.security.spec.PKCS8EncodedKeySpec
import javax.crypto.KeyAgreement

/** P-256 keys as the server and the browsers write them: uncompressed points, 65 bytes. */
object P256 {
    const val PUBLIC_KEY_BYTES = 65
    private const val COORDINATE_BYTES = 32
    private const val UNCOMPRESSED: Byte = 4

    private val spec: ECParameterSpec = AlgorithmParameters.getInstance("EC").run {
        init(ECGenParameterSpec("secp256r1"))
        getParameterSpec(ECParameterSpec::class.java)
    }

    fun raw(key: ECPublicKey): ByteArray =
        byteArrayOf(UNCOMPRESSED) + coordinate(key.w.affineX) + coordinate(key.w.affineY)

    /** Throws unless the bytes are a point on the curve. */
    fun publicKey(raw: ByteArray): ECPublicKey {
        require(raw.size == PUBLIC_KEY_BYTES && raw[0] == UNCOMPRESSED) { "not an uncompressed P-256 point" }
        val x = BigInteger(1, raw.copyOfRange(1, 1 + COORDINATE_BYTES))
        val y = BigInteger(1, raw.copyOfRange(1 + COORDINATE_BYTES, PUBLIC_KEY_BYTES))
        val p = (spec.curve.field as ECFieldFp).p
        val onCurve = y.modPow(BigInteger.TWO, p) == (x.pow(3) + spec.curve.a * x + spec.curve.b).mod(p)
        require(x < p && y < p && onCurve) { "not a point on P-256" }
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(x, y), spec)) as ECPublicKey
    }

    fun privateKey(pkcs8: ByteArray): PrivateKey = KeyFactory.getInstance("EC").generatePrivate(PKCS8EncodedKeySpec(pkcs8))

    fun agree(privateKey: PrivateKey, otherRaw: ByteArray): ByteArray = KeyAgreement.getInstance("ECDH").run {
        init(privateKey)
        doPhase(publicKey(otherRaw), true)
        generateSecret()
    }

    private fun coordinate(value: BigInteger): ByteArray {
        val bytes = value.toByteArray().dropWhile { it == 0.toByte() }.toByteArray()
        return ByteArray(COORDINATE_BYTES - bytes.size) + bytes
    }
}
