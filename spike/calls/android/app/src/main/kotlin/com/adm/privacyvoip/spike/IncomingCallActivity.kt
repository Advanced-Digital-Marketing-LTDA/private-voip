package com.adm.privacyvoip.spike

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Full-screen ring screen, shown over the lock screen. Answering happens here so the
 * app is visible when the microphone service starts, as Android requires.
 */
class IncomingCallActivity : Activity() {

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var status: TextView
    private lateinit var answerButton: Button
    private lateinit var declineButton: Button
    private lateinit var hangUpButton: Button

    private val refresh = object : Runnable {
        override fun run() {
            render()
            handler.postDelayed(this, 500)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        val caller = TextView(this).apply {
            textSize = 28f
            gravity = Gravity.CENTER
            text = CallService.current?.callerNumber ?: ""
        }
        status = TextView(this).apply {
            textSize = 18f
            gravity = Gravity.CENTER
        }
        answerButton = Button(this).apply {
            text = "Answer"
            setOnClickListener { sendToService(CallService.ACTION_ANSWER) }
        }
        declineButton = Button(this).apply {
            text = "Decline"
            setOnClickListener { sendToService(CallService.ACTION_DECLINE) }
        }
        hangUpButton = Button(this).apply {
            text = "Hang up"
            setOnClickListener { sendToService(CallService.ACTION_HANG_UP) }
        }
        setContentView(
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setPadding(48, 48, 48, 48)
                addView(caller)
                addView(status)
                addView(answerButton)
                addView(declineButton)
                addView(hangUpButton)
            },
        )
        handleAction(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleAction(intent)
    }

    override fun onResume() {
        super.onResume()
        handler.post(refresh)
    }

    override fun onPause() {
        handler.removeCallbacks(refresh)
        super.onPause()
    }

    private fun handleAction(intent: Intent?) {
        if (intent?.action == ACTION_ANSWER) sendToService(CallService.ACTION_ANSWER)
    }

    private fun sendToService(action: String) {
        startService(Intent(this, CallService::class.java).setAction(action))
    }

    private fun render() {
        val state = CallService.current?.state ?: CallService.State.ENDED
        status.text = when (state) {
            CallService.State.IDLE, CallService.State.RINGING -> "Incoming call"
            CallService.State.ANSWERING -> "Connecting"
            CallService.State.CONNECTED -> "In call"
            CallService.State.ENDED -> "Call ended"
        }
        answerButton.isEnabled = state == CallService.State.RINGING
        declineButton.isEnabled = state == CallService.State.RINGING
        hangUpButton.isEnabled = state == CallService.State.ANSWERING || state == CallService.State.CONNECTED
        if (state == CallService.State.ENDED) finish()
    }

    companion object {
        const val ACTION_ANSWER = "com.adm.privacyvoip.spike.ANSWER_FROM_NOTIFICATION"
    }
}
