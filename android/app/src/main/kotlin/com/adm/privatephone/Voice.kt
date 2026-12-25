package com.adm.privatephone

import android.content.Context
import com.twilio.voice.Call
import com.twilio.voice.CallException
import com.twilio.voice.ConnectOptions
import com.twilio.voice.Voice

/** One call's connection to Twilio, which carries its sound. */
interface VoiceLeg {
    fun mute(on: Boolean)
    fun hangUp()
}

/** What Twilio says about a connection, on the main thread. */
interface VoiceNews {
    fun connected()

    /** The connection dropped and Twilio is getting it back, or, with null, it's back. */
    fun trouble(problem: String?)

    /** It's over; `problem` says why if nobody ended it on purpose. */
    fun ended(problem: String?)
}

/** Makes connections. The emulator tests stand in for Twilio here. */
fun interface VoiceService {
    /** The server decides from `params` whom this puts the phone through to (POST /twilio/voice/outbound). */
    fun connect(token: String, params: Map<String, String>, news: VoiceNews): VoiceLeg
}

class TwilioVoice(private val context: Context) : VoiceService {
    override fun connect(token: String, params: Map<String, String>, news: VoiceNews): VoiceLeg {
        val listener = object : Call.Listener {
            override fun onConnected(call: Call) = news.connected()
            override fun onConnectFailure(call: Call, callException: CallException) = news.ended(callException.text())
            override fun onDisconnected(call: Call, callException: CallException?) = news.ended(callException?.text())
            override fun onRinging(call: Call) = Unit
            override fun onReconnecting(call: Call, callException: CallException) =
                news.trouble(context.getString(R.string.reconnecting, callException.text()))
            override fun onReconnected(call: Call) = news.trouble(null)
        }
        val call = Voice.connect(context, ConnectOptions.Builder(token).params(params).build(), listener)
        return object : VoiceLeg {
            override fun mute(on: Boolean) = call.mute(on)
            override fun hangUp() = call.disconnect()
        }
    }

    private fun CallException.text() = "Twilio: ${listOfNotNull(message, explanation).joinToString(" ")} ($errorCode)"
}
