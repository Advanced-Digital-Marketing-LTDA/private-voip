package com.adm.privatephone.core

import java.net.HttpURLConnection

/** Where the phone stands, and so which screen fits. */
sealed interface Place {
    /** `ended`: this phone was signed in until now. */
    data class SignedOut(val ended: Boolean) : Place

    /** `passkey` is the name of the one this session signed in with. */
    sealed interface SignedIn : Place {
        val passkey: String
    }

    data class NotSetUp(override val passkey: String) : SignedIn

    class Waiting(override val passkey: String, internal val pending: Standing.Pending) : SignedIn {
        val code: String get() = pending.code
    }

    class History(override val passkey: String, val texts: Texts, val conversations: List<Conversation>) : SignedIn {
        /** The same history with any new texts. */
        fun reload() = History(passkey, texts, texts.load())
    }
}

/** This phone's account on the server. */
class Account(private val api: ServerApi, device: KeyHolder, label: String) {
    private val steps = DeviceSteps(api, device, label)

    /** Asks the server. `from` is where the phone stood: once told that the session ended, it stays told until it signs in. */
    fun place(from: Place? = null): Place {
        val ended = api.hasSession || (from is Place.SignedOut && from.ended)
        val passkey = try {
            api.passkey()
        } catch (e: ApiException) {
            if (e.status != HttpURLConnection.HTTP_UNAUTHORIZED) throw e
            return Place.SignedOut(ended)
        }
        return when (val standing = steps.standing()) {
            Standing.NotSetUp -> Place.NotSetUp(passkey)
            is Standing.Pending -> Place.Waiting(passkey, standing)
            is Standing.Approved -> Texts(api, standing.key).let { Place.History(passkey, it, it.load()) }
        }
    }

    /** Approves this phone with the recovery key, as typed; call place() after it. */
    fun recover(waiting: Place.Waiting, typed: String) = steps.recover(waiting.pending, typed)
}

/** What the screen says about a step that failed. */
fun problemText(e: Exception, origin: String): String = when (e) {
    is UnconfirmedException ->
        "This text may have been sent, even if the history doesn't show it. Sending it again could send it twice. (${problemText(e.cause, origin)})"
    is UnreachableException -> "Can't reach $origin: ${e.message}"
    else -> e.message ?: e.javaClass.name
}
