package com.adm.privatephone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import com.adm.privatephone.core.Arrival

/** How long the server lets a call ring (server/src/voice.ts). */
private const val RING_MS = 30_000L

/** The notifications. They say that a text or a call came in, and nothing else. */
class Notices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    init {
        for (arrival in Arrival.entries) {
            manager.createNotificationChannel(
                NotificationChannel(arrival.name, context.getString(name(arrival)), NotificationManager.IMPORTANCE_HIGH),
            )
        }
    }

    /** Whether Android shows all of them: the app and each kind can be blocked on their own. */
    val allowed: Boolean
        get() = manager.areNotificationsEnabled() && manager.notificationChannels.none { it.importance == NotificationManager.IMPORTANCE_NONE }

    fun show(arrival: Arrival) {
        val open = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val notice = Notification.Builder(context, arrival.name)
            .setSmallIcon(R.drawable.ic_app_foreground)
            .setContentTitle(context.getString(title(arrival)))
            .setCategory(if (arrival == Arrival.CALL) Notification.CATEGORY_CALL else Notification.CATEGORY_MESSAGE)
            // There's nothing in it to hide on a locked screen.
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(open)
            .setAutoCancel(true)
            .apply { if (arrival == Arrival.CALL) setTimeoutAfter(RING_MS) }
            .build()
        // One of each kind: a newer one takes the older one's place, and sounds again.
        manager.notify(arrival.ordinal, notice)
    }

    fun clear() = manager.cancelAll()

    private fun title(arrival: Arrival) = when (arrival) {
        Arrival.TEXT -> R.string.new_text
        Arrival.CALL -> R.string.incoming_call
    }

    private fun name(arrival: Arrival) = when (arrival) {
        Arrival.TEXT -> R.string.texts
        Arrival.CALL -> R.string.calls
    }
}
