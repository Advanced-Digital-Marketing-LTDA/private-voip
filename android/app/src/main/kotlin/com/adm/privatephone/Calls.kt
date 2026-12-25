package com.adm.privatephone

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.telecom.DisconnectCause
import android.util.Log
import androidx.core.telecom.CallAttributesCompat
import androidx.core.telecom.CallControlResult
import androidx.core.telecom.CallControlScope
import androidx.core.telecom.CallEndpointCompat
import androidx.core.telecom.CallsManager
import com.adm.privatephone.core.Line
import com.adm.privatephone.core.LiveCall
import com.adm.privatephone.core.Stage
import com.adm.privatephone.core.problemText
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The longest a call may ring (server/src/calls.ts), for when the server can't say how long this one has left. */
private const val LONGEST_RING_MS = 60_000L

/**
 * The call on this phone. It keeps Twilio, Android's Telecom and the server in step with what the
 * person does; CallService and CallActivity show it. For the main thread, where pushes are taken to as well.
 */
class Calls(private val phone: PhoneApp) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val state = MutableStateFlow<LiveCall?>(null)
    val live: StateFlow<LiveCall?> = state.asStateFlow()
    private val line = Line {
        state.value = it
        // The call's own screen may not be open, or have closed already.
        phone.notices.callFailed(it?.problem.takeIf { _ -> it?.stage == Stage.FAILED })
    }

    var voice: VoiceService = TwilioVoice(phone)
    private var leg: VoiceLeg? = null

    private val isMuted = MutableStateFlow(false)
    val muted: StateFlow<Boolean> = isMuted.asStateFlow()

    /** What was asked for with the speaker button on this call, last wish only; and whether the speaker is on. */
    private var speakerWishes = Channel<Boolean>(Channel.CONFLATED)
    private val isOnSpeaker = MutableStateFlow(false)
    val onSpeaker: StateFlow<Boolean> = isOnSpeaker.asStateFlow()

    val microphoneAllowed: Boolean
        get() = phone.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    /** A push says that a call rings. While another call is on, only the other devices ring. */
    fun ring(id: String) = onMain {
        val key = line.ring(id) ?: return@onMain
        begin(key, CallAttributesCompat.DIRECTION_INCOMING)
        scope.launch {
            val left = try {
                val call = withContext(Dispatchers.IO) { phone.api.ringing(id) }
                if (call != null) line.caller(key, call.from)
                call?.msLeft ?: 0
            } catch (e: Exception) {
                line.warnRinging(key, explain(e))
                LONGEST_RING_MS
            }
            delay(left)
            line.over(id)
        }
    }

    /** A push says that a call rings no more. */
    fun over(id: String) = onMain { line.over(id) }

    private fun onMain(step: () -> Unit) {
        scope.launch { step() }
    }

    /** Calls a number, in E.164 form; false if a call is on already. */
    fun place(number: String): Boolean {
        val key = line.place(number) ?: return false
        begin(key, CallAttributesCompat.DIRECTION_OUTGOING)
        connect(key, mapOf("To" to number))
        return true
    }

    fun answer(key: Int) {
        if (!line.answer(key)) return
        val id = checkNotNull(live.value?.id) { "only an incoming call can be answered" }
        connect(key, mapOf("call" to id))
    }

    /** Declines, hangs up, or closes a failed call: whichever the call is at. */
    fun end(key: Int) = finish(line.end(key))

    fun mute(on: Boolean) {
        leg?.mute(on)
        isMuted.value = on
    }

    fun speaker(on: Boolean) {
        speakerWishes.trySend(on)
    }

    /** A call that can't go on. One that only couldn't ring here goes on ringing on the other devices. */
    fun fail(key: Int, problem: String) = finish(line.fail(key, problem)?.takeIf { it.stage != Stage.RINGING })

    private fun begin(key: Int, direction: Int) {
        isMuted.value = false
        val wishes = Channel<Boolean>(Channel.CONFLATED).also { speakerWishes = it }
        isOnSpeaker.value = false
        try {
            CallService.start(phone)
        } catch (e: IllegalStateException) {
            // Android refuses a call service to an app it holds back in the background.
            val why = explain(e)
            fail(key, if (direction == CallAttributesCompat.DIRECTION_INCOMING) phone.getString(R.string.call_not_rung) else why)
            return
        }
        scope.launch {
            try {
                tellTelecom(key, direction, wishes)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                fail(key, explain(e))
            }
        }
    }

    private fun connect(key: Int, params: Map<String, String>) {
        if (!microphoneAllowed) return fail(key, phone.getString(R.string.no_microphone))
        scope.launch {
            try {
                val token = withContext(Dispatchers.IO) { phone.api.callToken() }
                if (on(key)?.stage != Stage.CONNECTING) return@launch
                leg = voice.connect(token, params, News(key)).also { it.mute(isMuted.value) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                fail(key, explain(e))
            }
        }
    }

    /** What Twilio says about this phone's leg of a call. */
    private inner class News(private val key: Int) : VoiceNews {
        override fun connected() {
            line.connected(key)
        }

        override fun trouble(problem: String?) {
            line.warn(key, problem)
        }

        override fun ended(problem: String?) {
            val call = on(key) ?: return
            // Nothing left to hang up.
            leg = null
            val turnedAway = call.id != null && call.stage == Stage.CONNECTING
            val why = problem ?: if (turnedAway) phone.getString(R.string.too_late) else null
            if (why == null) end(key) else fail(key, why)
        }
    }

    /** That call, unless it's over. */
    private fun on(key: Int): LiveCall? = live.value?.takeIf { it.key == key && it.stage != Stage.FAILED }

    /** Hangs up what a call that just ended leaves behind: this phone's leg, and a caller still waiting for an answer. */
    private fun finish(ended: LiveCall?) {
        if (ended == null) return
        leg?.hangUp()
        leg = null
        val id = ended.id?.takeIf { ended.callerWaits } ?: return
        scope.launch {
            try {
                withContext(Dispatchers.IO) { phone.api.decline(id) }
            } catch (e: Exception) {
                line.report(ended, phone.getString(R.string.caller_not_told, explain(e)))
            }
        }
    }

    private fun explain(e: Exception): String {
        Log.e("PrivatePhone", "A call step failed", e)
        return problemText(e, BuildConfig.APP_ORIGIN)
    }

    /** Lets Android know about the call, so that headsets, cars and other calls work with it. Returns once the call is over. */
    private suspend fun tellTelecom(key: Int, direction: Int, speakerWishes: ReceiveChannel<Boolean>) {
        val telecom = CallsManager(phone)
        telecom.registerAppWithTelecom(CallsManager.CAPABILITY_BASELINE)
        val attributes = CallAttributesCompat(
            displayName = live.value?.number ?: phone.getString(R.string.incoming_call),
            address = Uri.fromParts("tel", live.value?.number.orEmpty(), null),
            direction = direction,
            callType = CallAttributesCompat.CALL_TYPE_AUDIO_CALL,
            callCapabilities = 0,
        )
        var answeredByTelecom = false
        var endedByTelecom = false
        telecom.addCall(
            attributes,
            // A headset's or a car's own button.
            onAnswer = {
                answeredByTelecom = true
                withContext(Dispatchers.Main) { answer(key) }
            },
            onDisconnect = {
                endedByTelecom = true
                withContext(Dispatchers.Main) { end(key) }
            },
            onSetActive = {},
            // This app has no hold, so a call that Android puts aside for another one is over.
            onSetInactive = { withContext(Dispatchers.Main) { fail(key, phone.getString(R.string.put_aside)) } },
        ) {
            val sound = launch { followSpeaker(key, speakerWishes) }
            launch {
                tellAnswered(key, direction) { answeredByTelecom }
                live.first { on(key) == null }
                sound.cancel()
                if (!endedByTelecom) tellEnded()
            }
        }
    }

    /** Waits until the call is answered or over, and tells Android if it doesn't know. */
    private suspend fun CallControlScope.tellAnswered(key: Int, direction: Int, known: () -> Boolean) {
        val incoming = direction == CallAttributesCompat.DIRECTION_INCOMING
        val before = if (incoming) Stage.RINGING else Stage.CONNECTING
        live.first { on(key)?.stage != before }
        if (on(key) == null || known()) return
        val result = if (incoming) answer(CallAttributesCompat.CALL_TYPE_AUDIO_CALL) else setActive()
        if (result is CallControlResult.Error) fail(key, phone.getString(R.string.telecom_refused, result.errorCode))
    }

    private suspend fun CallControlScope.tellEnded() {
        val result = disconnect(DisconnectCause(DisconnectCause.LOCAL))
        if (result is CallControlResult.Error) Log.e("PrivatePhone", "Android didn't take the end of a call: error ${result.errorCode}")
    }

    private suspend fun CallControlScope.followSpeaker(key: Int, wishes: ReceiveChannel<Boolean>) = coroutineScope {
        // Telecom hands out each list once, so the newest is kept here.
        val endpoints = MutableStateFlow<List<CallEndpointCompat>?>(null)
        launch { availableEndpoints.collect { endpoints.value = it } }
        launch { currentCallEndpoint.collect { isOnSpeaker.value = it.type == CallEndpointCompat.TYPE_SPEAKER } }
        for (on in wishes) {
            val (speaker, others) = endpoints.filterNotNull().first().partition { it.type == CallEndpointCompat.TYPE_SPEAKER }
            // Off the speaker, a headset comes before the phone's own earpiece.
            val order = listOf(CallEndpointCompat.TYPE_WIRED_HEADSET, CallEndpointCompat.TYPE_BLUETOOTH, CallEndpointCompat.TYPE_EARPIECE)
            val wanted = if (on) speaker.firstOrNull() else others.filter { it.type in order }.minByOrNull { order.indexOf(it.type) }
            val changed = wanted != null && requestEndpointChange(wanted) is CallControlResult.Success
            val problem = phone.getString(R.string.sound_stays)
            if (changed) line.settled(key, problem) else line.warn(key, problem)
        }
    }
}
