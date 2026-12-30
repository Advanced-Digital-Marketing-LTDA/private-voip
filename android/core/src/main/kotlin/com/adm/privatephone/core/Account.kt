package com.adm.privatephone.core

import java.net.HttpURLConnection

/** Where the phone stands, and so which screen fits. */
sealed interface Place {
    /** `ended`: this phone was signed in until now. */
    data class SignedOut(val ended: Boolean) : Place

    /** The server restarted, and the app behind it isn't back: it needs the passphrase, or, once `open`, only a start. */
    data class Locked(val open: Boolean) : Place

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
            if (e.status == HttpURLConnection.HTTP_UNAUTHORIZED) return Place.SignedOut(ended)
            return lockedPlace(e) ?: throw e
        }
        return when (val standing = steps.standing()) {
            Standing.NotSetUp -> Place.NotSetUp(passkey)
            is Standing.Pending -> Place.Waiting(passkey, standing)
            is Standing.Approved -> Texts(api, standing.key).let { Place.History(passkey, it, it.load()) }
        }
    }

    /** Whether the phone app has started on the server, which it is starting. */
    fun start(): Start = try {
        val place = place()
        if (place is Place.Locked) Start.Waiting(null) else Start.Done(place)
    } catch (e: UnreachableException) {
        Start.Waiting(e)
    } catch (e: ApiException) {
        // While neither the app nor the unlock service runs, the proxy in front of them answers, in no one's words.
        if (e.code == null && e.status in NOTHING_BEHIND_PROXY) Start.Waiting(e) else throw e
    }

    /** Approves this phone with the recovery key, as typed; call place() after it. */
    fun recover(waiting: Place.Waiting, typed: String) = steps.recover(waiting.pending, typed)

    private companion object {
        val NOTHING_BEHIND_PROXY = setOf(
            HttpURLConnection.HTTP_NOT_FOUND,
            HttpURLConnection.HTTP_BAD_GATEWAY,
            HttpURLConnection.HTTP_UNAVAILABLE,
            HttpURLConnection.HTTP_GATEWAY_TIMEOUT,
        )
    }
}

/** How far the phone app's start on the server is. */
sealed interface Start {
    class Done(val place: Place) : Start

    /** `why` is what came back in the app's place; null when it was the unlock service. */
    class Waiting(val why: Exception?) : Start
}

/** Any request can be the first to find the server locked; null if `e` says something else. */
fun lockedPlace(e: Exception): Place.Locked? = when {
    e !is ApiException || e.status != HttpURLConnection.HTTP_UNAVAILABLE -> null
    e.code == LOCKED -> Place.Locked(open = false)
    e.code == NOT_RUNNING -> Place.Locked(open = true)
    else -> null
}

/** What the screen says about a step that failed. */
fun problemText(e: Exception, origin: String): String = when (e) {
    is UnconfirmedException ->
        "This text may have been sent, even if the history doesn't show it. Sending it again could send it twice. (${problemText(e.cause, origin)})"
    is UnreachableException -> "Can't reach $origin: ${e.message}"
    else -> e.message ?: e.javaClass.name
}
