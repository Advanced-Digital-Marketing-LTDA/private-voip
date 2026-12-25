package com.adm.privatephone.core

import io.kotest.property.Arb
import io.kotest.property.arbitrary.arbitrary
import io.kotest.property.arbitrary.boolean
import io.kotest.property.arbitrary.element
import io.kotest.property.arbitrary.list
import io.kotest.property.arbitrary.orNull
import io.kotest.property.arbitrary.string
import io.kotest.property.checkAll
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

private const val ADDRESS = "http://localhost:3102/upAbCdEf012345?up=1"
private const val CALL_ID = "AbCdEf-_0123456789AbCd"
private val ON = PushStatus(on = true, problem = null)
private val OFF = PushStatus(on = false, problem = null)

private class MemoryPushStore(override var status: PushStatus = OFF) : PushStore

/** The phone's pushes, kept up with the real server. */
class PushTest {
    private val p256dh = SoftKey().publicRaw.toBase64Url()
    private val auth = ByteArray(16) { it.toByte() }.toBase64Url()

    @BeforeEach
    fun freshServer() {
        Harness.call("reset")
        Harness.call("setUp")
    }

    private fun subscriptions(): List<JsonObject> = Harness.call("subscriptions").jsonArray.map { it as JsonObject }

    /** What the phone was told: true when its pushes stopped, false when they came back. */
    private val told = mutableListOf<Boolean>()

    private fun pushes(phone: Phone, store: PushStore) = Pushes(phone.api, store, Harness.origin, told::add)

    private fun unreachable(store: PushStore) =
        Pushes(ServerApi("http://127.0.0.1:1", MemorySession("kept")), store, "http://127.0.0.1:1", told::add)

    private fun approvedPhone() = Phone().also { it.approved() }

    @Test
    fun `an address from the ntfy app turns pushes on, and a newer one takes its place`() {
        val store = MemoryPushStore(PushStatus(on = false, problem = "an earlier problem"))
        val pushes = pushes(approvedPhone(), store)
        pushes.address(ADDRESS, p256dh, auth)
        assertEquals(ON, store.status)
        assertEquals(listOf(json("endpoint" to ADDRESS, "p256dh" to p256dh, "auth" to auth)), subscriptions())
        val newer = ADDRESS.replace("AbC", "XyZ")
        pushes.address(newer, p256dh, auth)
        assertEquals(listOf(json("endpoint" to newer, "p256dh" to p256dh, "auth" to auth)), subscriptions())
    }

    @Test
    fun `an address the server doesn't get turns pushes off and says why`() {
        val store = MemoryPushStore(ON)
        assertFails<ApiException> { pushes(approvedPhone(), store).address("https://ntfy.sh/upAbCdEf012345?up=1", p256dh, auth) }
        assertEquals(
            PushStatus(on = false, problem = "The push address must be on http://localhost:3102 or a browser's push service"),
            store.status,
        )
        store.status = ON
        val unreachable = assertFails<UnreachableException> { unreachable(store).address(ADDRESS, p256dh, auth) }
        assertEquals(PushStatus(on = false, problem = "Can't reach http://127.0.0.1:1: ${unreachable.message}"), store.status)
        assertEquals(emptyList<JsonObject>(), subscriptions())
    }

    @Test
    fun `an address without both keys never reaches the server, which couldn't encrypt for it`() {
        val phone = approvedPhone()
        for ((key, secret) in listOf(null to auth, p256dh to null, null to null)) {
            val store = MemoryPushStore(ON)
            assertFails<PushException> { pushes(phone, store).address(ADDRESS, key, secret) }
            assertEquals(PushStatus(on = false, problem = "The ntfy app gave no encryption keys."), store.status)
        }
        assertEquals(emptyList<JsonObject>(), subscriptions())
    }

    @Test
    fun `when the ntfy app drops this phone, so does the server`() {
        val phone = approvedPhone()
        val store = MemoryPushStore()
        val pushes = pushes(phone, store)
        pushes.address(ADDRESS, p256dh, auth)
        pushes.dropped()
        assertEquals(PushStatus(on = false, problem = "The ntfy app stopped this phone's notifications. Turn them on again."), store.status)
        assertEquals(emptyList<JsonObject>(), subscriptions())
    }

    @Test
    fun `a drop the server can't be told about still shows on the phone`() {
        val store = MemoryPushStore(ON)
        assertFails<UnreachableException> { unreachable(store).dropped() }
        assertEquals(PushStatus(on = false, problem = "The ntfy app stopped this phone's notifications. Turn them on again."), store.status)
    }

    @Test
    fun `the ntfy app's refusal says what to do about it, and turning pushes on again clears it`() = property {
        val store = MemoryPushStore(ON)
        val pushes = pushes(Phone(signedIn = false), store)
        fun refused(reason: String): String? {
            pushes.refused(reason)
            assertEquals(false, store.status.on)
            return store.status.problem
        }
        assertEquals("The ntfy app has no network connection. Turn notifications on again when it does.", refused("NETWORK"))
        assertEquals("The ntfy app needs something from you first. Open it, then turn notifications on again.", refused("ACTION_REQUIRED"))
        checkAll(50, Arb.string(1..20)) { reason ->
            if (reason != "NETWORK" && reason != "ACTION_REQUIRED") assertEquals("The ntfy app refused: $reason", refused(reason))
        }
        pushes.asked()
        assertEquals(
            PushStatus(on = false, problem = "Waiting for the ntfy app to answer. If it doesn't, open it, then turn notifications on again."),
            store.status,
        )
        pushes.noDistributor()
        assertEquals(PushStatus(on = false, problem = "No app was chosen to deliver notifications. Install ntfy, then turn them on again."), store.status)
        store.status = ON
        pushes.unavailable()
        assertEquals(PushStatus(on = false, problem = "The ntfy app can't reach its server. Notifications come back when it can."), store.status)
    }

    @Test
    fun `the phone is told once when its pushes stop, even if the server can't be, and again when they are back`() {
        val store = MemoryPushStore()
        val pushes = pushes(approvedPhone(), store)
        val stops = listOf(
            { pushes.dropped() },
            { pushes.unreadable() },
            { assertFails<UnreachableException> { unreachable(store).dropped() } },
            { assertFails<UnreachableException> { unreachable(store).unreadable() } },
            { assertFails<PushException> { pushes.address(ADDRESS, null, null) } },
        )
        for (stop in stops) {
            pushes.address(ADDRESS, p256dh, auth)
            told.clear()
            stop()
            stop()
            assertEquals(listOf(true), told)
            pushes.address(ADDRESS, p256dh, auth)
            assertEquals(listOf(true, false), told)
        }
    }

    @Test
    fun `the phone is told that its pushes stopped only if they were on, and never for what the person did`() = property {
        val store = MemoryPushStore()
        val pushes = pushes(Phone(signedIn = false), store)
        val news = listOf<() -> Unit>({ pushes.refused("NETWORK") }, { pushes.unavailable() })
        val person = listOf<() -> Unit>({ pushes.asked() }, { store.status = ON }, { store.status = OFF })
        checkAll(200, Arb.list(Arb.element(news + person), 1..12)) { steps ->
            store.status = OFF
            for (step in steps) {
                val stops = store.status.on && step in news
                told.clear()
                step()
                assertEquals(if (stops) listOf(true) else emptyList(), told)
            }
        }
    }

    @Test
    fun `signing out isn't told as pushes that stopped`() {
        val phone = approvedPhone()
        val pushes = pushes(phone, MemoryPushStore())
        pushes.address(ADDRESS, p256dh, auth)
        told.clear()
        pushes.signOut(Account(phone.api, phone.key, "Test phone").place())
        assertEquals(emptyList<Boolean>(), told)
    }

    @Test
    fun `a push says what arrived, and one that can't be read is refused`() {
        val pushes = pushes(Phone(signedIn = false), MemoryPushStore())
        val text = """{"kind":"text"}""".encodeToByteArray()
        assertEquals(Arrival.Text, pushes.arrival(text, decrypted = true))
        assertEquals(Arrival.Call(CALL_ID), pushes.arrival("""{"kind":"call","call":"$CALL_ID"}""".encodeToByteArray(), decrypted = true))
        assertFails<PushException>("A push wasn't encrypted for this phone.") { pushes.arrival(text, decrypted = false) }
        for (content in listOf("""{"kind":"x"}""".encodeToByteArray(), ByteArray(3))) {
            val e = assertFails<Exception> { pushes.arrival(content, decrypted = true) }
            assertFalse(e is PushException, "it was encrypted for this phone, so its keys still work")
        }
    }

    @Test
    fun `a push this app doesn't understand is a problem to show, and the address stays`() {
        val store = MemoryPushStore()
        val pushes = pushes(approvedPhone(), store)
        pushes.address(ADDRESS, p256dh, auth)
        told.clear()
        pushes.unknown()
        assertEquals(PushStatus(on = true, problem = "Something arrived that this app doesn't understand. It may need an update."), store.status)
        assertEquals(1, subscriptions().size)
        assertEquals(emptyList<Boolean>(), told)
    }

    @Test
    fun `after a push that can't be read, the server stops pushing to that address`() {
        val store = MemoryPushStore()
        val pushes = pushes(approvedPhone(), store)
        pushes.address(ADDRESS, p256dh, auth)
        pushes.unreadable()
        assertEquals(PushStatus(on = false, problem = "Something arrived that this phone couldn't read. Turn notifications on again."), store.status)
        assertEquals(emptyList<JsonObject>(), subscriptions())
    }

    @Test
    fun `ntfy keeps a text for a phone that is offline, and never a call`() {
        val pushes = pushes(approvedPhone(), MemoryPushStore())
        val address = "http://localhost:3102/up${(1..12).map { ('a'..'z').random() }.joinToString("")}?up=1"
        pushes.address(address, p256dh, auth)
        Harness.call("push", json("kind" to "call", "call" to CALL_ID))
        assertEquals(emptyList<String>(), Harness.call("kept", json("endpoint" to address)).jsonArray.toList())
        Harness.call("push", json("kind" to "text"))
        assertEquals(1, Harness.call("kept", json("endpoint" to address)).jsonArray.size)
    }

    @Test
    fun `signing out takes the phone's address off the server first, so nothing more is pushed to it`() {
        val phone = approvedPhone()
        val store = MemoryPushStore()
        val pushes = pushes(phone, store)
        pushes.address(ADDRESS, p256dh, auth)
        val account = Account(phone.api, phone.key, "Test phone")
        pushes.signOut(account.place())
        assertEquals(emptyList<JsonObject>(), subscriptions())
        assertNull(phone.session.token)
        assertEquals(OFF, store.status)
    }

    @Test
    fun `a phone that isn't approved has no address to take off, and still signs out`() {
        val phone = Phone()
        pushes(phone, MemoryPushStore()).signOut(Account(phone.api, phone.key, "Test phone").place())
        assertNull(phone.session.token)
    }

    @Test
    fun `a sign-out that fails leaves the phone signed in, and never says pushes are on when the server may have ended them`() {
        val phone = approvedPhone()
        val store = MemoryPushStore()
        val pushes = pushes(phone, store)
        pushes.address(ADDRESS, p256dh, auth)
        val place = Account(phone.api, phone.key, "Test phone").place()
        Harness.call("stop")
        assertFails<UnreachableException> { pushes.signOut(place) }
        Harness.call("start")
        assertEquals(OFF, store.status)
        assertEquals("web", phone.api.passkey())
        pushes.address(ADDRESS, p256dh, auth)
        assertEquals(ON, store.status)
    }

    @Test
    fun `the phone is ready exactly when nothing is missing, and each missing thing is named once`() = property {
        val facts = arbitrary {
            val yes = Arb.boolean()
            PushFacts(yes.bind(), yes.bind(), PushStatus(yes.bind(), Arb.element("a problem").orNull().bind()), yes.bind(), yes.bind(), yes.bind(), yes.bind())
        }
        checkAll(500, facts) { f ->
            val needs = missing(f)
            assertEquals(f.allowed, Need.PERMISSION !in needs)
            assertEquals(f.connected && f.status.on, Need.ADDRESS !in needs)
            assertEquals(f.appUnrestricted, Need.APP_BATTERY !in needs)
            assertEquals(f.connected && !f.ntfyUnrestricted, Need.NTFY_BATTERY in needs)
            assertEquals(f.fullScreen, Need.FULL_SCREEN !in needs)
            assertEquals(f.microphone, Need.MICROPHONE !in needs)
            assertEquals(needs.distinct(), needs)
        }
    }
}
