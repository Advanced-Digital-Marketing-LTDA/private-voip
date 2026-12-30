package com.adm.privatephone.core

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put

/** The unlock service's codes for what it answers in the app's place (server/src/unlock.ts). */
internal const val LOCKED = "locked"
internal const val NOT_RUNNING = "not_running"

/** The server's answer when it refuses a request; the message and code are the server's own. */
class ApiException(val status: Int, message: String, val code: String? = null, cause: Throwable? = null) : Exception(message, cause)

/** The server couldn't be reached, or the connection dropped before its whole answer came. */
open class UnreachableException(cause: IOException) : IOException(cause.message, cause)

/** The connection was made before it dropped, so the server may have acted on the request. */
private class LostAnswerException(cause: IOException) : UnreachableException(cause)

/** Nothing says whether the text was sent. */
class UnconfirmedException(override val cause: Exception) : Exception(cause)

/** Where the app keeps its session token between runs. */
interface SessionStore {
    var token: String?
}

data class DeviceState(
    val id: String,
    val publicKey: String,
    val approved: Boolean,
    val wrappedAccountKey: ByteArray?,
)

/** What the server knows about the account's keys; null when encryption isn't set up yet. */
class KeyState(val accountPublicRaw: ByteArray, val recoveryWrap: ByteArray, val device: DeviceState?)

/** The server's question to a device it already knows: open this, to show you hold the key. */
class Proof(val deviceId: String, val sealedToken: ByteArray, val ticket: String)

class SealedText(val sid: String, val direction: String, val sealed: ByteArray, val arrivedAt: String)

class SealedPage(val texts: List<SealedText>, val more: Boolean)

/** Who is calling, and how long it still rings. */
data class RingingCall(val from: String, val msLeft: Long)

/** A picture to send. */
class OutgoingFile(val contentType: String, val data: ByteArray)

/** Blocking calls to the server; call them off the main thread. */
class ServerApi(internal val origin: String, private val session: SessionStore) {
    /** Ties a sign-in's answer to its question; needed only between the two calls. */
    @Volatile
    private var flow: String? = null

    val hasSession: Boolean get() = session.token != null

    /** The WebAuthn request, as the JSON Android's Credential Manager takes. */
    fun loginOptions(): String = post("/api/auth/login/options", JsonObject(emptyMap())) { it.toString() }

    /** Signs in with the passkey's answer, as Credential Manager returned it. */
    fun login(responseJson: String) {
        post("/api/auth/login/verify", buildJsonObject { put("response", Json.parseToJsonElement(responseJson)) })
    }

    /** The WebAuthn request to unlock the server or start its app, as loginOptions(). */
    fun unlockOptions(): String = post("/api/unlock/options", JsonObject(emptyMap())) { it.toString() }

    /** Unlocks the server's encrypted volume; whether the phone app is starting now. */
    fun unlock(passphrase: String, responseJson: String): Boolean = start("/api/unlock", buildJsonObject {
        put("passphrase", passphrase)
        put("response", Json.parseToJsonElement(responseJson))
    })

    /** Starts the phone app on a server that is unlocked already; whether it's starting now. */
    fun startApp(responseJson: String): Boolean =
        start("/api/unlock/start", buildJsonObject { put("response", Json.parseToJsonElement(responseJson)) })

    private fun start(path: String, request: JsonObject): Boolean = post(path, request, UNLOCK_TIMEOUT_MS) { it.text("state") == "starting" }

    /** The name of the passkey this session signed in with. */
    fun passkey(): String = get("/api/session") { it.text("passkey") }

    fun logout() {
        post("/api/auth/logout", JsonObject(emptyMap()))
    }

    fun keys(): KeyState? = get("/api/keys") { state ->
        if (!state.getValue("setUp").jsonPrimitive.boolean) return@get null
        val device = state.getValue("device").takeIf { it != JsonNull }?.jsonObject
        KeyState(
            accountPublicRaw = state.text("accountPublicKey").fromBase64Url(),
            recoveryWrap = state.text("recoveryWrap").fromBase64Url(),
            device = device?.let {
                DeviceState(
                    id = it.text("id"),
                    publicKey = it.text("publicKey"),
                    approved = it.text("status") == "approved",
                    wrappedAccountKey = it.getValue("wrappedAccountKey").takeIf { key -> key != JsonNull }?.jsonPrimitive?.content?.fromBase64Url(),
                )
            },
        )
    }

    /** Introduces this device. A known one gets a proof to answer; a new one starts waiting for approval. */
    fun hello(publicRaw: ByteArray, label: String): Proof? {
        val request = buildJsonObject {
            put("publicKey", publicRaw.toBase64Url())
            put("label", label)
        }
        return post("/api/devices/hello", request) { answer ->
            answer["prove"]?.jsonObject?.let { Proof(it.text("deviceId"), it.text("sealedToken").fromBase64Url(), it.text("ticket")) }
        }
    }

    fun prove(proof: Proof, token: String) {
        post("/api/devices/prove", buildJsonObject {
            put("deviceId", proof.deviceId)
            put("token", token)
            put("ticket", proof.ticket)
        })
    }

    fun recover(verifier: ByteArray, wrappedAccountKey: ByteArray) {
        post("/api/devices/recover", buildJsonObject {
            put("recoveryVerifier", verifier.toBase64Url())
            put("wrappedAccountKey", wrappedAccountKey.toBase64Url())
        })
    }

    /** One page of stored texts, newest first, from just before the text `before`. */
    fun messages(before: String?): SealedPage = get("/api/messages" + if (before == null) "" else "?before=$before") { page ->
        val texts = page.getValue("messages").jsonArray.map {
            val m = it.jsonObject
            SealedText(m.text("sid"), m.text("direction"), m.text("sealed").fromBase64Url(), m.text("arrivedAt"))
        }
        SealedPage(texts, page.getValue("more").jsonPrimitive.boolean)
    }

    /** File n of a text, still sealed; null while the server is still fetching it from Twilio. */
    fun media(sid: String, n: Int): ByteArray? = try {
        get("/api/media?sid=$sid&n=$n") { it.text("sealed").fromBase64Url() }
    } catch (e: ApiException) {
        // Any other 404 means the request went wrong, not that the file is on its way.
        if (e.status == HttpURLConnection.HTTP_NOT_FOUND && e.code == NOT_STORED_YET) null else throw e
    }

    /** Returns the sent text's id. Throws UnconfirmedException unless the server said that it wasn't sent. */
    fun send(to: String, body: String, files: List<OutgoingFile>): String {
        val media: JsonArray = buildJsonArray {
            for (file in files) {
                add(buildJsonObject {
                    put("contentType", file.contentType)
                    put("data", file.data.toBase64Url())
                })
            }
        }
        val request = buildJsonObject {
            put("to", to)
            put("body", body)
            put("media", media)
        }
        try {
            // Twilio may take a while to accept pictures.
            return post("/api/messages/send", request, SEND_TIMEOUT_MS) { it.text("sid") }
        } catch (e: LostAnswerException) {
            throw UnconfirmedException(e)
        } catch (e: ApiException) {
            // The server can fail after Twilio has taken the text, and so can a proxy in front of it.
            if (wasNotSent(e)) throw e
            throw UnconfirmedException(e)
        }
    }

    private fun wasNotSent(e: ApiException) = when {
        e.status in REFUSED -> true
        e.code == NOT_SENT -> true
        else -> lockedPlace(e) != null
    }

    /** Where pushes for this device go, and the keys that encrypt them. */
    fun subscribe(endpoint: String, p256dh: String, auth: String) {
        post("/api/push/subscribe", buildJsonObject {
            put("endpoint", endpoint)
            put("keys", buildJsonObject {
                put("p256dh", p256dh)
                put("auth", auth)
            })
        })
    }

    fun unsubscribe() {
        post("/api/push/unsubscribe", JsonObject(emptyMap()))
    }

    /** The call with that id, as the push named it; null if it doesn't ring any more. */
    fun ringing(id: String): RingingCall? = try {
        get("/api/calls?id=$id") { call ->
            RingingCall(call.text("from"), call.getValue("msLeft").jsonPrimitive.long).takeIf { call.getValue("ringing").jsonPrimitive.boolean }
        }
    } catch (e: ApiException) {
        if (e.code == NO_SUCH_CALL) null else throw e
    }

    /** Ends a call that isn't answered yet, for its caller and every other device. */
    fun decline(id: String) {
        try {
            post("/api/calls/decline", buildJsonObject { put("id", id) })
        } catch (e: ApiException) {
            // The call was over already, which is what was asked for.
            if (e.status != HttpURLConnection.HTTP_CONFLICT) throw e
        }
    }

    /** What the Twilio SDK shows Twilio to make or take a call. */
    fun callToken(): String = get("/api/voice/token") { it.text("token") }

    /** How many seconds an incoming call rings, on every device. */
    fun ringSeconds(): Int = get("/api/ring-time") { it.getValue("seconds").jsonPrimitive.int }

    fun saveRingSeconds(seconds: Int) {
        post("/api/ring-time", buildJsonObject { put("seconds", seconds) })
    }

    private fun JsonObject.text(name: String): String {
        val value = getValue(name).jsonPrimitive
        require(value.isString) { "$name isn't text" }
        return value.content
    }

    private fun <T> get(path: String, read: (JsonObject) -> T): T = request("GET", path, null, TIMEOUT_MS, read)

    private fun post(path: String, body: JsonObject) = post(path, body) { }

    private fun <T> post(path: String, body: JsonObject, timeoutMs: Int = TIMEOUT_MS, read: (JsonObject) -> T): T =
        request("POST", path, body, timeoutMs, read)

    private fun <T> request(method: String, path: String, body: JsonObject?, timeoutMs: Int, read: (JsonObject) -> T): T {
        val connection = URI(origin + path).toURL().openConnection() as HttpURLConnection
        val token = session.token
        var connected = false
        try {
            connection.requestMethod = method
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = timeoutMs
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            // Some Java versions ask for a web page unless told otherwise, and the server would send one.
            connection.setRequestProperty("Accept", "application/json")
            // The server takes changes only from its own origin.
            connection.setRequestProperty("Origin", origin)
            val cookies = listOfNotNull(token?.let { "$SESSION_COOKIE=$it" }, flow?.let { "$FLOW_COOKIE=$it" })
            if (cookies.isNotEmpty()) connection.setRequestProperty("Cookie", cookies.joinToString("; "))
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                val bytes = body.toString().encodeToByteArray()
                // Without a fixed length the connection sends the request again by itself when it
                // drops before the answer, which could send a text twice.
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.connect()
                connected = true
                connection.outputStream.use { it.write(bytes) }
            }
            val status = connection.responseCode
            val ok = status == HttpURLConnection.HTTP_OK
            val text = (if (ok) connection.inputStream else connection.errorStream)?.use { it.readBytes().decodeToString() }.orEmpty()
            if (!ok) {
                // A late answer to an old request, or to one made signed out, must not end a session that began since.
                if (status == HttpURLConnection.HTTP_UNAUTHORIZED && token != null && session.token == token) session.token = null
                throw refusal(status, text)
            }
            connection.headerFields.filterKeys { it.equals("Set-Cookie", ignoreCase = true) }.values.flatten().forEach(::keepCookie)
            return readAnswer(status, text, read)
        } catch (e: IOException) {
            throw if (connected) LostAnswerException(e) else UnreachableException(e)
        } finally {
            connection.disconnect()
        }
    }

    private fun keepCookie(header: String) {
        val name = header.substringBefore('=')
        val value = header.substringAfter('=').substringBefore(';').ifEmpty { null }
        when (name) {
            SESSION_COOKIE -> session.token = value
            FLOW_COOKIE -> flow = value
        }
    }

    private companion object {
        const val SESSION_COOKIE = "__Host-session"
        const val FLOW_COOKIE = "__Host-auth-flow"
        const val TIMEOUT_MS = 15_000
        const val SEND_TIMEOUT_MS = 60_000

        /** Longer than the server itself waits for the volume and Coolify (server/src/bin/unlock.ts). */
        const val UNLOCK_TIMEOUT_MS = 130_000

        /** The server's code for a file it doesn't have (GET /api/media in server/src/app.ts). */
        const val NOT_STORED_YET = "not_stored_yet"

        /** The server's code for a call it doesn't know, or has forgotten since (GET /api/calls). */
        const val NO_SUCH_CALL = "no_such_call"

        /** The server turns these requests down before it calls Twilio. */
        val REFUSED = 400..499

        /** The server's code when Twilio refused the text (POST /api/messages/send). */
        const val NOT_SENT = "not_sent"

        fun <T> readAnswer(status: Int, text: String, read: (JsonObject) -> T): T {
            fun unreadable(cause: Exception) = ApiException(status, "The server's answer couldn't be read.", cause = cause)
            try {
                return read(Json.parseToJsonElement(text).jsonObject)
            } catch (e: IllegalArgumentException) {
                throw unreadable(e)
            } catch (e: IllegalStateException) {
                throw unreadable(e)
            } catch (e: NoSuchElementException) {
                throw unreadable(e)
            }
        }

        /** The server explains itself as {"error": "...", "code": "..."}, the code only for some; a proxy in front of it answers with a page. */
        fun refusal(status: Int, text: String): ApiException {
            val answer = runCatching {
                val json = Json.parseToJsonElement(text).jsonObject
                json.getValue("error").jsonPrimitive.content to json["code"]?.jsonPrimitive?.content
            }
            val (message, code) = answer.getOrElse { "The server answered with an error ($status)." to null }
            return ApiException(status, message, code, answer.exceptionOrNull())
        }
    }
}
