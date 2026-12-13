package com.adm.privacyvoip.spike

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** Blocking calls to the spike server. Call from a background thread. */
class Api(private val baseUrl: String, private val secret: String) {

    fun putDevice(endpoint: String, p256dh: String, auth: String, ringTimeoutSeconds: Int) {
        request(
            "PUT",
            "/app/device",
            JSONObject()
                .put("endpoint", endpoint)
                .put("p256dh", p256dh)
                .put("auth", auth)
                .put("ringTimeoutSeconds", ringTimeoutSeconds),
        )
    }

    fun token(): String = request("GET", "/app/token", null).getString("token")

    fun callState(id: String): String = request("GET", "/app/calls/$id", null).getString("state")

    /** Returns the server's milliseconds since the call reached it. */
    fun event(id: String, event: String, detail: String?, ageMs: Long): Long {
        val body = JSONObject().put("event", event).put("ageMs", ageMs)
        if (detail != null) body.put("detail", detail)
        return request("POST", "/app/calls/$id/events", body).getLong("ms")
    }

    fun decline(id: String) {
        request("POST", "/app/calls/$id/decline", null)
    }

    private fun request(method: String, path: String, body: JSONObject?): JSONObject {
        val url = URL(baseUrl.trimEnd('/') + path)
        if (url.protocol != "https") throw IOException("Server URL must start with https://")
        val connection = url.openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.setRequestProperty("Authorization", "Bearer $secret")
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) throw IOException("HTTP $code $text")
            return if (text.isEmpty()) JSONObject() else JSONObject(text)
        } finally {
            connection.disconnect()
        }
    }

    private companion object {
        const val TIMEOUT_MS = 5_000
    }
}
