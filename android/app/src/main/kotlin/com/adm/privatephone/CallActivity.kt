package com.adm.privatephone

import android.content.Context
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.adm.privatephone.core.LiveCall
import com.adm.privatephone.core.Stage

/** The call, over a locked screen too. Android gives an app the microphone only while it's on screen, so answering leads here. */
class CallActivity : ComponentActivity() {
    private val calls get() = (application as PhoneApp).calls

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            AppTheme {
                val call by calls.live.collectAsState()
                call?.let { CallScreen(calls, it) } ?: LaunchedEffect(Unit) { finishAndRemoveTask() }
            }
        }
        answer(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        answer(intent)
    }

    private fun answer(intent: Intent) {
        if (intent.action == ANSWER) calls.answer(intent.getIntExtra(KEY, 0))
    }

    companion object {
        private const val ANSWER = "answer"
        private const val KEY = "key"

        fun open(context: Context): Intent = Intent(context, CallActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        fun answer(context: Context, call: LiveCall): Intent = open(context).setAction(ANSWER).putExtra(KEY, call.key)
    }
}

@Composable
private fun CallScreen(calls: Calls, call: LiveCall) {
    Column(
        Modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(24.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        call.number?.let { Text(it, style = MaterialTheme.typography.headlineLarge) }
        Text(
            stringResource(
                when (call.stage) {
                    Stage.RINGING -> R.string.incoming_call
                    Stage.CONNECTING -> R.string.connecting
                    Stage.TALKING -> R.string.on_call
                    Stage.FAILED -> R.string.call_failed
                },
            ),
        )
        call.problem?.let { Problem(it) }
        when (call.stage) {
            Stage.RINGING -> Row(horizontalArrangement = Arrangement.spacedBy(32.dp)) {
                OutlinedButton(onClick = { calls.end(call.key) }) { Text(stringResource(R.string.decline)) }
                Button(onClick = { calls.answer(call.key) }) { Text(stringResource(R.string.answer)) }
            }
            Stage.CONNECTING, Stage.TALKING -> {
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    val muted by calls.muted.collectAsState()
                    val onSpeaker by calls.onSpeaker.collectAsState()
                    FilterChip(muted, onClick = { calls.mute(!muted) }, label = { Text(stringResource(R.string.mute)) })
                    FilterChip(onSpeaker, onClick = { calls.speaker(!onSpeaker) }, label = { Text(stringResource(R.string.speaker)) })
                }
                Button(onClick = { calls.end(call.key) }) { Text(stringResource(R.string.hang_up)) }
            }
            Stage.FAILED -> Button(onClick = { calls.end(call.key) }) { Text(stringResource(R.string.close)) }
        }
    }
}
