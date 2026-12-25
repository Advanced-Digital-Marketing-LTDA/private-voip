package com.adm.privatephone.core

import io.kotest.property.Arb
import io.kotest.property.arbitrary.element
import io.kotest.property.arbitrary.int
import io.kotest.property.arbitrary.list
import io.kotest.property.checkAll
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

private const val ALICE = "+15551230001"

/** Calls as the phone and the real server see them. */
class CallTest {
    private lateinit var phone: Phone

    @BeforeEach
    fun approvedPhone() {
        Harness.call("reset")
        Harness.call("setUp")
        phone = Phone().also { it.approved() }
    }

    /** Someone calls; the call's id and the caller's leg. */
    private fun callIn(): Pair<String, String> {
        val call = Harness.call("callIn", json("from" to ALICE)).jsonObject
        return call.getValue("call").jsonPrimitive.content to call.getValue("caller").jsonPrimitive.content
    }

    private fun hungUp() = Harness.call("hungUp").jsonArray.map { it.jsonPrimitive.content }

    @Test
    fun `a ringing call says who calls and how long it still rings, and rings no more once the caller hangs up`() {
        phone.api.saveRingSeconds(20)
        val (id, caller) = callIn()
        val call = checkNotNull(phone.api.ringing(id))
        assertEquals(ALICE, call.from)
        assertTrue(call.msLeft in 10_000..20_000, "${call.msLeft} ms left")
        Harness.call("callerGone", json("caller" to caller))
        assertNull(phone.api.ringing(id))
    }

    @Test
    fun `a call the server doesn't know rings no more, but a server that can't say is a failure`() {
        assertNull(phone.api.ringing("AbCdEf-_0123456789AbCd"))
        assertFails<UnreachableException> { ServerApi("http://127.0.0.1:1", phone.session).ringing("AbCdEf-_0123456789AbCd") }
        assertEquals(403, assertFails<ApiException> { Phone().api.ringing("AbCdEf-_0123456789AbCd") }.status)
    }

    @Test
    fun `declining hangs up on the caller, and declining a call that is over is no failure`() {
        val (id, caller) = callIn()
        phone.api.decline(id)
        assertTrue(caller in hungUp())
        assertNull(phone.api.ringing(id))
        phone.api.decline(id)
        assertEquals(403, assertFails<ApiException> { Phone().api.decline(id) }.status)
    }

    @Test
    fun `answering puts this phone through to the caller, and a second device isn't`() {
        val (id, caller) = callIn()
        assertEquals(id, Harness.call("connect", json("call" to id)).jsonObject.getValue("call").jsonPrimitive.content)
        assertNull(phone.api.ringing(id))
        assertEquals(JsonNull, Harness.call("connect", json("call" to id)).jsonObject.getValue("call"))
        phone.api.decline(id)
        assertFalse(caller in hungUp())
    }

    @Test
    fun `an approved phone gets a calling token, and one that isn't gets none`() {
        assertEquals(3, phone.api.callToken().split(".").size)
        assertEquals(403, assertFails<ApiException> { Phone().api.callToken() }.status)
    }

    @Test
    fun `the ring time stays as saved, and the server says which ones it takes`() {
        assertEquals(30, phone.api.ringSeconds())
        phone.api.saveRingSeconds(45)
        assertEquals(45, phone.api.ringSeconds())
        assertFails<ApiException>("The ring time must be 15 to 60 whole seconds") { phone.api.saveRingSeconds(61) }
        assertEquals(45, phone.api.ringSeconds())
    }
}

class LineTest {
    private val shown = mutableListOf<LiveCall?>()
    private val line = Line(shown::add)
    private val now get() = shown.lastOrNull()

    @Test
    fun `an incoming call rings, shows its caller, is answered and ends`() {
        val key = checkNotNull(line.ring("a"))
        assertEquals(LiveCall(key, "a", null, Stage.RINGING), now)
        assertTrue(line.caller(key, ALICE))
        assertEquals(LiveCall(key, "a", ALICE, Stage.RINGING), now)
        assertTrue(line.answer(key))
        assertEquals(LiveCall(key, "a", ALICE, Stage.CONNECTING), now)
        assertTrue(line.connected(key))
        val talking = LiveCall(key, "a", ALICE, Stage.TALKING)
        assertEquals(talking, now)
        assertEquals(talking, line.end(key))
        assertNull(now)
        assertNull(line.end(key))
    }

    @Test
    fun `a warning shows while the call lasts, and one from its ringing goes once it's answered`() {
        val key = checkNotNull(line.ring("a"))
        assertTrue(line.warn(key, "Can't reach the server"))
        assertEquals("Can't reach the server", now?.problem)
        assertTrue(line.answer(key))
        assertNull(now?.problem)
        assertTrue(line.caller(key, ALICE))
        line.connected(key)
        assertTrue(line.warn(key, "The speaker didn't turn on"))
        assertEquals(LiveCall(key, "a", ALICE, Stage.TALKING, "The speaker didn't turn on"), now)
        assertTrue(line.warn(key, null))
        assertEquals(LiveCall(key, "a", ALICE, Stage.TALKING), now)
        assertFalse(line.warn(key + 1, "another call's"))
        line.fail(key, "why")
        assertFalse(line.warn(key, "late"))
        assertFalse(line.caller(key, "+15551230009"))
        assertEquals(ALICE, now?.number)
        assertEquals("why", now?.problem)
        line.end(key)
        assertFalse(line.warn(key, "late"))
    }

    @Test
    fun `what goes wrong with the ringing shows only until the call is answered`() {
        val key = checkNotNull(line.ring("a"))
        assertTrue(line.warnRinging(key, "Can't reach the server"))
        assertEquals("Can't reach the server", now?.problem)
        line.answer(key)
        assertFalse(line.warnRinging(key, "Can't reach the server"))
        line.connected(key)
        assertFalse(line.warnRinging(key, "Can't reach the server"))
        assertEquals(LiveCall(key, "a", null, Stage.TALKING), now)
    }

    @Test
    fun `a warning that is settled goes, and another one stays`() {
        val key = checkNotNull(line.place(ALICE))
        line.warn(key, "The sound didn't move")
        assertFalse(line.settled(key + 1, "The sound didn't move"))
        assertTrue(line.settled(key, "The sound didn't move"))
        assertNull(now?.problem)
        line.warn(key, "The connection is bad")
        assertFalse(line.settled(key, "The sound didn't move"))
        assertEquals("The connection is bad", now?.problem)
        line.fail(key, "why")
        assertFalse(line.settled(key, "why"))
        assertEquals("why", now?.problem)
    }

    @Test
    fun `the server's word that a call is over ends that call's ringing, and nothing else`() {
        val key = checkNotNull(line.ring("a"))
        assertFalse(line.over("b"))
        assertTrue(line.over("a"))
        assertNull(now)
        assertFalse(line.over("a"))
        val next = checkNotNull(line.ring("b"))
        assertNotEquals(key, next)
        line.answer(next)
        assertFalse(line.over("b"))
        assertEquals(Stage.CONNECTING, now?.stage)
    }

    @Test
    fun `a failed call says why until it's closed or another one begins`() {
        val key = checkNotNull(line.place(ALICE))
        assertEquals(Stage.CONNECTING, line.fail(key, "No microphone")?.stage)
        assertEquals(LiveCall(key, null, ALICE, Stage.FAILED, "No microphone"), now)
        assertFalse(line.connected(key))
        assertNotNull(line.end(key))
        assertNull(now)
        val second = checkNotNull(line.place(ALICE))
        line.fail(second, "again")
        assertNotNull(line.ring("a"))
        assertNull(line.fail(second, "late"))
        assertEquals(Stage.RINGING, now?.stage)
    }

    @Test
    fun `what goes wrong after a call shows at once on a free line, and otherwise once the line is free`() {
        val over = checkNotNull(line.end(checkNotNull(line.ring("a"))))
        val told = over.copy(stage = Stage.FAILED, problem = "The caller still waits")
        line.report(over, "The caller still waits")
        assertEquals(told, now)
        line.end(over.key)
        assertNull(now)

        val key = checkNotNull(line.ring("b"))
        line.report(over, "The caller still waits")
        assertEquals(LiveCall(key, "b", null, Stage.RINGING), now)
        line.answer(key)
        assertEquals(LiveCall(key, "b", null, Stage.CONNECTING), now)
        line.end(key)
        assertEquals(told, now)
        line.end(over.key)
        assertNull(now, "it is said once")
        assertNotNull(line.ring("c"))
    }

    @Test
    fun `a ring time is any whole number as typed, and nothing else`() = property {
        checkAll(100, Arb.int()) { assertEquals(it, ringSeconds(" $it ")) }
        for (typed in listOf("", "thirty", "30.5", "99999999999")) assertFails<InputException>("Enter the ring time in whole seconds.") { ringSeconds(typed) }
    }

    @Test
    fun `whatever happens, there is one call at most, and news of an earlier one changes nothing`() = property {
        checkAll(500, Arb.list(Arb.element("ring", "place", "answer", "connected", "end", "fail", "over"), 1..25), Arb.int(0..2)) { steps, back ->
            var current: LiveCall? = null
            val line = Line { current = it }
            for (step in steps) {
                val before = current
                val key = (before?.key ?: 0) - back
                val applies = applies(step, before, news = back == 0 && before != null)
                assertEquals(applies, line.take(step, key, before))
                if (!applies) assertEquals(before, current)
                val waits = current?.let { it.id != null && it.stage in setOf(Stage.RINGING, Stage.CONNECTING) } ?: false
                assertEquals(waits, current?.callerWaits ?: false)
            }
        }
    }

    /** Does a step, and says whether the line took it. */
    private fun Line.take(step: String, key: Int, before: LiveCall?): Boolean = when (step) {
        "ring" -> ring("id") != null
        "place" -> place(ALICE) != null
        "answer" -> answer(key)
        "connected" -> connected(key)
        "end" -> end(key)?.also { assertEquals(before, it) } != null
        "fail" -> fail(key, "why")?.also { assertEquals(before, it) } != null
        else -> over("id")
    }

    /** Whether a step changes anything; `news` is whether it's about the call that is on. */
    private fun applies(step: String, before: LiveCall?, news: Boolean): Boolean = when (step) {
        "ring", "place" -> before == null || before.stage == Stage.FAILED
        "answer" -> news && before?.stage == Stage.RINGING
        "connected" -> news && before?.stage == Stage.CONNECTING
        "over" -> before?.stage == Stage.RINGING
        else -> news
    }
}
