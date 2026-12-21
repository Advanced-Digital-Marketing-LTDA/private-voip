package com.adm.privatephone.core

import com.adm.privatephone.testing.control
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.function.Executable

/** The real server, started by android/test-server/harness.mjs, and its control port. */
object Harness {
    val origin: String = required("APP_URL")
    private val controlAddress = required("CONTROL_URL")

    fun call(command: String, body: JsonObject = JsonObject(emptyMap())): JsonElement = control(controlAddress, command, body)

    fun text(command: String, field: String) = call(command).jsonObject.getValue(field).jsonPrimitive.content

    fun receive(n: Int, from: String, body: String, arrivedAt: String, files: List<OutgoingFile> = emptyList(), missing: Int = 0): String {
        val sid = "SM" + n.toString(16).padStart(32, '0')
        call("receive", buildJsonObject {
            put("sid", sid)
            put("from", from)
            put("body", body)
            put("arrivedAt", arrivedAt)
            put("missing", missing)
            putJsonArray("files") {
                files.forEach { addJsonObject { put("contentType", it.contentType); put("data", it.data.toBase64Url()) } }
            }
        })
        return sid
    }

    private fun required(name: String) = checkNotNull(System.getenv(name)) { "$name must be set; see Commands in AGENTS.md" }
}

class MemorySession(override var token: String? = null) : SessionStore

/** A device key in memory, standing in for the one Android Keystore holds. */
class SoftKey : KeyHolder {
    private val pair: KeyPair = newPair()
    override val publicRaw: ByteArray = P256.raw(pair.public as ECPublicKey)
    override fun agree(otherRaw: ByteArray): ByteArray = P256.agree(pair.private, otherRaw)
}

fun newPair(): KeyPair = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec("secp256r1"))
    generateKeyPair()
}

/** One phone: its key, session and API. */
class Phone(signedIn: Boolean = true) {
    val session = MemorySession(if (signedIn) Harness.text("session", "token") else null)
    val api = ServerApi(Harness.origin, session)
    val key = SoftKey()
    val steps = DeviceSteps(api, key, "Test phone")

    fun approved(): Texts {
        steps.standing()
        Harness.call("approve")
        return Texts(api, (steps.standing() as Standing.Approved).key)
    }
}

inline fun <reified T : Throwable> assertFails(message: String? = null, crossinline block: () -> Unit): T {
    val thrown = org.junit.jupiter.api.Assertions.assertThrows(T::class.java, Executable { block() })
    if (message != null) assertEquals(message, thrown.message)
    return thrown
}

/** JUnit needs test methods to return nothing. */
fun property(block: suspend () -> Unit) = runBlocking { block() }

fun json(vararg fields: Pair<String, String>) = JsonObject(fields.associate { (k, v) -> k to JsonPrimitive(v) })
