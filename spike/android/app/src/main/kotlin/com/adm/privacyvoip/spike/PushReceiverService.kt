package com.adm.privacyvoip.spike

import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import java.util.concurrent.Executors

/** Receives UnifiedPush events from the ntfy app. */
class PushReceiverService : PushService() {

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val prefs = Prefs(this)
        val keys = endpoint.pubKeySet
        if (keys == null) {
            prefs.registration = "The distributor gave no encryption keys, so nothing was registered"
            return
        }
        prefs.endpoint = endpoint.url
        prefs.p256dh = keys.pubKey
        prefs.auth = keys.auth
        registerWithServer(prefs)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        val receivedAt = SystemClock.elapsedRealtime()
        if (!message.decrypted) {
            Log.w(TAG, "Dropped a push that was not encrypted for this app")
            return
        }
        val json = JSONObject(String(message.content, Charsets.UTF_8))
        val id = json.getString("id")
        when (json.getString("t")) {
            "ring" -> CallService.startRinging(this, id, json.getString("from"), json.getLong("ttlMs"), receivedAt)
            "cancel" -> CallService.cancel(id)
            else -> Log.w(TAG, "Unknown push type")
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        Prefs(this).registration = "UnifiedPush registration failed: $reason"
    }

    override fun onUnregistered(instance: String) {
        val prefs = Prefs(this)
        prefs.endpoint = null
        prefs.p256dh = null
        prefs.auth = null
        prefs.registration = "Unregistered by the distributor"
    }

    companion object {
        private const val TAG = "PushReceiver"
        private val registrations = Executors.newSingleThreadExecutor()

        fun registerWithServer(prefs: Prefs) {
            val endpoint = prefs.endpoint ?: return
            val p256dh = prefs.p256dh ?: return
            val auth = prefs.auth ?: return
            val timeout = prefs.ringTimeoutSeconds
            // One request at a time, in order, so an older registration can't land after a newer one.
            registrations.execute {
                prefs.registration = try {
                    prefs.api().putDevice(endpoint, p256dh, auth, timeout)
                    "Registered with the server, ring timeout $timeout s"
                } catch (e: Exception) {
                    "Server refused the registration: ${e.message}"
                }
            }
        }
    }
}
