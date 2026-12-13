package com.adm.privacyvoip.spike

import android.Manifest
import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.Ringtone
import android.media.RingtoneManager
import android.net.Uri
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.telecom.DisconnectCause
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallsManager
import com.twilio.voice.Call
import com.twilio.voice.CallException
import com.twilio.voice.ConnectOptions
import com.twilio.voice.Voice
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.concurrent.thread

/**
 * One call at a time: rings from a push, answers through a visible activity,
 * joins the Twilio conference with the Voice SDK, and reports each step's timing.
 */
class CallService : Service() {

    enum class State { IDLE, RINGING, ANSWERING, CONNECTED, ENDED }

    private sealed interface TelecomCommand {
        data object Answer : TelecomCommand
        data class Disconnect(val cause: Int) : TelecomCommand
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val handler = Handler(Looper.getMainLooper())
    private var telecomCommands = Channel<TelecomCommand>(Channel.UNLIMITED)
    private var events = Channel<Event>(Channel.UNLIMITED)
    private var lastStartId = 0

    /** [at] is SystemClock.elapsedRealtime() when it happened. */
    private data class Event(val name: String, val detail: String?, val at: Long)

    @Volatile
    var state = State.IDLE
        private set
    var callerNumber: String = ""
        private set

    private var callId = ""
    private var pushAt = 0L
    private var ringtone: Ringtone? = null
    private var voiceCall: Call? = null
    private var answerJob: Job? = null
    private var telecomAnswered = false
    private val timeout = Runnable { onTimeout() }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        current = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        when (intent?.action) {
            ACTION_RING -> ring(
                intent.getStringExtra(EXTRA_ID) ?: return START_NOT_STICKY,
                intent.getStringExtra(EXTRA_FROM) ?: "",
                intent.getLongExtra(EXTRA_TTL_MS, 0),
                intent.getLongExtra(EXTRA_PUSH_AT, SystemClock.elapsedRealtime()),
            )
            ACTION_ANSWER -> answer()
            ACTION_DECLINE -> decline()
            ACTION_HANG_UP -> hangUp()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopRingtone()
        handler.removeCallbacks(timeout)
        scope.cancel()
        if (current === this) current = null
        super.onDestroy()
    }

    private fun ring(id: String, from: String, ttlMs: Long, receivedAt: Long) {
        // ENDED is fine: a ring can reach this instance just after the previous call finished.
        if (state != State.IDLE && state != State.ENDED) {
            Log.w(TAG, "Ignored a ring while another call is active")
            return
        }
        telecomCommands = Channel(Channel.UNLIMITED)
        events = Channel(Channel.UNLIMITED)
        voiceCall = null
        answerJob = null
        telecomAnswered = false
        callId = id
        callerNumber = from
        pushAt = receivedAt
        state = State.RINGING
        startEventSender()
        report("push_received", null)

        ServiceCompat.startForeground(this, NOTIFICATION_ID, incomingNotification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
        report("fgs_started", null)

        startRingtone()
        report("ringing", null)

        addTelecomCall(from)
        handler.postDelayed(timeout, ttlMs)
        checkStillRinging()
    }

    /** The cancel push can be late or lost; asking the server once catches a call that already ended. */
    private fun checkStillRinging() {
        val api = Prefs(this).api()
        val id = callId
        scope.launch {
            val serverState = try {
                withContext(Dispatchers.IO) { api.callState(id) }
            } catch (e: Exception) {
                if (id == callId) report("error", "state check: ${e.message}")
                return@launch
            }
            if (id == callId && serverState != "ringing" && state == State.RINGING) {
                report("cancelled", "server state $serverState")
                finish(DisconnectCause.REMOTE)
            }
        }
    }

    private fun addTelecomCall(from: String) {
        val attributes = CallAttributesCompat(
            displayName = from,
            address = Uri.fromParts("tel", from, null),
            direction = CallAttributesCompat.DIRECTION_INCOMING,
            callType = CallAttributesCompat.CALL_TYPE_AUDIO_CALL,
            callCapabilities = 0,
        )
        // Registration can finish after this call ended and a new ring reused the service: stay bound to this call.
        val id = callId
        val commands = telecomCommands
        scope.launch {
            try {
                CallsManager(this@CallService).addCall(
                    attributes,
                    onAnswer = { _ ->
                        withContext(Dispatchers.Main) {
                            if (id == callId) {
                                telecomAnswered = true
                                answer()
                            }
                        }
                    },
                    onDisconnect = { _ -> withContext(Dispatchers.Main) { if (id == callId) onTelecomDisconnect() } },
                    onSetActive = {},
                    onSetInactive = {},
                ) {
                    if (id == callId) report("telecom_added", null)
                    launch {
                        for (command in commands) {
                            when (command) {
                                TelecomCommand.Answer -> answer(CallAttributesCompat.CALL_TYPE_AUDIO_CALL)
                                is TelecomCommand.Disconnect -> {
                                    disconnect(DisconnectCause(command.cause))
                                    break
                                }
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                if (id == callId) report("error", "telecom: ${e.message}")
            }
        }
    }

    private fun answer() {
        if (state != State.RINGING) return
        state = State.ANSWERING
        handler.removeCallbacks(timeout)
        stopRingtone()
        report("answer_tapped", null)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            report("error", "microphone permission missing")
            tellServerDeclined()
            finish(DisconnectCause.ERROR)
            return
        }
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            ongoingNotification("Connecting"),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
        )
        if (!telecomAnswered) telecomCommands.trySend(TelecomCommand.Answer)
        val api = Prefs(this).api()
        answerJob = scope.launch {
            val token = try {
                withContext(Dispatchers.IO) { api.token() }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                report("error", "token: ${e.message}")
                tellServerDeclined()
                finish(DisconnectCause.ERROR)
                return@launch
            }
            if (state != State.ANSWERING) return@launch
            report("token_received", null)
            val options = ConnectOptions.Builder(token).params(mapOf("callId" to callId)).build()
            voiceCall = Voice.connect(this@CallService, options, voiceListener(callId))
        }
    }

    /** Bound to [id]: an SDK callback that arrives after a newer ring reused the service leaves the newer call alone. */
    private fun voiceListener(id: String) = object : Call.Listener {
        override fun onConnectFailure(call: Call, callException: CallException) {
            if (id != callId) return
            report("error", "connect failed ${callException.errorCode}: ${callException.message}")
            // The server refuses this once the app leg was let into the conference; before that it ends the caller's wait.
            tellServerDeclined()
            finish(DisconnectCause.ERROR)
        }

        override fun onRinging(call: Call) {}

        override fun onConnected(call: Call) {
            if (id != callId || state != State.ANSWERING) {
                call.disconnect()
                return
            }
            state = State.CONNECTED
            report("connected", null)
            ServiceCompat.startForeground(
                this@CallService,
                NOTIFICATION_ID,
                ongoingNotification("In call"),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
            )
        }

        override fun onReconnecting(call: Call, callException: CallException) {}

        override fun onReconnected(call: Call) {}

        override fun onDisconnected(call: Call, callException: CallException?) {
            if (id != callId) return
            if (callException != null) report("error", "disconnected ${callException.errorCode}: ${callException.message}")
            finish(if (callException == null) DisconnectCause.REMOTE else DisconnectCause.ERROR)
        }
    }

    private fun decline() {
        if (state != State.RINGING) return
        report("declined", null)
        tellServerDeclined()
        finish(DisconnectCause.REJECTED)
    }

    /** Ends the caller's leg now instead of leaving them on ringback until the server's timeout. */
    private fun tellServerDeclined() {
        val api = Prefs(this).api()
        val id = callId
        thread(name = "decline") {
            try {
                api.decline(id)
            } catch (e: Exception) {
                Log.w(TAG, "Decline failed: ${e.message}")
            }
        }
    }

    private fun hangUp() {
        // Not connected yet: the server still counts the call as ringing, and refuses this once the leg has joined.
        if (state == State.ANSWERING) tellServerDeclined()
        val call = voiceCall
        if (call != null) {
            call.disconnect()
            return
        }
        finish(DisconnectCause.LOCAL)
    }

    private fun remoteCancel(id: String) {
        if (id != callId || state != State.RINGING) return
        report("cancelled", "cancel push")
        finish(DisconnectCause.MISSED)
    }

    private fun onTimeout() {
        if (state != State.RINGING) return
        report("timeout", null)
        finish(DisconnectCause.MISSED)
    }

    private fun onTelecomDisconnect() {
        // Until the app leg connects the server still counts the call as ringing; it refuses this once the leg has joined.
        if (state == State.RINGING || state == State.ANSWERING) {
            report("declined", "telecom")
            tellServerDeclined()
        }
        voiceCall?.disconnect()
        if (state != State.ENDED) finish(null)
    }

    /** Ends the call once; [cause] is null when the system already disconnected the telecom call. */
    private fun finish(cause: Int?) {
        if (state == State.ENDED) return
        state = State.ENDED
        handler.removeCallbacks(timeout)
        answerJob?.cancel()
        stopRingtone()
        if (cause != null) telecomCommands.trySend(TelecomCommand.Disconnect(cause))
        telecomCommands.close()
        events.close()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        // Stops only if no newer ring has started this instance since.
        stopSelf(lastStartId)
    }

    private fun report(event: String, detail: String?) {
        val now = SystemClock.elapsedRealtime()
        val local = "local +${now - pushAt} ms after push"
        events.trySend(Event(event, if (detail == null) local else "$local; $detail", now))
    }

    /**
     * Sends events in order, outside the service's lifetime, so a finished call's telemetry
     * never holds the service and the next call can ring. Each event carries how long it waited.
     */
    private fun startEventSender() {
        val prefs = Prefs(this)
        val api = prefs.api()
        val id = callId
        val queue = events
        telemetryScope.launch {
            for ((event, detail, at) in queue) {
                try {
                    val ms = api.event(id, event, detail, SystemClock.elapsedRealtime() - at)
                    if (event == "ringing") prefs.lastRing = "Rang $ms ms after the call reached the server"
                } catch (e: Exception) {
                    Log.w(TAG, "Event $event not delivered: ${e.message}")
                }
            }
        }
    }

    private fun startRingtone() {
        val tone = RingtoneManager.getRingtone(this, Settings.System.DEFAULT_RINGTONE_URI) ?: return
        tone.audioAttributes = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        tone.isLooping = true
        tone.play()
        ringtone = tone
    }

    private fun stopRingtone() {
        ringtone?.stop()
        ringtone = null
    }

    private fun incomingNotification(): Notification {
        val caller = Person.Builder().setName(callerNumber).setImportant(true).build()
        val fullScreen = activityIntent(REQUEST_FULL_SCREEN, null)
        val answerIntent = activityIntent(REQUEST_ANSWER, IncomingCallActivity.ACTION_ANSWER)
        val declineIntent = serviceIntent(REQUEST_DECLINE, ACTION_DECLINE)
        return NotificationCompat.Builder(this, SpikeApp.CHANNEL_INCOMING)
            .setSmallIcon(android.R.drawable.sym_call_incoming)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, declineIntent, answerIntent))
            .setFullScreenIntent(fullScreen, true)
            .setContentIntent(fullScreen)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .build()
    }

    private fun ongoingNotification(text: String): Notification {
        val caller = Person.Builder().setName(callerNumber).build()
        return NotificationCompat.Builder(this, SpikeApp.CHANNEL_ONGOING)
            .setSmallIcon(android.R.drawable.sym_call_outgoing)
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(caller, serviceIntent(REQUEST_HANG_UP, ACTION_HANG_UP)))
            .setContentText(text)
            .setContentIntent(activityIntent(REQUEST_FULL_SCREEN, null))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .build()
    }

    private fun activityIntent(requestCode: Int, action: String?): PendingIntent {
        val intent = Intent(this, IncomingCallActivity::class.java)
            .setAction(action)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
        return PendingIntent.getActivity(this, requestCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun serviceIntent(requestCode: Int, action: String): PendingIntent {
        val intent = Intent(this, CallService::class.java).setAction(action)
        return PendingIntent.getService(this, requestCode, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    companion object {
        private const val TAG = "CallService"
        private const val NOTIFICATION_ID = 1
        private const val REQUEST_FULL_SCREEN = 1
        private const val REQUEST_ANSWER = 2
        private const val REQUEST_DECLINE = 3
        private const val REQUEST_HANG_UP = 4

        const val ACTION_RING = "com.adm.privacyvoip.spike.RING"
        const val ACTION_ANSWER = "com.adm.privacyvoip.spike.ANSWER"
        const val ACTION_DECLINE = "com.adm.privacyvoip.spike.DECLINE"
        const val ACTION_HANG_UP = "com.adm.privacyvoip.spike.HANG_UP"
        private const val EXTRA_ID = "id"
        private const val EXTRA_FROM = "from"
        private const val EXTRA_TTL_MS = "ttlMs"
        private const val EXTRA_PUSH_AT = "pushAt"

        private val telemetryScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

        @Volatile
        var current: CallService? = null
            private set

        /** Called from the push service while the distributor holds the app in the foreground. */
        fun startRinging(context: Context, id: String, from: String, ttlMs: Long, pushAt: Long) {
            val intent = Intent(context, CallService::class.java)
                .setAction(ACTION_RING)
                .putExtra(EXTRA_ID, id)
                .putExtra(EXTRA_FROM, from)
                .putExtra(EXTRA_TTL_MS, ttlMs)
                .putExtra(EXTRA_PUSH_AT, pushAt)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (e: IllegalStateException) {
                // ForegroundServiceStartNotAllowedException: the spike must learn about this, so tell the server.
                val api = Prefs(context).api()
                thread(name = "fgs-refused") {
                    try {
                        api.event(id, "error", "foreground service refused: ${e.message}", 0)
                    } catch (reportError: Exception) {
                        Log.w(TAG, "Could not report the refused service: ${reportError.message}")
                    }
                }
            }
        }

        fun cancel(id: String) {
            val service = current ?: return
            Handler(Looper.getMainLooper()).post { service.remoteCancel(id) }
        }
    }
}
