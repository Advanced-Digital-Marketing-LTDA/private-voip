package com.adm.privacyvoip.spike

import android.content.Context

/** App-private settings. allowBackup is off, so none of this leaves the phone. */
class Prefs(context: Context) {
    private val prefs = context.getSharedPreferences("spike", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString("serverUrl", "") ?: ""
        set(value) = prefs.edit().putString("serverUrl", value).apply()

    var deviceSecret: String
        get() = prefs.getString("deviceSecret", "") ?: ""
        set(value) = prefs.edit().putString("deviceSecret", value).apply()

    var ringTimeoutSeconds: Int
        get() = prefs.getInt("ringTimeoutSeconds", DEFAULT_RING_TIMEOUT_SECONDS)
        set(value) = prefs.edit().putInt("ringTimeoutSeconds", value).apply()

    var endpoint: String?
        get() = prefs.getString("endpoint", null)
        set(value) = prefs.edit().putString("endpoint", value).apply()

    var p256dh: String?
        get() = prefs.getString("p256dh", null)
        set(value) = prefs.edit().putString("p256dh", value).apply()

    var auth: String?
        get() = prefs.getString("auth", null)
        set(value) = prefs.edit().putString("auth", value).apply()

    var registration: String
        get() = prefs.getString("registration", "Not registered") ?: "Not registered"
        set(value) = prefs.edit().putString("registration", value).apply()

    var lastRing: String
        get() = prefs.getString("lastRing", "No call yet") ?: "No call yet"
        set(value) = prefs.edit().putString("lastRing", value).apply()

    fun api(): Api = Api(serverUrl, deviceSecret)

    companion object {
        const val MIN_RING_TIMEOUT_SECONDS = 5
        const val MAX_RING_TIMEOUT_SECONDS = 60
        const val DEFAULT_RING_TIMEOUT_SECONDS = 15
    }
}
