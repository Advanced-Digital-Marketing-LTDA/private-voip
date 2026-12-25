package com.adm.privatephone

import android.app.Application
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.util.Log
import com.adm.privatephone.core.Account
import com.adm.privatephone.core.Arrival
import com.adm.privatephone.core.PushFacts
import com.adm.privatephone.core.PushStatus
import com.adm.privatephone.core.PushStore
import com.adm.privatephone.core.Pushes
import com.adm.privatephone.core.ServerApi
import com.adm.privatephone.core.SessionStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.unifiedpush.android.connector.UnifiedPush

class PhoneApp : Application() {
    val session: SessionStore by lazy { SavedSession(this) }
    val api by lazy { ServerApi(BuildConfig.APP_ORIGIN, session) }

    /** The web app shows the phone's model next to its approval code. */
    val account by lazy { Account(api, DeviceKey(), Build.MODEL) }

    private val savedPushes by lazy { SavedPushes(this) }
    val pushStatus: StateFlow<PushStatus> get() = savedPushes.changes
    val pushes by lazy { Pushes(api, savedPushes, BuildConfig.APP_ORIGIN, notices::stopped) }
    val notices by lazy { Notices(this) }

    val calls by lazy { Calls(this) }

    private val newTexts = MutableSharedFlow<Unit>(extraBufferCapacity = 1, onBufferOverflow = BufferOverflow.DROP_OLDEST)

    /** Texts that come in while the app is on screen, so that it can show them. */
    val textArrivals: SharedFlow<Unit> = newTexts.asSharedFlow()

    // One at a time and in order, so an older address can't reach the server after a newer one or a sign-out.
    private val oneAtATime = Dispatchers.IO.limitedParallelism(1)
    private val background = CoroutineScope(SupervisorJob() + oneAtATime)

    /** Does what the person asked for, after whatever the ntfy app's news still has to do. */
    suspend fun inTurn(step: Pushes.() -> Unit) = withContext(oneAtATime) { pushes.step() }

    /** Does what the ntfy app's news asks for. What goes wrong is in the push status, which the app shows. */
    fun keepUp(step: Pushes.() -> Unit) {
        background.launch {
            try {
                pushes.step()
            } catch (e: Exception) {
                Log.e("PrivatePhone", "A push step failed", e)
            }
        }
    }

    fun arrived(arrival: Arrival) = when (arrival) {
        Arrival.Text -> {
            notices.text()
            newTexts.tryEmit(Unit)
            Unit
        }
        is Arrival.Call -> calls.ring(arrival.id)
        is Arrival.CallOver -> calls.over(arrival.id)
    }

    fun pushFacts(): PushFacts {
        val power = getSystemService(PowerManager::class.java)
        val ntfy = UnifiedPush.getAckDistributor(this)
        return PushFacts(
            allowed = notices.allowed,
            connected = ntfy != null,
            status = pushStatus.value,
            appUnrestricted = power.isIgnoringBatteryOptimizations(packageName),
            ntfyUnrestricted = ntfy != null && power.isIgnoringBatteryOptimizations(ntfy),
            fullScreen = notices.fullScreen,
            microphone = calls.microphoneAllowed,
        )
    }
}

class StorageException(message: String) : Exception(message)

/** The session token, in this app's private storage. It can sign requests but can't open a text. */
private class SavedSession(context: Context) : SessionStore {
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    override var token: String?
        get() = prefs.getString(TOKEN, null)
        // The KTX edit { } drops commit()'s result, and with it a failed save.
        @Suppress("UseKtx")
        set(value) {
            if (!prefs.edit().putString(TOKEN, value).commit()) throw StorageException("This phone couldn't save the session.")
        }

    private companion object {
        const val TOKEN = "token"
    }
}

/** The push status, in this app's private storage: the ntfy app's news can come while the app isn't open. */
private class SavedPushes(context: Context) : PushStore {
    private val prefs = context.getSharedPreferences("push", Context.MODE_PRIVATE)
    private val state = MutableStateFlow(PushStatus(prefs.getBoolean(ON, false), prefs.getString(PROBLEM, null)))
    val changes = state.asStateFlow()

    override var status: PushStatus
        get() = state.value
        @Suppress("UseKtx")
        set(value) {
            state.value = value
            if (!prefs.edit().putBoolean(ON, value.on).putString(PROBLEM, value.problem).commit()) {
                throw StorageException("This phone couldn't save whether notifications are on.")
            }
        }

    private companion object {
        const val ON = "on"
        const val PROBLEM = "problem"
    }
}
