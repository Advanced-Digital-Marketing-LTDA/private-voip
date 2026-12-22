package com.adm.privatephone.core

import java.io.InputStream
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
data class Conversation(val number: String, val texts: List<Text>) {
    /** The last text, as the list of conversations shows it. */
    val preview: String
        get() {
            val last = texts.last()
            val what = if (last.body.isEmpty() && last.numMedia > 0) "Picture" else last.body
            return if (last.inbound) what else "You: $what"
        }
}

/** A file of a text, opened. */
class MediaFile(val contentType: String, val data: ByteArray) {
    /** Plain raster pictures are shown; anything else can only be saved. */
    val isPicture: Boolean get() = contentType in SHOWN_TYPES

    /** The name file n is saved under; the ending comes from this list, never from the sender. */
    fun fileName(n: Int): String = "attachment-${n + 1}" + EXTENSIONS[contentType].orEmpty()

    private companion object {
        val SHOWN_TYPES = setOf(JPEG, PNG, GIF, "image/webp", "image/bmp")
        val EXTENSIONS = mapOf(
            JPEG to ".jpg",
            PNG to ".png",
            GIF to ".gif",
            "image/webp" to ".webp",
            "image/bmp" to ".bmp",
            "video/mp4" to ".mp4",
            "audio/mpeg" to ".mp3",
            "application/pdf" to ".pdf",
            "text/vcard" to ".vcf",
        )
    }
}

class InputException(message: String) : Exception(message)

/** Opened files kept in memory up to a limit in bytes: the ones unseen for longest go first. */
class OpenFiles(private val limitBytes: Long) {
    private val files = LinkedHashMap<String, MediaFile>()
    private var bytes = 0L

    @Synchronized
    fun get(id: String): MediaFile? = files.remove(id)?.also { files[id] = it }

    /** Keeps a file that isn't here yet. */
    @Synchronized
    fun put(id: String, file: MediaFile) {
        if (file.data.size > limitBytes || files.putIfAbsent(id, file) != null) return
        bytes += file.data.size
        val oldest = files.values.iterator()
        while (bytes > limitBytes) {
            bytes -= oldest.next().data.size
            oldest.remove()
        }
    }
}

/** Reads a chosen picture to send with the ones already attached; throws unless they all fit Twilio's limits. */
fun readPicture(stream: InputStream, contentType: String?, attached: List<OutgoingFile>): OutgoingFile {
    // One byte over the limit is enough to be refused, so a huge file is never read whole.
    val picture = OutgoingFile(contentType.orEmpty(), stream.readNBytes(MAX_FILES_BYTES.toInt() + 1))
    checkFiles((attached + picture).map { FileInfo(it.contentType, it.data.size.toLong()) })
    return picture
}

/** The size a picture is drawn at: whole, in its own shape, with no side over the limit, never enlarged. */
fun shownSize(width: Int, height: Int, limit: Int): Pair<Int, Int> {
    val longest = maxOf(width, height)
    if (longest <= limit) return width to height
    fun scaled(side: Int) = maxOf(1, (side.toLong() * limit / longest).toInt())
    return scaled(width) to scaled(height)
}

/** Texts for an approved device: the same steps as the web app's messages.js. */
class Texts(private val api: ServerApi, private val key: AccountKey) {
    private val opened = OpenFiles(MAX_OPEN_BYTES)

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
        val id = "$sid|$n"
        opened.get(id)?.let { return it }
        val box = api.media(sid, n) ?: return null
        val plain = SealedBox.open(key, box, Purpose.MEDIA, id.encodeToByteArray())
        // One byte for the content type's length, the content type, then the file.
        val dataAt = 1 + (plain[0].toInt() and 0xff)
        val file = MediaFile(plain.copyOfRange(1, dataAt).decodeToString(), plain.copyOfRange(dataAt, plain.size))
        opened.put(id, file)
        return file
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
        private const val MAX_OPEN_BYTES = 64L * 1024 * 1024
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
private const val JPEG = "image/jpeg"
private const val PNG = "image/png"
private const val GIF = "image/gif"
private val SENDABLE_TYPES = setOf(JPEG, PNG, GIF)

class FileInfo(val contentType: String?, val size: Long)

/** Throws unless the files fit Twilio's limits for picture messages. */
fun checkFiles(files: List<FileInfo>) {
    if (files.size > MAX_FILES) throw InputException("Attach at most $MAX_FILES pictures.")
    if (files.any { it.contentType !in SENDABLE_TYPES }) throw InputException("Only JPEG, PNG and GIF pictures can be sent.")
    if (files.sumOf { it.size } > MAX_FILES_BYTES) throw InputException("Pictures may be 5 MB in all.")
}
