package com.adm.privatephone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.content.Context
import android.content.Intent
import com.adm.privatephone.core.LiveCall

/** The kinds of notification, as Android's settings list them. A kind keeps the person's settings under its id. */
private enum class Kind(val label: Int, val importance: Int = NotificationManager.IMPORTANCE_HIGH) {
    TEXT(R.string.texts),
    RINGING(R.string.calls),
    ON_CALL(R.string.ongoing_calls, NotificationManager.IMPORTANCE_LOW),
    STOPPED(R.string.problems),
}

/** The kind that calls had when they only showed a notification: it had a sound of its own, which can't be taken away. */
private const val OLD_CALLS = "CALL"

/** The notifications that stay until they're tapped. */
private enum class Notice(val title: Int, val kind: Kind, val category: String) {
    TEXT(R.string.new_text, Kind.TEXT, Notification.CATEGORY_MESSAGE),
    CALL_FAILED(R.string.call_failed, Kind.STOPPED, Notification.CATEGORY_ERROR),
    STOPPED(R.string.notifications_stopped, Kind.STOPPED, Notification.CATEGORY_ERROR),
}

/** A vibration for as long as a call can ring; Android ends it with the notification. */
private val RING_PATTERN = LongArray(60) { 1000 }

/** The notifications. A call's shows its number; the others say that a text came in, or what stopped, and nothing else. */
class Notices(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)

    init {
        manager.deleteNotificationChannel(OLD_CALLS)
        for (kind in Kind.entries) {
            val channel = NotificationChannel(kind.name, context.getString(kind.label), kind.importance)
            if (kind == Kind.RINGING) {
                // CallService plays the ringtone.
                channel.setSound(null, null)
                channel.vibrationPattern = RING_PATTERN
            }
            manager.createNotificationChannel(channel)
        }
    }

    /** Whether Android shows all of them: the app and each kind can be blocked on their own. */
    val allowed: Boolean
        get() = manager.areNotificationsEnabled() && manager.notificationChannels.none { it.importance == NotificationManager.IMPORTANCE_NONE }

    /** Whether a call may cover the screen, even a locked one. */
    val fullScreen: Boolean get() = manager.canUseFullScreenIntent()

    fun text() = post(Notice.TEXT)

    /** Says why a call failed, or takes that back with null. */
    fun callFailed(problem: String?) =
        if (problem == null) manager.cancel(Notice.CALL_FAILED.ordinal) else post(Notice.CALL_FAILED, problem, CallActivity.open(context))

    /** For CallService: a call rings. */
    fun ringing(call: LiveCall, decline: PendingIntent): Notification {
        val open = screen(CallActivity.open(context))
        return builder(Kind.RINGING, Notification.CATEGORY_CALL, open)
            .setStyle(Notification.CallStyle.forIncomingCall(person(call), decline, screen(CallActivity.answer(context, call))))
            .setFullScreenIntent(open, true)
            .setOnlyAlertOnce(true)
            .build()
    }

    /** For CallService: a call is on, or null for one that ended before Android started the service. */
    fun onCall(call: LiveCall?, hangUp: PendingIntent?): Notification {
        val builder = builder(Kind.ON_CALL, Notification.CATEGORY_CALL, screen(CallActivity.open(context)))
        if (call == null || hangUp == null) return builder.setContentTitle(context.getString(R.string.call_over)).build()
        return builder.setStyle(Notification.CallStyle.forOngoingCall(person(call), hangUp)).build()
    }

    fun serviceIntent(intent: Intent): PendingIntent =
        PendingIntent.getService(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun screen(intent: Intent): PendingIntent =
        PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    private fun person(call: LiveCall): Person =
        Person.Builder().setName(call.number ?: context.getString(R.string.incoming_call)).setImportant(true).build()

    /** Says that notifications stopped, or takes that back once they're on again. */
    fun stopped(stopped: Boolean) = if (stopped) post(Notice.STOPPED) else manager.cancel(Notice.STOPPED.ordinal)

    fun clear() = manager.cancelAll()

    private fun post(notice: Notice, text: String? = null, open: Intent = Intent(context, MainActivity::class.java)) {
        val notification = builder(notice.kind, notice.category, screen(open))
            .setContentTitle(context.getString(notice.title))
            .setContentText(text)
            .setStyle(text?.let { Notification.BigTextStyle().bigText(it) })
            .setAutoCancel(true)
            .build()
        // One of each: a newer one takes the older one's place, and sounds again.
        manager.notify(notice.ordinal, notification)
    }

    private fun builder(kind: Kind, category: String, open: PendingIntent) = Notification.Builder(context, kind.name)
        .setSmallIcon(R.drawable.ic_app_foreground)
        .setCategory(category)
        // Shown on a locked screen as well: a caller's number is there to be seen before answering.
        .setVisibility(Notification.VISIBILITY_PUBLIC)
        .setContentIntent(open)
}
