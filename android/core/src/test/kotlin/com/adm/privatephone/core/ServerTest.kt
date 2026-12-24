package com.adm.privatephone.core

import com.adm.privatephone.testing.SoftPasskey
import io.kotest.property.Arb
import io.kotest.property.arbitrary.element
import io.kotest.property.arbitrary.int
import io.kotest.property.arbitrary.list
import io.kotest.property.arbitrary.arbitrary
import io.kotest.property.arbitrary.string
import io.kotest.property.checkAll
import com.sun.net.httpserver.HttpServer
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.SocketException
import java.security.interfaces.ECPublicKey
import java.time.Duration
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTimeoutPreemptively
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

private const val ALICE = "+15551230001"
private const val BOB = "+15551230002"

/** The app's steps against the real server and database. */
class ServerTest {
    private lateinit var recoveryKey: String

    @BeforeEach
    fun freshServer() {
        Harness.call("reset")
        recoveryKey = Harness.text("setUp", "recoveryKey")
    }

    // ---- Signing in ----

    @Test
    fun `a passkey signs in, and signing out ends the session on the server`() {
        Harness.call("passkey", SoftPasskey.registration)
        val phone = Phone(signedIn = false)
        phone.api.login(SoftPasskey.answer(phone.api.loginOptions(), Harness.origin))
        assertEquals("phone", phone.api.passkey())
        val token = phone.session.token
        phone.api.logout()
        assertNull(phone.session.token)
        val ended = MemorySession(token)
        assertEquals(401, assertFails<ApiException>("Sign in needed") { ServerApi(Harness.origin, ended).keys() }.status)
        assertNull(ended.token)
    }

    @Test
    fun `a passkey the server doesn't know leaves the phone signed out`() {
        val phone = Phone(signedIn = false)
        val refused = assertFails<ApiException>("Sign-in failed; try again") {
            phone.api.login(SoftPasskey.answer(phone.api.loginOptions(), Harness.origin))
        }
        assertEquals(400, refused.status)
        assertNull(phone.session.token)
    }

    // ---- Device approval ----

    @Test
    fun `a phone waits until the web app approves it, and both show the same code`() {
        val phone = Phone()
        val pending = phone.steps.standing() as Standing.Pending
        val approved = Harness.call("approve").jsonObject
        assertEquals(approved.getValue("code").jsonPrimitive.content, pending.code)
        assertEquals("Test phone", approved.getValue("label").jsonPrimitive.content)
        assert(phone.steps.standing() is Standing.Approved)
    }

    @Test
    fun `a waiting phone can't read history`() {
        val phone = Phone()
        phone.steps.standing()
        assertEquals(403, assertFails<ApiException> { phone.api.messages(null) }.status)
    }

    @Test
    fun `the recovery key approves the phone without another device`() {
        val sid = Harness.receive(1, ALICE, "before the phone", "2026-12-01T10:00:00.000Z")
        val phone = Phone()
        phone.steps.recover(phone.steps.standing() as Standing.Pending, recoveryKey)
        val key = (phone.steps.standing() as Standing.Approved).key
        assertEquals(listOf(sid), Texts(phone.api, key).load().single().texts.map { it.sid })
    }

    @Test
    fun `another account's recovery key is refused and the phone keeps waiting`() {
        val phone = Phone()
        val pending = phone.steps.standing() as Standing.Pending
        assertFails<RecoveryKeyException>("That recovery key doesn't match this account.") {
            phone.steps.recover(pending, recoveryText(ByteArray(32)))
        }
        assert(phone.steps.standing() is Standing.Pending)
    }

    @Test
    fun `a new session on an approved phone proves its key and stays approved`() {
        val phone = Phone()
        phone.approved()
        phone.session.token = Harness.text("session", "token")
        assert(phone.steps.standing() is Standing.Approved)
    }

    @Test
    fun `before encryption is set up, the phone says so`() {
        Harness.call("reset")
        assertEquals(Standing.NotSetUp, Phone().steps.standing())
    }

    // ---- Texts ----

    @Test
    fun `history opens as conversations, latest first, each oldest text first`() {
        Harness.receive(1, ALICE, "one", "2026-12-01T10:00:00.000Z")
        Harness.receive(2, BOB, "two 😀\nlines", "2026-12-01T11:00:00.000Z")
        Harness.receive(3, ALICE, "three", "2026-12-01T12:00:00.000Z")
        val loaded = Phone().approved().load()
        assertEquals(listOf(ALICE to listOf("one", "three"), BOB to listOf("two 😀\nlines")), loaded.map { c -> c.number to c.texts.map { it.body } })
        assertEquals("2026-12-01T11:00:00.000Z", loaded[1].texts.single().arrivedAt)
        assertEquals("+15005550006", loaded[1].texts.single().to)
    }

    @Test
    fun `history longer than a page loads whole, each text once`() {
        val minutes = 0 until 130
        for (n in minutes) Harness.receive(n + 1, ALICE, "text $n", "2026-12-01T%02d:%02d:00.000Z".format(n / 60, n % 60))
        assertEquals(minutes.map { "text $it" }, Phone().approved().load().single().texts.map { it.body })
    }

    @Test
    fun `an empty history loads as no conversations`() {
        assertEquals(emptyList<Conversation>(), Phone().approved().load())
    }

    @Test
    fun `a text the server passes off as another is refused`() {
        val one = Harness.receive(1, ALICE, "pay Bob", "2026-12-01T10:00:00.000Z")
        val two = Harness.receive(2, ALICE, "pay nobody", "2026-12-01T11:00:00.000Z")
        Harness.call("swap", json("from" to one, "to" to two))
        val texts = Phone().approved()
        assertFails<Exception> { texts.load() }
    }

    @Test
    fun `a sent text reaches Twilio in full and shows in the history as sent`() {
        val texts = Phone().approved()
        val picture = OutgoingFile("image/png", byteArrayOf(1, 2, 3))
        assertEquals(BOB, texts.send("+1 (555) 123-0002", "héllo", listOf(picture)))
        val sent = Harness.call("sent").jsonArray.single().jsonObject
        assertEquals(listOf(BOB, "héllo"), listOf("to", "body").map { sent.getValue(it).jsonPrimitive.content })
        assertEquals(1, sent.getValue("files").jsonPrimitive.int)
        val shown = texts.load().single()
        assertEquals(BOB, shown.number)
        val text = shown.texts.single()
        assertEquals(listOf(false, "héllo", 1), listOf(text.inbound, text.body, text.numMedia))
        val file = texts.media(text.sid, 0)!!
        assertEquals("image/png", file.contentType)
        assertArrayEquals(picture.data, file.data)
    }

    @Test
    fun `Twilio's refusal is passed on and nothing is kept`() {
        val texts = Phone().approved()
        Harness.call("refuse", buildJsonObject { put("message", "Blocked"); put("code", 30034) })
        val refused = assertFails<ApiException> { texts.send(BOB, "hello", emptyList()) }
        assertEquals(502, refused.status)
        assert("Blocked" in refused.message!! && "30034" in refused.message!!)
        assertEquals(emptyList<Conversation>(), texts.load())
    }

    @Test
    fun `an unusable text is refused before it leaves the phone`() {
        val texts = Phone().approved()
        val length = "The message must have 1 to 1600 characters, or a picture."
        for (body in listOf("", " \n", "😀".repeat(1601))) assertFails<InputException>(length) { texts.send(BOB, body, emptyList()) }
        assertFails<InputException> { texts.send("5551230002", "hello", emptyList()) }
        assertFails<InputException> { texts.send(BOB, "hello", listOf(OutgoingFile("image/heic", ByteArray(1)))) }
        assertEquals(0, Harness.call("sent").jsonArray.size)
        texts.send(BOB, "😀".repeat(1600), emptyList())
        texts.send(BOB, "", listOf(OutgoingFile("image/gif", ByteArray(1))))
        assertEquals(2, Harness.call("sent").jsonArray.size)
    }

    @Test
    fun `files open with their type, and one still on Twilio is told apart from an error`() {
        val long = "application/" + "x".repeat(188)
        val files = listOf(OutgoingFile("image/webp", ByteArray(3000) { it.toByte() }), OutgoingFile(long, byteArrayOf(7)))
        val sid = Harness.receive(1, ALICE, "", "2026-12-01T10:00:00.000Z", files, missing = 1)
        val texts = Phone().approved()
        val picture = texts.media(sid, 0)!!
        assertArrayEquals(files[0].data, picture.data)
        assertEquals(true, picture.isPicture)
        val other = texts.media(sid, 1)!!
        assertEquals(long, other.contentType)
        assertArrayEquals(byteArrayOf(7), other.data)
        assertEquals(false, other.isPicture)
        assertNull(texts.media(sid, 2))
        assertEquals(400, assertFails<ApiException> { texts.media("nonsense", 0) }.status)
    }

    @Test
    fun `a text that opens but isn't what the server listed is refused`() {
        val sid = Harness.receive(1, ALICE, "hello", "2026-12-01T10:00:00.000Z")
        val texts = Phone().approved()
        fun rewrite(version: Int, inner: String) =
            """{"v":$version,"sid":"$inner","from":"$ALICE","to":"$BOB","body":"x","numMedia":0}""".let {
                Harness.call("rewrite", json("sid" to sid, "plaintext" to it))
            }
        rewrite(1, sid)
        assertEquals("x", texts.load().single().texts.single().body)
        for ((version, inner) in listOf(2 to sid, 1 to sid.replace('0', '1'))) {
            rewrite(version, inner)
            assertFails<IllegalStateException>("Text $sid doesn't match what the server listed.") { texts.load() }
        }
    }
}

/** Answers that don't come from the server: a proxy in front of it, or a connection that drops. */
class ElsewhereTest {
    private var requests = 0

    /** A web server that answers everything the same way. */
    private fun elsewhere(status: Int, body: String, location: String? = null, test: (ServerApi) -> Unit) {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") {
            requests++
            if (location != null) it.responseHeaders.add("Location", location)
            it.sendResponseHeaders(status, body.length.toLong())
            it.responseBody.use { out -> out.write(body.encodeToByteArray()) }
        }
        server.start()
        try {
            test(ServerApi("http://localhost:${server.address.port}", MemorySession("kept")))
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun `an error that isn't the server's JSON still names the status, and why it couldn't be read`() = elsewhere(503, "down") { api ->
        val e = assertFails<ApiException>("The server answered with an error (503).") { api.keys() }
        assertEquals(503, e.status)
        assertTrue(e.cause is IllegalArgumentException, "cause: ${e.cause}")
    }

    @Test
    fun `a page in place of the server's answer is an error, not a crash`() {
        for (body in listOf("<html>", "[]", "{}", """{"passkey":7}""")) {
            elsewhere(200, body) { api -> assertFails<ApiException>("The server's answer couldn't be read.") { api.passkey() } }
        }
    }

    @Test
    fun `someone else's 404 isn't taken for a picture that is still on its way`() {
        for (body in listOf("no such page", """{"error":"This file isn't stored yet"}""", """{"error":"x","code":"other"}""")) {
            elsewhere(404, body) { api -> assertEquals(404, assertFails<ApiException> { api.media("SM1", 0) }.status) }
        }
        elsewhere(500, """{"error":"x","code":"not_stored_yet"}""") { api -> assertEquals(500, assertFails<ApiException> { api.media("SM1", 0) }.status) }
    }

    @Test
    fun `a server that promises more texts but never gets further is an error, not an endless wait`() {
        val account = newPair()
        val key = AccountKey(account.private.encoded, P256.raw(account.public as ECPublicKey))
        val plain = """{"v":1,"sid":"SM1","from":"$ALICE","to":"$BOB","body":"hi","numMedia":0}"""
        val sealed = SealedBox.seal(key.publicRaw, plain.encodeToByteArray(), Purpose.MESSAGE, "SM1|inbound".encodeToByteArray()).toBase64Url()
        val text = """{"sid":"SM1","direction":"inbound","sealed":"$sealed","arrivedAt":"2026-12-01T10:00:00.000Z"}"""
        for (messages in listOf("", text)) {
            elsewhere(200, """{"messages":[$messages],"more":true}""") { api ->
                assertTimeoutPreemptively(Duration.ofSeconds(10)) {
                    assertFails<IllegalStateException>("the server promised more texts but sent none") { Texts(api, key).load() }
                }
            }
        }
    }

    @Test
    fun `an approved phone the server has no key for is an error, not a phone waiting for approval`() {
        val phone = SoftKey()
        val device = """{"id":"1","publicKey":"${phone.publicRaw.toBase64Url()}","status":"approved","wrappedAccountKey":null}"""
        elsewhere(200, """{"setUp":true,"accountPublicKey":"AA","recoveryWrap":"AA","device":$device}""") { api ->
            assertFails<IllegalStateException>("the server approved this phone but has no key for it") { DeviceSteps(api, phone, "Test phone").standing() }
        }
    }

    @Test
    fun `a text counts as unsent only when the server says so`() {
        val unsure = listOf(200 to "<html>", 500 to """{"error":"server error"}""", 502 to "Bad Gateway", 504 to "")
        for ((status, body) in unsure) elsewhere(status, body) { api -> assertFails<UnconfirmedException> { api.send(BOB, "hello", emptyList()) } }
        val unsent = listOf(400 to """{"error":"x"}""", 499 to "", 502 to """{"error":"x","code":"not_sent"}""")
        for ((status, body) in unsent) elsewhere(status, body) { api -> assertEquals(status, assertFails<ApiException> { api.send(BOB, "hello", emptyList()) }.status) }
    }

    @Test
    fun `any refusal of the request, and nothing else without the server's word, means that a text wasn't sent`() = property {
        checkAll(300, Arb.int(400..599), Arb.element(null, "not_sent", "other")) { status, code ->
            val body = buildJsonObject {
                put("error", "x")
                code?.let { put("code", it) }
            }
            elsewhere(status, body.toString()) { api ->
                val failure = assertFails<Exception> { api.send(BOB, "hello", emptyList()) }
                assertEquals(if (status < 500 || code == "not_sent") ApiException::class else UnconfirmedException::class, failure::class)
            }
        }
    }

    @Test
    fun `a late answer to an old request doesn't end a session that began since`() {
        val session = MemorySession("old")
        elsewhere(401, "") { old ->
            val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
            server.createContext("/") {
                session.token = "new"
                it.sendResponseHeaders(401, -1)
                it.close()
            }
            server.start()
            try {
                assertFails<ApiException> { ServerApi("http://localhost:${server.address.port}", session).passkey() }
            } finally {
                server.stop(0)
            }
            assertEquals("new", session.token)
            assertFails<ApiException> { ServerApi(old.origin, session).passkey() }
            assertNull(session.token)
        }
    }

    @Test
    fun `refusing a request made signed out never ends a session that begins at that moment`() {
        elsewhere(401, "") { refusing ->
            // The sign-in finishes right after the app looks at the session, once the request was refused.
            val session = object : SessionStore {
                var saved: String? = null
                var begun = false
                override var token: String?
                    get() = saved.also { if (requests > 0) begin() }
                    set(value) { saved = value }

                fun begin() {
                    if (!begun) saved = "new"
                    begun = true
                }
            }
            assertFails<ApiException> { ServerApi(refusing.origin, session).passkey() }
            session.begin()
            assertEquals("new", session.saved)
        }
    }

    @Test
    fun `a redirect is refused, so the session never reaches another server`() {
        elsewhere(200, """{"passkey":"x"}""") { other ->
            elsewhere(302, "", location = other.origin + "/api/session") { api ->
                assertEquals(302, assertFails<ApiException> { api.passkey() }.status)
            }
        }
        assertEquals(1, requests)
    }

    @Test
    fun `a text is never sent twice when the connection drops`() {
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { socket ->
            val received = AtomicInteger()
            val dropping = thread {
                try {
                    while (true) socket.accept().use { if (it.getInputStream().read() >= 0) received.incrementAndGet() }
                } catch (_: SocketException) {
                    // The test closed the socket.
                }
            }
            val api = ServerApi("http://127.0.0.1:${socket.localPort}", MemorySession())
            assertFails<UnconfirmedException> { api.send(BOB, "hello", emptyList()) }
            socket.close()
            dropping.join()
            assertEquals(1, received.get())
        }
    }
}

class InputTest {
    private val text = arbitrary { rs ->
        val inbound = rs.random.nextBoolean()
        val other = listOf(ALICE, BOB, "+447700900123").random(rs.random)
        val at = "2026-12-01T10:0${rs.random.nextInt(4)}:00.000Z"
        Text("SM${rs.random.nextInt(1_000_000)}", inbound, if (inbound) other else "+1me", if (inbound) "+1me" else other, "", 0, at)
    }

    @Test
    fun `grouping keeps every text once, in order, under the other person's number`() = property {
        checkAll(200, Arb.list(text, 0..30)) { texts ->
            val groups = conversations(texts)
            assertEquals(texts.sortedBy { it.hashCode() }, groups.flatMap { it.texts }.sortedBy { it.hashCode() })
            val stamp = { t: Text -> t.arrivedAt + t.sid }
            for (g in groups) {
                assert(g.texts.all { it.otherNumber == g.number })
                assertEquals(g.texts.map(stamp).sorted(), g.texts.map(stamp))
            }
            assertEquals(groups.map { stamp(it.texts.last()) }.sortedDescending(), groups.map { stamp(it.texts.last()) })
            assertEquals(groups.size, groups.map { it.number }.toSet().size)
        }
    }

    @Test
    fun `a number reads the same with any punctuation`() = property {
        checkAll(200, Arb.list(Arb.int(0..9), 6..13), Arb.element(" ", "-", ".", "(", ") ")) { digits, mark ->
            val number = "+1" + digits.joinToString("")
            assertEquals(number, normalizeNumber(number.toList().joinToString(mark)))
        }
        for (typed in listOf("", "5551234567", "+0123456789", "+123456", "+1234567890123456", "+1555123456a")) {
            assertFails<InputException>("Enter the number with its country code, such as +15551234567.") { normalizeNumber(typed) }
        }
        assertEquals("+1234567", normalizeNumber("+1234567"))
    }

    @Test
    fun `only plain pictures are shown, never a drawing that can carry code`() {
        fun shown(type: String) = MediaFile(type, ByteArray(0)).isPicture
        for (type in listOf("jpeg", "png", "gif", "webp", "bmp")) assertEquals(true, shown("image/$type"), type)
        for (type in listOf("image/svg+xml", "image/heic", "text/html", "")) assertEquals(false, shown(type), type)
    }

    @Test
    fun `files are held to Twilio's limits exactly`() {
        fun files(count: Int, size: Long, type: String? = "image/jpeg") = List(count) { FileInfo(type, size) }
        checkFiles(emptyList())
        checkFiles(files(10, 512 * 1024))
        assertFails<InputException>("Attach at most 10 pictures.") { checkFiles(files(11, 1)) }
        assertFails<InputException>("Pictures may be 5 MB in all.") { checkFiles(files(10, 512 * 1024) .drop(1) + FileInfo("image/gif", 512L * 1024 + 1)) }
        for (type in listOf("image/webp", null)) {
            assertFails<InputException>("Only JPEG, PNG and GIF pictures can be sent.") { checkFiles(files(1, 1, type)) }
        }
    }

    @Test
    fun `a push says a text, a call or that a call is over, and anything else is refused`() = property {
        val id = "AbCdEf-_0123456789AbCd"
        assertEquals(Arrival.Text, Arrival.parse(json("kind" to "text").toString().encodeToByteArray()))
        assertEquals(Arrival.Call(id), Arrival.parse(json("kind" to "call", "call" to id).toString().encodeToByteArray()))
        assertEquals(Arrival.CallOver(id), Arrival.parse(json("kind" to "call-over", "call" to id).toString().encodeToByteArray()))
        for (kind in listOf("call", "call-over")) {
            assertFails<Exception> { Arrival.parse(json("kind" to kind).toString().encodeToByteArray()) }
            // The id goes into the server's address, so nothing but an id may pass for one.
            for (bad in listOf("", id.drop(1), id + "A", id.drop(1) + "&", id.drop(1) + "/")) {
                assertFails<Exception> { Arrival.parse(json("kind" to kind, "call" to bad).toString().encodeToByteArray()) }
            }
        }
        checkAll(100, Arb.string(0..20)) { kind ->
            if (kind !in setOf("text", "call", "call-over")) {
                assertFails<Exception> { Arrival.parse(json("kind" to kind, "call" to id).toString().encodeToByteArray()) }
                assertFails<Exception> { Arrival.parse(kind.encodeToByteArray()) }
            }
        }
    }

    @Test
    fun `a passkey app's refusal is shown with its reason, or says that it gave none`() = property {
        checkAll(Arb.string(1..40)) { reason -> assertEquals("$reason (TYPE_X)", passkeyProblem(reason, "TYPE_X")) }
        assertEquals("The passkey app gave no reason. (TYPE_X)", passkeyProblem(null, "TYPE_X"))
    }
}
