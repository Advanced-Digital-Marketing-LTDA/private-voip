package com.adm.testpush

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DISABLED
import android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_ENABLED
import android.content.pm.PackageManager.DONT_KILL_APP
import android.os.IBinder
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread
import kotlin.random.Random
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

private const val NTFY = "http://localhost:3102"

/** One app's address, and the open connection to ntfy that listens on it. */
private class Registration(val app: String, val connection: HttpURLConnection)

private val registrations = ConcurrentHashMap<String, Registration>()

@Volatile
private var password: String? = null

@Volatile
private var offline = false

/**
 * Stands in for the ntfy app in the emulator tests: a UnifiedPush distributor that listens on the
 * real ntfy server as its `phone` user. The service only keeps this process running; it's started
 * with that user's password. A test starts it again with "drop" to end every registration, as the
 * ntfy app does when a subscription is removed there; with "offline" to say whether it refuses new
 * ones for lack of a network; and with "installed" to say whether apps find it.
 */
class DistributorService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent, flags: Int, startId: Int): Int {
        getSystemService(NotificationManager::class.java)
            .createNotificationChannel(NotificationChannel("on", "Test push", NotificationManager.IMPORTANCE_LOW))
        startForeground(1, Notification.Builder(this, "on").setSmallIcon(android.R.drawable.ic_popup_sync).build())
        intent.getStringExtra("password")?.let { password = it }
        if (intent.hasExtra("offline")) offline = intent.getBooleanExtra("offline", false)
        if (intent.hasExtra("installed")) {
            val state = if (intent.getBooleanExtra("installed", true)) COMPONENT_ENABLED_STATE_ENABLED else COMPONENT_ENABLED_STATE_DISABLED
            packageManager.setComponentEnabledSetting(ComponentName(this, Registrations::class.java), state, DONT_KILL_APP)
        }
        if (intent.hasExtra("drop")) {
            for ((token, registration) in registrations) {
                end(token)
                answer(this, registration.app, "UNREGISTERED", token)
            }
        }
        return START_NOT_STICKY
    }
}

class Registrations : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val token = checkNotNull(intent.getStringExtra("token"))
        when (intent.action) {
            "org.unifiedpush.android.distributor.REGISTER" -> {
                val app = checkNotNull(sentFromPackage) { "the app must share its identity" }
                val known = registrations[token]
                if (offline) {
                    answer(context, app, "REGISTRATION_FAILED", token) { putExtra("reason", "NETWORK") }
                } else if (known == null) register(context.applicationContext, app, token) else answerAddress(context, known, token)
            }
            "org.unifiedpush.android.distributor.UNREGISTER" -> end(token)
        }
    }
}

private fun register(context: Context, app: String, token: String) {
    val alphabet = ('A'..'Z') + ('a'..'z') + ('0'..'9')
    val topic = "up" + String(CharArray(12) { alphabet[Random.nextInt(alphabet.size)] })
    val connection = URI("$NTFY/$topic/json").toURL().openConnection() as HttpURLConnection
    val credentials = "phone:${checkNotNull(password) { "start DistributorService with the password first" }}"
    connection.setRequestProperty("Authorization", "Basic " + Base64.getEncoder().encodeToString(credentials.encodeToByteArray()))
    val registration = Registration(app, connection)
    registrations[token] = registration
    thread {
        try {
            connection.inputStream.bufferedReader().forEachLine { line ->
                val event = Json.parseToJsonElement(line).jsonObject
                fun field(name: String) = event[name]?.jsonPrimitive?.content
                when (field("event")) {
                    // Listening from here on, so nothing pushed to the address is missed.
                    "open" -> answerAddress(context, registration, token)
                    "message" -> {
                        val message = checkNotNull(field("message"))
                        val bytes = if (field("encoding") == "base64") Base64.getDecoder().decode(message) else message.encodeToByteArray()
                        answer(context, app, "MESSAGE", token) { putExtra("bytesMessage", bytes).putExtra("id", field("id")) }
                    }
                }
            }
            check(registrations[token] !== registration) { "ntfy closed the connection" }
        } catch (e: IOException) {
            // Ending a registration closes its connection.
            if (registrations[token] === registration) throw e
        }
    }
}

private fun end(token: String) {
    val registration = registrations.remove(token) ?: return
    // Closing the connection can wait on the network, which the main thread may not.
    thread { registration.connection.disconnect() }
}

private fun answerAddress(context: Context, registration: Registration, token: String) =
    answer(context, registration.app, "NEW_ENDPOINT", token) {
        putExtra("endpoint", registration.connection.url.toString().removeSuffix("/json") + "?up=1")
    }

private fun answer(context: Context, app: String, action: String, token: String, extras: Intent.() -> Unit = {}) =
    context.sendBroadcast(Intent("org.unifiedpush.android.connector.$action").setPackage(app).putExtra("token", token).apply(extras))
