package com.adm.privatephone

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.Ringtone
import android.media.RingtoneManager
import android.os.PowerManager
import android.provider.Settings
import com.adm.privatephone.core.LiveCall
import com.adm.privatephone.core.Stage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

private const val NOTIFICATION_ID = 100

/** Twilio ends every call after this long. */
private const val LONGEST_CALL_MS = 4L * 60 * 60 * 1000

/** Keeps the app running for as long as there's a call, rings, and shows the call's notification. */
class CallService : Service() {
    private val phone get() = application as PhoneApp
    private val scope = CoroutineScope(Dispatchers.Main.immediate)
    private var following: Job? = null
    private var lastStart = 0
    private var ringtone: Ringtone? = null

    /** Turns the screen off at the ear, where a cheek would press its buttons. */
    private val atTheEar by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "PrivatePhone:call")
    }

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent, flags: Int, startId: Int): Int {
        lastStart = startId
        if (intent.action == END) phone.calls.end(intent.getIntExtra(KEY, 0))
        // Android wants this after every start, even if the call is over by now.
        else startForeground(NOTIFICATION_ID, notification(phone.calls.live.value), ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
        if (following == null) {
            following = scope.launch { combine(phone.calls.live, phone.calls.onSpeaker, ::Pair).collect { (call, onSpeaker) -> follow(call, onSpeaker) } }
        } else follow(phone.calls.live.value, phone.calls.onSpeaker.value)
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        scope.cancel()
        ring(false)
        atTheEar(false)
        super.onDestroy()
    }

    private fun follow(call: LiveCall?, onSpeaker: Boolean) {
        val answered = call?.stage == Stage.CONNECTING || call?.stage == Stage.TALKING
        ring(call?.stage == Stage.RINGING)
        atTheEar(answered && !onSpeaker)
        if (call == null || call.stage == Stage.FAILED) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            // Does nothing if a newer call has started the service again.
            stopSelf(lastStart)
            return
        }
        val microphone = if (answered && phone.calls.microphoneAllowed) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
        try {
            startForeground(NOTIFICATION_ID, notification(call), ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or microphone)
        } catch (e: SecurityException) {
            phone.calls.fail(call.key, getString(R.string.microphone_refused, e.message))
        }
    }

    private fun notification(call: LiveCall?): Notification =
        if (call?.stage == Stage.RINGING) phone.notices.ringing(call, end(call)) else phone.notices.onCall(call, call?.let(::end))

    private fun end(call: LiveCall) = phone.notices.serviceIntent(Intent(this, CallService::class.java).setAction(END).putExtra(KEY, call.key))

    private fun ring(on: Boolean) {
        if (on == (ringtone != null)) return
        ringtone?.stop()
        ringtone = if (on) {
            // Null for a person who chose no ringtone; the notification still vibrates.
            RingtoneManager.getRingtone(this, Settings.System.DEFAULT_RINGTONE_URI)?.apply {
                audioAttributes = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                isLooping = true
                play()
            }
        } else null
    }

    private fun atTheEar(on: Boolean) {
        if (on && !atTheEar.isHeld) atTheEar.acquire(LONGEST_CALL_MS)
        if (!on && atTheEar.isHeld) atTheEar.release()
    }

    companion object {
        private const val END = "end"
        private const val KEY = "key"

        /** Throws an IllegalStateException if Android doesn't let this app start it now. */
        fun start(context: Context) {
            context.startForegroundService(Intent(context, CallService::class.java))
        }
    }
}
