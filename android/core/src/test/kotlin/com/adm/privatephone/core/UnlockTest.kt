package com.adm.privatephone.core

import com.adm.privatephone.testing.SoftPasskey
import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

private const val PASSPHRASE = "correct horse  battery \\staple"
private const val ALICE = "+15551230001"

/** The app while the server's encrypted volume is locked, against the real unlock service. */
class UnlockTest {
    @BeforeEach
    fun freshServer() {
        Harness.call("reset")
        Harness.call("passkey", SoftPasskey.registration)
    }

    private fun lock(refusals: Int = 0, unlockMs: Int = 0) {
        Harness.call("lock", buildJsonObject {
            put("passphrase", PASSPHRASE)
            put("refusals", refusals)
            put("unlockMs", unlockMs)
        })
    }

    private fun account(phone: Phone) = Account(phone.api, phone.key, "Test phone")

    private fun answer(phone: Phone) = SoftPasskey.answer(phone.api.unlockOptions(), Harness.origin)

    /** As the app waits for the phone app to be back; fails rather than wait forever. */
    private fun Account.once(): Place {
        repeat(100) {
            (start() as? Start.Done)?.let { return it.place }
            Thread.sleep(100)
        }
        error("the phone app never came back")
    }

    @Test
    fun `a locked server asks for the passphrase, and unlocking leads back to the history, still signed in`() {
        Harness.call("setUp")
        val phone = Phone()
        phone.approved()
        Harness.receive(1, ALICE, "hello", "2026-12-01T10:00:00.000Z")
        val token = phone.session.token
        lock()
        val account = account(phone)
        assertEquals(Place.Locked(open = false), account.place())
        assertEquals(token, phone.session.token)
        assertTrue(phone.api.unlock(PASSPHRASE, answer(phone)))
        assertNull((account.start() as Start.Waiting).why)
        val history = account.once() as Place.History
        assertEquals("hello", history.conversations.single().texts.single().body)
    }

    @Test
    fun `a signed-out phone unlocks the server too, and is then asked to sign in`() {
        val phone = Phone(signedIn = false)
        lock()
        assertEquals(Place.Locked(open = false), account(phone).place())
        assertTrue(phone.api.unlock(PASSPHRASE, answer(phone)))
        assertEquals(Place.SignedOut(ended = false), account(phone).once())
    }

    @Test
    fun `an unlock may take longer than other requests, as opening the volume and asking Coolify can`() {
        val phone = Phone()
        lock(unlockMs = 16_000)
        assertTrue(phone.api.unlock(PASSPHRASE, answer(phone)))
    }

    @Test
    fun `a wrong passphrase is told, and the server stays locked`() {
        val phone = Phone()
        lock()
        val refused = assertFails<ApiException>("Wrong passphrase. 4 tries left this hour.") { phone.api.unlock("$PASSPHRASE ", answer(phone)) }
        assertEquals(403, refused.status)
        assertNull(lockedPlace(refused))
        assertEquals(Place.Locked(open = false), account(phone).place())
    }

    @Test
    fun `an unlocked server whose app wasn't started is started with the passkey alone`() {
        val phone = Phone()
        lock(refusals = 1)
        assertFails<ApiException>("The server is unlocked, but the phone app wasn't started: Coolify answered 503.") { phone.api.unlock(PASSPHRASE, answer(phone)) }
        val account = account(phone)
        assertEquals(Place.Locked(open = true), account.place())
        assertTrue(phone.api.startApp(answer(phone)))
        assertEquals("web", (account.once() as Place.NotSetUp).passkey)
    }

    @Test
    fun `starting the app on a server that is still locked starts nothing`() {
        val phone = Phone()
        lock()
        assertEquals(false, phone.api.startApp(answer(phone)))
        assertEquals(Place.Locked(open = false), account(phone).place())
    }

    @Test
    fun `an open history learns from any request that the server was locked`() {
        Harness.call("setUp")
        val phone = Phone()
        phone.approved()
        val history = account(phone).place() as Place.History
        lock()
        assertEquals(Place.Locked(open = false), lockedPlace(assertFails<ApiException> { history.reload() }))
    }

    @Test
    fun `a text sent to a locked server wasn't sent, and says so`() {
        Harness.call("setUp")
        val phone = Phone()
        phone.approved()
        lock()
        assertEquals("locked", assertFails<ApiException> { phone.api.send(ALICE, "hello", emptyList()) }.code)
        lock(refusals = 1)
        assertFails<ApiException> { phone.api.unlock(PASSPHRASE, answer(phone)) }
        assertEquals("not_running", assertFails<ApiException> { phone.api.send(ALICE, "hello", emptyList()) }.code)
    }

    /** What a proxy or a server says in answer to every request. */
    private fun answering(status: Int, body: String, test: (Account) -> Unit) {
        val server = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 0)
        server.createContext("/") { exchange ->
            exchange.sendResponseHeaders(status, body.length.toLong())
            exchange.responseBody.use { it.write(body.encodeToByteArray()) }
        }
        server.start()
        try {
            test(Account(ServerApi("http://127.0.0.1:${server.address.port}", MemorySession("kept")), SoftKey(), "Test phone"))
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `while the app starts, a proxy with nothing to pass requests to is waited out, keeping what it answered`() {
        for (status in listOf(404, 502, 503, 504)) {
            answering(status, "no available server") { assertEquals(status, ((it.start() as Start.Waiting).why as ApiException).status) }
        }
        val unreachable = Account(ServerApi("http://127.0.0.1:1", MemorySession("kept")), SoftKey(), "Test phone")
        assertTrue((unreachable.start() as Start.Waiting).why is UnreachableException)
    }

    @Test
    fun `while the app starts, an error of the app itself is told at once`() {
        answering(500, """{"error":"server error"}""") { account -> assertFails<ApiException>("server error") { account.start() } }
        answering(503, """{"error":"No helper.","code":"helper_unavailable"}""") { account -> assertFails<ApiException>("No helper.") { account.start() } }
    }

    @Test
    fun `only the unlock service's own words lock the screen`() {
        assertNull(lockedPlace(ApiException(503, "busy")))
        assertNull(lockedPlace(ApiException(503, "No helper.", "helper_unavailable")))
        assertNull(lockedPlace(ApiException(403, "no", "locked")))
        assertNull(lockedPlace(IllegalStateException("locked")))
    }
}
