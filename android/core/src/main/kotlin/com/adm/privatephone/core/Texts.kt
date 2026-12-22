package com.adm.privatephone.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** One opened text. Held in memory only, never written to the phone's storage or log. */
data class Text(
    val sid: String,
    val inbound: Boolean,
    val from: String,
    val to: String,
    val body: String,
    val numMedia: Int,
    /** ISO 8601 in UTC with milliseconds, so it sorts as text. */
    val arrivedAt: String,
) {
    val otherNumber: String get() = if (inbound) from else to
}

/** Texts with one other number, oldest first. */
data class Conversation(val number: String, val texts: List<Text>)

/** A file of a text, opened. */
class MediaFile(val contentType: String, val data: ByteArray) {
    /** Plain raster pictures are shown; anything else can only be saved. */
    val isPicture: Boolean get() = contentType in SHOWN_TYPES

    private companion object {
        val SHOWN_TYPES = setOf("image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp")
    }
}

class InputException(message: String) : Exception(message)

/** Texts for an approved device: the same steps as the web app's messages.js. */
class Texts(private val api: ServerApi, private val key: AccountKey) {

    /** Every stored text, as conversations: the latest first. */
    fun load(): List<Conversation> {
        val texts = ArrayList<Text>()
        var before: String? = null
        do {
            val page = api.messages(before)
            page.texts.mapTo(texts, ::open)
            val last = page.texts.lastOrNull()?.sid
            // Asking again from the same place would never end.
            check(!page.more || (last != null && last != before)) { "the server promised more texts but sent none" }
            before = last
        } while (page.more)
        return conversations(texts)
    }

    /** File n of a text; null while the server is still fetching it from Twilio. */
    fun media(sid: String, n: Int): MediaFile? {
        val box = api.media(sid, n) ?: return null
        val plain = SealedBox.open(key, box, Purpose.MEDIA, "$sid|$n".encodeToByteArray())
        // One byte for the content type's length, the content type, then the file.
        val dataAt = 1 + (plain[0].toInt() and 0xff)
        return MediaFile(plain.copyOfRange(1, dataAt).decodeToString(), plain.copyOfRange(dataAt, plain.size))
    }

    /** Sends a text and returns the number it went to, in E.164 form. */
    fun send(to: String, body: String, files: List<OutgoingFile>): String {
        val number = normalizeNumber(to)
        if (body.codePointCount(0, body.length) > MAX_BODY_CHARS || (files.isEmpty() && body.isBlank())) {
            throw InputException("The message must have 1 to $MAX_BODY_CHARS characters, or a picture.")
        }
        checkFiles(files.map { FileInfo(it.contentType, it.data.size.toLong()) })
        api.send(number, body, files)
        return number
    }

    private fun open(sealed: SealedText): Text {
        val plain = SealedBox.open(key, sealed.sealed, Purpose.MESSAGE, "${sealed.sid}|${sealed.direction}".encodeToByteArray())
        val t = Json.parseToJsonElement(plain.decodeToString()).jsonObject
        fun text(name: String) = t.getValue(name).jsonPrimitive.content
        check(t.getValue("v").jsonPrimitive.int == 1 && text("sid") == sealed.sid) { "Text ${sealed.sid} doesn't match what the server listed." }
        return Text(
            sid = sealed.sid,
            inbound = sealed.direction == "inbound",
            from = text("from"),
            to = text("to"),
            body = text("body"),
            numMedia = t.getValue("numMedia").jsonPrimitive.int,
            arrivedAt = sealed.arrivedAt,
        )
    }

    companion object {
        const val MAX_BODY_CHARS = 1600
    }
}

fun conversations(texts: List<Text>): List<Conversation> {
    val order = compareBy(Text::arrivedAt, Text::sid)
    return texts.groupBy(Text::otherNumber)
        .map { (number, list) -> Conversation(number, list.sortedWith(order)) }
        .sortedWith(compareByDescending(order) { it.texts.last() })
}

private val E164 = Regex("""\+[1-9]\d{6,14}""")
private val NUMBER_PUNCTUATION = Regex("""[\s().-]""")

/** A number as typed, such as "+1 (555) 123-4567", in E.164 form. */
fun normalizeNumber(typed: String): String {
    val number = typed.replace(NUMBER_PUNCTUATION, "")
    if (!E164.matches(number)) throw InputException("Enter the number with its country code, such as +15551234567.")
    return number
}

const val MAX_FILES = 10
const val MAX_FILES_BYTES = 5L * 1024 * 1024
private val SENDABLE_TYPES = setOf("image/jpeg", "image/png", "image/gif")

class FileInfo(val contentType: String?, val size: Long)

/** Throws unless the files fit Twilio's limits for picture messages. */
fun checkFiles(files: List<FileInfo>) {
    if (files.size > MAX_FILES) throw InputException("Attach at most $MAX_FILES pictures.")
    if (files.any { it.contentType !in SENDABLE_TYPES }) throw InputException("Only JPEG, PNG and GIF pictures can be sent.")
    if (files.sumOf { it.size } > MAX_FILES_BYTES) throw InputException("Pictures may be 5 MB in all.")
}
