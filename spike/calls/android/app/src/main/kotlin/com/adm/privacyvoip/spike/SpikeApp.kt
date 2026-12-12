package com.adm.privacyvoip.spike

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import androidx.core.telecom.CallsManager

class SpikeApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        val incoming = NotificationChannel(CHANNEL_INCOMING, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
            // The service plays the ringtone itself, so the channel stays silent.
            setSound(null, null)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 1000, 1000)
            lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
        }
        val ongoing = NotificationChannel(CHANNEL_ONGOING, "Ongoing call", NotificationManager.IMPORTANCE_DEFAULT).apply {
            setSound(null, null)
        }
        manager.createNotificationChannels(listOf(incoming, ongoing))
        CallsManager(this).registerAppWithTelecom(CallsManager.CAPABILITY_BASELINE)
    }

    companion object {
        const val CHANNEL_INCOMING = "incoming_calls"
        const val CHANNEL_ONGOING = "ongoing_call"
    }
}
