package com.adm.privatephone.core

import java.security.MessageDigest
import java.util.Base64

fun ByteArray.toBase64Url(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(this)

fun String.fromBase64Url(): ByteArray = Base64.getUrlDecoder().decode(this)

internal const val BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
internal const val BASE32_BITS = 5

/** Eight characters both devices show for one device key; the same as deviceCode() on the server. */
fun deviceCode(publicRaw: ByteArray): String {
    val hash = MessageDigest.getInstance("SHA-256").digest(publicRaw)
    val bits = hash.take(5).fold(0L) { acc, b -> (acc shl 8) or (b.toLong() and 0xff) }
    val code = (7 downTo 0).map { BASE32[((bits shr (it * BASE32_BITS)) and 31).toInt()] }.joinToString("")
    return code.take(4) + "-" + code.drop(4)
}
