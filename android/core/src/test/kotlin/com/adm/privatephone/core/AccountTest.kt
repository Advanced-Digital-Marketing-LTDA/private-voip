package com.adm.privatephone.core

import io.kotest.property.Arb
import io.kotest.property.arbitrary.boolean
import io.kotest.property.arbitrary.int
import io.kotest.property.arbitrary.list
import io.kotest.property.arbitrary.pair
import io.kotest.property.checkAll
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import kotlin.concurrent.thread
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test

private const val ALICE = "+15551230001"

/** Which screen the app shows, decided against the real server. */
class AccountTest {
    @BeforeEach
    fun freshServer() {
        Harness.call("reset")
    }

    private fun account(phone: Phone) = Account(phone.api, phone.key, "Test phone")

    @Test
    fun `a phone that never signed in is signed out, and one whose session ended is told so`() {
        assertEquals(Place.SignedOut(ended = false), account(Phone(signedIn = false)).place())
        val phone = Phone()
        Harness.call("reset")
        val ended = account(phone).place()
        assertEquals(Place.SignedOut(ended = true), ended)
        // Asking again from there doesn't take the reason away.
        assertEquals(Place.SignedOut(ended = true), account(phone).place(ended))
        assertEquals(Place.SignedOut(ended = false), account(phone).place(Place.SignedOut(ended = false)))
        assertEquals(Place.SignedOut(ended = false), account(phone).place())
    }

    @Test
    fun `an unreachable server is an error, never a signed-out phone`() {
        val session = MemorySession("kept")
        val api = ServerApi("http://127.0.0.1:1", session)
        assertFails<IOException> { Account(api, SoftKey(), "Test phone").place() }
        assertEquals("kept", session.token)
    }

    @Test
    fun `a signed-in phone goes from setting up, to waiting, to its history`() {
        val phone = Phone()
        assertEquals(Place.NotSetUp("web"), account(phone).place())
        Harness.call("setUp")
        val waiting = account(phone).place() as Place.Waiting
        assertEquals("web", waiting.passkey)
        assertEquals(Harness.text("approve", "code"), waiting.code)
        Harness.receive(1, ALICE, "hello", "2026-12-01T10:00:00.000Z")
        val history = account(phone).place() as Place.History
        assertEquals("web", history.passkey)
        assertEquals("hello", history.conversations.single().texts.single().body)
        assertEquals(history.conversations, history.texts.load())
    }

    @Test
    fun `the recovery key opens the history at once, and a wrong one leaves the phone waiting`() {
        val recoveryKey = Harness.text("setUp", "recoveryKey")
        Harness.receive(1, ALICE, "hello", "2026-12-01T10:00:00.000Z")
        val account = account(Phone())
        val waiting = account.place() as Place.Waiting
        assertFails<RecoveryKeyException> { account.recover(waiting, "0".repeat(53)) }
        assertTrue(account.place() is Place.Waiting)
        account.recover(waiting, recoveryKey)
        val history = account.place() as Place.History
        assertEquals("hello", history.conversations.single().texts.single().body)
    }

    @Test
    fun `an opened file is kept, so seeing it again asks the server nothing`() {
        Harness.call("setUp")
        val phone = Phone()
        val texts = phone.approved()
        val sid = Harness.receive(1, ALICE, "", "2026-12-01T10:00:00.000Z", listOf(OutgoingFile("image/png", byteArrayOf(1, 2))), missing = 1)
        val file = texts.media(sid, 0)
        assertNull(texts.media(sid, 1))
        phone.session.token = null
        assertSame(file, texts.media(sid, 0))
        // A file that wasn't stored yet is asked for again.
        assertEquals(401, assertFails<ApiException> { texts.media(sid, 1) }.status)
    }

    /** A server that takes one request whole, says `answer` and hangs up. */
    private fun hangingUp(answer: String, test: (ServerApi) -> Unit) = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { socket ->
        val server = thread {
            socket.accept().use {
                val request = it.getInputStream().bufferedReader()
                var length = 0
                while (true) {
                    val line = request.readLine()
                    if (line.isNullOrEmpty()) break
                    if (line.startsWith("Content-Length:", ignoreCase = true)) length = line.substringAfter(":").trim().toInt()
                }
                repeat(length) { request.read() }
                it.getOutputStream().write(answer.encodeToByteArray())
            }
        }
        test(ServerApi("http://127.0.0.1:${socket.localPort}", MemorySession()))
        server.join()
    }

    @Test
    fun `a text with no answer, or half of one, isn't reported as unsent`() {
        for (answer in listOf("", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{", "HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{")) {
            hangingUp(answer) { api ->
                val lost = assertFails<UnconfirmedException> { api.send(ALICE, "hello", emptyList()) }
                val told = problemText(lost, "https://x")
                assertTrue(told.startsWith("This text may have been sent, even if the history doesn't show it. Sending it again could send it twice. ("), told)
            }
        }
        // Nothing listens here, so nothing left the phone.
        val unreachable = assertFails<UnreachableException> { ServerApi("http://127.0.0.1:1", MemorySession()).send(ALICE, "hello", emptyList()) }
        assertTrue(problemText(unreachable, "https://x").startsWith("Can't reach https://x: "))
    }

    @Test
    fun `reading that the server cuts off is a server out of reach, with nothing left to check`() {
        hangingUp("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\n{") { api ->
            assertTrue(problemText(assertFails<UnreachableException> { api.passkey() }, "https://x").startsWith("Can't reach https://x: "))
        }
    }

    @Test
    fun `a file that can't be read or written on the phone isn't blamed on the server`() {
        assertEquals("No space left on device", problemText(IOException("No space left on device"), "https://x"))
    }

    @Test
    fun `a picture is read whole up to the limit, and one over it is refused, never cut`() {
        fun picture(size: Int) = ByteArray(size) { it.toByte() }
        val limit = MAX_FILES_BYTES.toInt()
        val whole = readPicture(picture(limit).inputStream(), "image/png", emptyList())
        assertArrayEquals(picture(limit), whole.data)
        assertEquals("image/png", whole.contentType)
        assertFails<InputException> { readPicture(picture(limit + 1).inputStream(), "image/png", emptyList()) }
        assertFails<InputException> { readPicture(picture(1).inputStream(), "image/png", listOf(whole)) }
        assertFails<InputException> { readPicture(picture(1).inputStream(), "image/heic", emptyList()) }
        assertFails<InputException> { readPicture(picture(1).inputStream(), null, emptyList()) }
    }

    @Test
    fun `a file far over the limit isn't read to its end`() {
        val endless = object : java.io.InputStream() {
            var read = 0L
            override fun read() = 0.also { read++ }
        }
        assertFails<InputException> { readPicture(endless, "image/png", emptyList()) }
        assertEquals(MAX_FILES_BYTES + 1, endless.read)
    }

    @Test
    fun `a problem is told in the server's or the app's own words`() {
        assertEquals("No.", problemText(ApiException(502, "No."), "https://x"))
        assertEquals("Attach less.", problemText(InputException("Attach less."), "https://x"))
        assertEquals("java.lang.IllegalStateException", problemText(IllegalStateException(), "https://x"))
    }

    @Test
    fun `a sealed text that was changed says so`() {
        Harness.call("setUp")
        val one = Harness.receive(1, ALICE, "pay Bob", "2026-12-01T10:00:00.000Z")
        val two = Harness.receive(2, ALICE, "pay nobody", "2026-12-01T11:00:00.000Z")
        Harness.call("swap", json("from" to one, "to" to two))
        val texts = Phone().approved()
        val e = assertFails<UnopenedException> { texts.load() }
        assertEquals("Something from the server couldn't be opened: it was changed, or it isn't for this account.", problemText(e, "https://x"))
    }
}

class OpenFilesTest {
    private fun file(size: Int) = MediaFile("image/png", ByteArray(size))

    @Test
    fun `open files never take more than the limit, and the ones unseen for longest go first`() = property {
        checkAll(Arb.list(Arb.pair(Arb.int(0..9), Arb.int(0..60)), 0..40), Arb.boolean()) { opened, again ->
            val files = OpenFiles(100)
            // What should be there, the most recently seen last.
            var expected = emptyList<Pair<String, Int>>()
            for ((name, size) in opened) {
                val id = "$name"
                val seen = files.get(id)
                assertEquals(expected.find { it.first == id }?.second, seen?.data?.size)
                val kept = expected.find { it.first == id } ?: (id to size)
                // A second load of the same file can finish after the first.
                if (seen == null || again) files.put(id, file(size))
                expected = expected.filter { it.first != id } + kept
                while (expected.sumOf { it.second } > 100) expected = expected.drop(1)
            }
            for ((id, size) in expected) assertEquals(size, files.get(id)?.data?.size)
        }
    }

    @Test
    fun `a file over the limit isn't kept, and pushes nothing else out`() {
        val files = OpenFiles(100)
        files.put("small", file(100))
        files.put("huge", file(101))
        assertNull(files.get("huge"))
        assertEquals(100, files.get("small")?.data?.size)
    }
}

class ShownTest {
    private fun text(inbound: Boolean, body: String, numMedia: Int) = Text("SM1", inbound, ALICE, ALICE, body, numMedia, "2026-12-01T10:00:00.000Z")

    @Test
    fun `the list shows who wrote last and what`() {
        fun preview(vararg texts: Text) = Conversation(ALICE, texts.toList()).preview
        assertEquals("second", preview(text(false, "first", 0), text(true, "second", 0)))
        assertEquals("You: hi", preview(text(true, "first", 0), text(false, "hi", 1)))
        assertEquals("Picture", preview(text(true, "", 1)))
        assertEquals("You: Picture", preview(text(false, "", 2)))
    }

    @Test
    fun `a saved file is named by its place and kind, never by what the sender wrote`() {
        fun name(type: String) = MediaFile(type, ByteArray(0)).fileName(1)
        assertEquals("attachment-2.pdf", name("application/pdf"))
        assertEquals("attachment-2.jpg", name("image/jpeg"))
        assertEquals("attachment-2", name("application/../../evil.apk"))
    }

    @Test
    fun `a picture is drawn whole within the limit, in its own shape, and never enlarged`() = property {
        checkAll(Arb.int(1..100_000), Arb.int(1..100_000)) { width, height ->
            val (w, h) = shownSize(width, height, 1600)
            assertTrue(w in 1..minOf(width, 1600) && h in 1..minOf(height, 1600), "$w x $h")
            if (width <= 1600 && height <= 1600) {
                assertEquals(width to height, w to h)
            } else {
                assertEquals(1600, maxOf(w, h))
                assertEquals(maxOf(1.0, minOf(width, height) * 1600.0 / maxOf(width, height)), minOf(w, h).toDouble(), 1.0)
            }
        }
    }
}
