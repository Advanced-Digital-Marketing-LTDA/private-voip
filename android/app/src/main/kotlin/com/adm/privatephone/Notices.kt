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

/** Every notification there is. The ids stay as they are: Android keeps the person's settings for a channel under its id. */
private enum class Notice(val title: Int, val channel: Int, val category: String) {
    TEXT(R.string.new_text, R.string.texts, Notification.CATEGORY_MESSAGE),
    CALL(R.string.incoming_call, R.string.calls, Notification.CATEGORY_CALL),
    STOPPED(R.string.notifications_stopped, R.string.problems, Notification.CATEGORY_ERROR),
}

/** The notifications. They say that a text or a call came in, or that no more will come, and nothing else. */
class Notices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    init {
        for (notice in Notice.entries) {
            manager.createNotificationChannel(
                NotificationChannel(notice.name, context.getString(notice.channel), NotificationManager.IMPORTANCE_HIGH),
            )
        }
    }

    /** Whether Android shows all of them: the app and each kind can be blocked on their own. */
    val allowed: Boolean
        get() = manager.areNotificationsEnabled() && manager.notificationChannels.none { it.importance == NotificationManager.IMPORTANCE_NONE }

    fun show(arrival: Arrival) = when (arrival) {
        Arrival.TEXT -> post(Notice.TEXT)
        Arrival.CALL -> post(Notice.CALL) { setTimeoutAfter(RING_MS) }
    }

    /** Says that notifications stopped, or takes that back once they're on again. */
    fun stopped(stopped: Boolean) = if (stopped) post(Notice.STOPPED) else manager.cancel(Notice.STOPPED.ordinal)

    fun clear() = manager.cancelAll()

    private fun post(notice: Notice, more: Notification.Builder.() -> Unit = {}) {
        val open = PendingIntent.getActivity(context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(context, notice.name)
            .setSmallIcon(R.drawable.ic_app_foreground)
            .setContentTitle(context.getString(notice.title))
            .setCategory(notice.category)
            // There's nothing in it to hide on a locked screen.
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(open)
            .setAutoCancel(true)
            .apply(more)
            .build()
        // One of each kind: a newer one takes the older one's place, and sounds again.
        manager.notify(notice.ordinal, notification)
    }
}
