package com.adm.privatephone.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** All a push ever says: a text or a call came in. Who it's from is only in the sealed history. */
enum class Arrival(private val kind: String) {
    TEXT("text"),
    CALL("call");

    companion object {
        /** Throws for anything but {"kind":"text"} and {"kind":"call"}. */
        fun parse(content: ByteArray): Arrival {
            val kind = Json.parseToJsonElement(content.decodeToString()).jsonObject.getValue("kind").jsonPrimitive.content
            return entries.single { it.kind == kind }
        }
    }
}

/** Whether the server knows where this phone's pushes go, and what went wrong with them, if anything did. */
data class PushStatus(val on: Boolean, val problem: String?)

/** Keeps the status while the app isn't running. */
interface PushStore {
    var status: PushStatus
}

class PushException(message: String) : Exception(message)

/**
 * This phone's pushes. The ntfy app makes an address for them and passes on what arrives there;
 * the server pushes to that address. Every problem is kept in the status, for the screen, and
 * thrown when there's an error behind it. `tell` hears when pushes that were on stop without the
 * person's doing, since they'd miss texts without knowing, and when pushes are on again.
 */
class Pushes(
    private val api: ServerApi,
    private val store: PushStore,
    private val origin: String,
    private val tell: (stopped: Boolean) -> Unit,
) {
    /** The person asked for notifications: any earlier problem is over, and the ntfy app's answer is next. */
    fun asked() = turnedOff("Waiting for the ntfy app to answer. If it doesn't, open it, then turn notifications on again.")

    fun noDistributor() = off("No app was chosen to deliver notifications. Install ntfy, then turn them on again.")

    /** The ntfy app gave this phone an address, new or as before. */
    fun address(url: String, p256dh: String?, auth: String?) {
        try {
            if (p256dh == null || auth == null) throw PushException("The ntfy app gave no encryption keys.")
            api.subscribe(url, p256dh, auth)
        } catch (e: Exception) {
            off(problemText(e, origin))
            throw e
        }
        store.status = PushStatus(on = true, problem = null)
        tell(false)
    }

    /** The ntfy app gave no address; `reason` is the name of UnifiedPush's FailedReason. */
    fun refused(reason: String) = off(
        when (reason) {
            "NETWORK" -> "The ntfy app has no network connection. Turn notifications on again when it does."
            "ACTION_REQUIRED" -> "The ntfy app needs something from you first. Open it, then turn notifications on again."
            else -> "The ntfy app refused: $reason"
        },
    )

    /** The ntfy app won't deliver to this phone's address any more. */
    fun dropped() {
        off("The ntfy app stopped this phone's notifications. Turn them on again.")
        api.unsubscribe()
    }

    /** The ntfy app will give the address again once its server is back. */
    fun unavailable() = off("The ntfy app can't reach its server. Notifications come back when it can.")

    /** What a push says arrived. Throws a PushException if this phone's keys don't open it. */
    fun arrival(content: ByteArray, decrypted: Boolean): Arrival {
        if (!decrypted) throw PushException("A push wasn't encrypted for this phone.")
        return Arrival.parse(content)
    }

    /** A push came that this phone's keys don't open: what the server sends to this address is lost, so it must stop. */
    fun unreadable() {
        off("Something arrived that this phone couldn't read. Turn notifications on again.")
        api.unsubscribe()
    }

    /** A push came that opens but says something else, as a newer server's could: the address still works. */
    fun unknown() {
        store.status = store.status.copy(problem = "Something arrived that this app doesn't understand. It may need an update.")
    }

    /**
     * Ends the session. The address goes first: only an approved phone has one, and only a signed-in one can take
     * it back. Pushes count as off from the start, since the server may do the first half and not the second.
     */
    fun signOut(from: Place?) {
        store.status = PushStatus(on = false, problem = null)
        if (from is Place.History) api.unsubscribe()
        api.logout()
    }

    private fun off(problem: String) {
        if (store.status.on) tell(true)
        turnedOff(problem)
    }

    private fun turnedOff(problem: String) {
        store.status = PushStatus(on = false, problem = problem)
    }
}

/** What this phone still needs before a push can reach it and show. */
enum class Need { PERMISSION, ADDRESS, APP_BATTERY, NTFY_BATTERY }

/** `connected`: the ntfy app has answered this app. Unrestricted: Android lets it run in the background. */
data class PushFacts(
    val allowed: Boolean,
    val connected: Boolean,
    val status: PushStatus,
    val appUnrestricted: Boolean,
    val ntfyUnrestricted: Boolean,
)

fun missing(facts: PushFacts): List<Need> = buildList {
    if (!facts.allowed) add(Need.PERMISSION)
    if (!facts.connected || !facts.status.on) add(Need.ADDRESS)
    if (!facts.appUnrestricted) add(Need.APP_BATTERY)
    // Until it answers, there's no ntfy app to name.
    if (facts.connected && !facts.ntfyUnrestricted) add(Need.NTFY_BATTERY)
}
