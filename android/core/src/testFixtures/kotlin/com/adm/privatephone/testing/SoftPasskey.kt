package com.adm.privatephone.testing

import com.adm.privatephone.core.toBase64Url
import java.math.BigInteger
import java.net.HttpURLConnection
import java.net.URI
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPrivateKeySpec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** Runs one command on the test server's control port; see android/test-server/harness.mjs. */
fun control(address: String, command: String, body: JsonObject = JsonObject(emptyMap())): JsonElement {
    val connection = URI("$address/$command").toURL().openConnection() as HttpURLConnection
    connection.requestMethod = "POST"
    connection.doOutput = true
    connection.outputStream.use { it.write(body.toString().encodeToByteArray()) }
    check(connection.responseCode == 200) {
        // No error stream means the answer had no body.
        "$command answered ${connection.responseCode}: ${connection.errorStream?.readBytes()?.decodeToString()}"
    }
    return Json.parseToJsonElement(connection.inputStream.readBytes().decodeToString())
}

/**
 * The one passkey of the tests: it answers a WebAuthn request as Credential Manager hands it
 * back. Its private key is the number 1, so the test and the stand-in passkey app share it.
 */
object SoftPasskey {
    private val curve = AlgorithmParameters.getInstance("EC").run {
        init(ECGenParameterSpec("secp256r1"))
        getParameterSpec(ECParameterSpec::class.java)
    }
    private val privateKey = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger.ONE, curve))
    private val id = ByteArray(16) { it.toByte() }.toBase64Url()

    /** What the harness's `passkey` command saves: the id, and the key as a COSE map (EC2, ES256, P-256, x, y). */
    val registration: JsonObject
        get() {
            fun hex(s: String) = s.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            fun coordinate(n: BigInteger) = hex(n.toString(16).padStart(64, '0'))
            val cose = hex("a5010203262001215820") + coordinate(curve.generator.affineX) +
                hex("225820") + coordinate(curve.generator.affineY)
            return buildJsonObject {
                put("id", id)
                put("cose", cose.toBase64Url())
            }
        }

    fun answer(optionsJson: String, origin: String): String {
        val options = Json.parseToJsonElement(optionsJson).jsonObject
        val sha256 = MessageDigest.getInstance("SHA-256")
        val clientData = buildJsonObject {
            put("type", "webauthn.get")
            put("challenge", options.getValue("challenge"))
            put("origin", origin)
        }.toString().encodeToByteArray()
        val userPresentAndVerified: Byte = 5
        val authenticatorData = sha256.digest(options.getValue("rpId").jsonPrimitive.content.encodeToByteArray()) +
            userPresentAndVerified + ByteArray(4)
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(privateKey)
            update(authenticatorData + sha256.digest(clientData))
            sign()
        }
        return buildJsonObject {
            put("id", id)
            put("rawId", id)
            put("type", "public-key")
            putJsonObject("response") {
                put("clientDataJSON", clientData.toBase64Url())
                put("authenticatorData", authenticatorData.toBase64Url())
                put("signature", signature.toBase64Url())
            }
            put("clientExtensionResults", JsonObject(emptyMap()))
        }.toString()
    }
}
