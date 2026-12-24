package com.adm.privatephone.core

enum class Stage { RINGING, CONNECTING, TALKING, FAILED }

/**
 * A call on this phone. `key` tells it from every other one; `id` is the server's name for an
 * incoming call, and null for one this phone makes. A FAILED call is over, and stays on screen to say why.
 */
data class LiveCall(val key: Int, val id: String?, val number: String?, val stage: Stage, val problem: String? = null) {
    /** The caller still hears ringing, until the server is told that nobody comes. */
    val callerWaits: Boolean get() = id != null && (stage == Stage.RINGING || stage == Stage.CONNECTING)
}

/**
 * This phone's one line: at most one call at a time. Each step answers whether it applied, so that
 * news about a call that is over, or a second tap, does nothing. `show` hears of every change.
 * For one thread only.
 */
class Line(private val show: (LiveCall?) -> Unit) {
    private var call: LiveCall? = null
    private var lastKey = 0

    /** A call that is over, and what went wrong with it, not shown yet. */
    private var unsaid: LiveCall? = null

    /** A call comes in; its key, or null if the line is taken. */
    fun ring(id: String): Int? = begin(id, null, Stage.RINGING)

    /** This phone calls a number; its key, or null if the line is taken. */
    fun place(number: String): Int? = begin(null, number, Stage.CONNECTING)

    /** Who is calling; a quick answer can come before the server says so. */
    fun caller(key: Int, number: String): Boolean = tell(key) { it.copy(number = number) }

    /** Something went wrong that the call may survive; null once it's right again. */
    fun warn(key: Int, problem: String?): Boolean = tell(key) { it.copy(problem = problem) }

    /** Something went wrong with the ringing, which no longer matters once the call is answered. */
    fun warnRinging(key: Int, problem: String): Boolean = change(key, Stage.RINGING) { it.copy(problem = problem) }

    /** What `warn` said is right again; any other problem stays. */
    fun settled(key: Int, problem: String): Boolean = call?.problem == problem && warn(key, null)

    fun answer(key: Int): Boolean = change(key, Stage.RINGING) { it.copy(stage = Stage.CONNECTING, problem = null) }

    fun connected(key: Int): Boolean = change(key, Stage.CONNECTING) { it.copy(stage = Stage.TALKING) }

    /** The server says a call rings no more. Once answered here, it's this phone's own answer that stopped it. */
    fun over(id: String): Boolean {
        val now = call
        return now?.id == id && change(now.key, Stage.RINGING) { null }
    }

    /** Ends a call, or closes a failed one. The call as it was, or null if it was over already. */
    fun end(key: Int): LiveCall? = finish(key) { null }

    /** Ends a call and keeps saying why. The call as it was, or null if it was over already. */
    fun fail(key: Int, problem: String): LiveCall? = finish(key) { it.copy(stage = Stage.FAILED, problem = problem) }

    /** Says what went wrong with a call that is over: now, or once the line is free. */
    fun report(over: LiveCall, problem: String) {
        unsaid = over.copy(stage = Stage.FAILED, problem = problem)
        if (call == null) set(null)
    }

    private fun begin(id: String?, number: String?, stage: Stage): Int? {
        if (call != null && call?.stage != Stage.FAILED) return null
        lastKey += 1
        set(LiveCall(lastKey, id, number, stage))
        return lastKey
    }

    private fun tell(key: Int, to: (LiveCall) -> LiveCall): Boolean {
        val stage = call?.stage?.takeIf { it != Stage.FAILED } ?: return false
        return change(key, stage, to)
    }

    private fun change(key: Int, from: Stage, to: (LiveCall) -> LiveCall?): Boolean {
        val now = call?.takeIf { it.key == key && it.stage == from } ?: return false
        set(to(now))
        return true
    }

    private fun finish(key: Int, to: (LiveCall) -> LiveCall?): LiveCall? {
        val now = call?.takeIf { it.key == key } ?: return null
        set(to(now))
        return now
    }

    private fun set(next: LiveCall?) {
        call = next ?: unsaid.also { unsaid = null }
        show(call)
    }
}

/** A ring time as typed; the server says which ones it takes. */
fun ringSeconds(typed: String): Int = typed.trim().toIntOrNull() ?: throw InputException("Enter the ring time in whole seconds.")
