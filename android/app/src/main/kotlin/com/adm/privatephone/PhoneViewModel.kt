package com.adm.privatephone

import android.app.Activity
import android.app.Application
import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import android.util.Size
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.adm.privatephone.core.ApiException
import com.adm.privatephone.core.InputException
import com.adm.privatephone.core.MediaFile
import com.adm.privatephone.core.Need
import com.adm.privatephone.core.OutgoingFile
import com.adm.privatephone.core.Place
import com.adm.privatephone.core.Start
import com.adm.privatephone.core.UnconfirmedException
import com.adm.privatephone.core.lockedPlace
import com.adm.privatephone.core.missing
import com.adm.privatephone.core.normalizeNumber
import com.adm.privatephone.core.passkeyProblem
import com.adm.privatephone.core.problemText
import com.adm.privatephone.core.readPicture
import com.adm.privatephone.core.ringSeconds
import com.adm.privatephone.core.shownSize
import java.nio.ByteBuffer
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.unifiedpush.android.connector.UnifiedPush

/** A text being written, in memory only. `to` is typed only for a new conversation. */
class Draft {
    var to by mutableStateOf("")
    var body by mutableStateOf("")
        private set
    var files by mutableStateOf(emptyList<OutgoingFile>())
        private set

    /** Chosen pictures are still being read, so the text isn't ready to send. */
    var attaching by mutableStateOf(false)

    /** Why this text may have been sent already. It stays until the text is sent or emptied. */
    var unconfirmed by mutableStateOf<String?>(null)

    /** Takes what was typed or attached; an emptied draft starts over as a new text. */
    fun write(body: String = this.body, files: List<OutgoingFile> = this.files) {
        this.body = body
        this.files = files
        if (body.isEmpty() && files.isEmpty()) unconfirmed = null
    }
}

/** What an attachment's place in a conversation shows. */
sealed interface Attachment {
    data object Opening : Attachment
    data object NotStoredYet : Attachment
    class Picture(val bitmap: Bitmap) : Attachment
    class Other(val file: MediaFile) : Attachment
    class Failed(val problem: String) : Attachment
}

class PhoneViewModel(app: Application) : AndroidViewModel(app) {
    private val phone = getApplication<PhoneApp>()
    private val api = phone.api
    private val account = phone.account
    private val drafts = mutableMapOf<String, Draft>()

    /** Null until the server has said where this phone stands. */
    var place by mutableStateOf<Place?>(null)
        private set

    /** The number of the conversation on screen, NEW for one being started, or null for the list. */
    var open by mutableStateOf<String?>(null)
        private set

    /** Why the last thing the person did failed. Only their next action clears it. */
    var problem by mutableStateOf<String?>(null)
        private set

    /** Why this phone's place or its texts couldn't be loaded. */
    var loadProblem by mutableStateOf<String?>(null)
        private set
    var working by mutableStateOf(false)
        private set

    /** Whether the server is unlocked and its phone app is on its way back. */
    var starting by mutableStateOf(false)
        private set

    /** Whether the settings are open. */
    var settingsOpen by mutableStateOf(false)
        private set

    /** What this phone still needs before notifications work. */
    var missing by mutableStateOf(emptyList<Need>())
        private set

    /** What went wrong with notifications, if anything did. */
    var pushProblem by mutableStateOf<String?>(null)
        private set

    /** Whether the screen for a new call is open, and the number typed there. */
    var dialing by mutableStateOf(false)
        private set
    var dialed by mutableStateOf("")

    /** How many seconds a call rings, as the server has it (null until it said so) and as typed. */
    var ringSeconds by mutableStateOf<Int?>(null)
        private set
    var typedRingSeconds by mutableStateOf("")

    init {
        viewModelScope.launch { phone.pushStatus.collect { check() } }
    }

    /** The draft waiting for the person to choose pictures. Null if Android stopped the app meanwhile. */
    var picking: Draft? = null

    /** The file waiting for the person to choose where it's saved. Null as above. */
    var saving: MediaFile? = null

    /** The text being written to one number. */
    fun draft(number: String): Draft = drafts.getOrPut(number, ::Draft)

    /** Moves to a conversation or the list, leaving any problem of the last one behind. */
    fun show(number: String?) {
        open = number
        problem = null
    }

    fun showSettings(open: Boolean) {
        settingsOpen = open
        problem = null
        if (open) act { ringTimeIs(io { api.ringSeconds() }) }
    }

    fun saveRingTime() = step {
        problem = null
        val seconds = ringSeconds(typedRingSeconds)
        io { api.saveRingSeconds(seconds) }
        ringTimeIs(seconds)
    }

    private fun ringTimeIs(seconds: Int) {
        ringSeconds = seconds
        typedRingSeconds = seconds.toString()
    }

    fun showNewCall(open: Boolean) {
        dialing = open
        problem = null
    }

    /** Calls the typed number. The call has a screen of its own, which also says what goes wrong with it. */
    fun call() = act {
        problem = null
        if (!phone.calls.place(normalizeNumber(dialed))) throw InputException("There’s a call on already.")
        phone.startActivity(CallActivity.open(phone))
        showNewCall(false)
        dialed = ""
    }

    /** Looks again at what notifications need: Android's settings can change while the app is away. */
    fun check() {
        val facts = phone.pushFacts()
        missing = missing(facts)
        pushProblem = facts.status.problem
    }

    /** Asks the ntfy app for a new address, with new keys; its answer goes to PushReceiver. */
    fun turnOnNotifications(activity: Activity) = act {
        problem = null
        phone.inTurn {
            asked()
            UnifiedPush.unregister(phone)
        }
        UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { chosen ->
            act { phone.inTurn { if (chosen) UnifiedPush.register(phone) else noDistributor() } }
        }
    }

    /** Shows what just came in, once any step that's running is done. */
    fun arrived() {
        viewModelScope.launch {
            snapshotFlow { working }.first { !it }
            returned()
        }
    }

    fun refresh() = step {
        problem = null
        load()
    }

    /** Refreshes when the app comes back on screen, without hiding what went wrong while it was away. */
    fun returned() {
        check()
        step { load() }
    }

    /** Asks the server where this phone stands and for any new texts. What was on screen stays if that fails. */
    private suspend fun load() {
        loadProblem = null
        val now = place
        try {
            place = io { if (now is Place.History) now.reload() else account.place(from = now) }
            // The server forgets addresses that stop working, so it's told again whenever it may not know this one.
            if (place is Place.History && (now !is Place.History || !phone.pushStatus.value.on)) io { renewAddress() }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            loadProblem = explain(e)
        }
    }

    private fun renewAddress() {
        if (UnifiedPush.getAckDistributor(phone) != null) UnifiedPush.register(phone)
    }

    /** Signs in with a passkey; `activity` is where the passkey app shows its own screen. */
    fun signIn(activity: Activity) = step {
        problem = null
        val answer = askPasskey(activity, io { api.loginOptions() }) ?: return@step
        io { api.login(answer) }
        // Signed in from here on, even if the next request fails.
        place = null
        load()
    }

    /** The passkey's answer to the server's question; null, with the problem told, if something else came back. */
    private suspend fun askPasskey(activity: Activity, options: String): String? {
        val request = GetCredentialRequest(listOf(GetPublicKeyCredentialOption(options)))
        val answer = CredentialManager.create(activity).getCredential(activity, request).credential
        if (answer is PublicKeyCredential) return answer.authenticationResponseJson
        problem = "The passkey app answered with ${answer.type}, not a passkey."
        return null
    }

    fun unlock(activity: Activity, passphrase: String) = startServer(activity) { api.unlock(passphrase, it) }

    fun startApp(activity: Activity) = startServer(activity) { api.startApp(it) }

    /** Asks for the passkey, sends its answer with `request` and waits until the phone app is back. */
    private fun startServer(activity: Activity, request: (answer: String) -> Boolean) = step {
        problem = null
        loadProblem = null
        val isStarting = try {
            val answer = askPasskey(activity, io { api.unlockOptions() }) ?: return@step
            io { request(answer) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            problem = explain(e)
            // The volume can be open although the step failed, when only the start was refused or the answer was lost,
            // and another device may have brought the app back, which leaves no problem to tell.
            load()
            if (place !is Place.Locked) problem = null
            return@step
        }
        if (isStarting) waitForApp() else load()
    }

    private suspend fun waitForApp() {
        starting = true
        // Whatever ends the wait, the volume is open now and needs no passphrase.
        place = Place.Locked(open = true)
        var why: Exception? = null
        try {
            val end = SystemClock.elapsedRealtime() + START_LIMIT_MS
            while (SystemClock.elapsedRealtime() < end) {
                when (val start = io { account.start() }) {
                    is Start.Done -> return load()
                    is Start.Waiting -> why = start.why
                }
                delay(START_POLL_MS)
            }
            val lastAnswer = why?.let { " Last answer: ${problemText(it, BuildConfig.APP_ORIGIN)}" }.orEmpty()
            problem = "The phone app hasn’t started within 10 minutes. Look at its deployment log in Coolify.$lastAnswer"
        } finally {
            starting = false
        }
    }

    fun recover(waiting: Place.Waiting, typed: String) = step {
        problem = null
        io { account.recover(waiting, typed) }
        // Approved from here on, even if the next request fails.
        place = null
        load()
    }

    fun signOut() = step {
        problem = null
        val from = place
        phone.inTurn {
            try {
                signOut(from)
            } finally {
                // The server may have ended the session already; the phone is signed out all the same.
                if (!api.hasSession) UnifiedPush.unregister(phone)
            }
        }
        signedOut(ended = false)
        drafts.clear()
    }

    /** Sends the draft; `number` is the open conversation, or NEW. */
    fun send(history: Place.History, number: String) = step {
        problem = null
        val draft = draft(number)
        val to = if (number == NEW) normalizeNumber(draft.to) else number
        try {
            io { history.texts.send(to, draft.body, draft.files) }
        } catch (e: UnconfirmedException) {
            // The history shows the text if the server stored it.
            draft.unconfirmed = explain(e)
            load()
            return@step
        }
        drafts.remove(number)
        // Another conversation may have been opened meanwhile.
        if (open == number) open = to
        load()
        // The text is on its way: a failed reload must not read as a text that wasn't sent.
        loadProblem = loadProblem?.let { "Sent, but the history couldn't be loaded. $it" }
    }

    /** Adds the chosen pictures to a draft: all of them, or none and the reason. */
    fun attach(uris: List<Uri>) = act {
        val draft = picking
        picking = null
        // Nothing was chosen.
        if (uris.isEmpty()) return@act
        problem = null
        if (draft == null) throw StorageException("The pictures weren't attached. Choose them again.")
        draft.attaching = true
        try {
            draft.write(files = io { uris.fold(draft.files) { files, uri -> files + read(uri, files) } })
        } finally {
            draft.attaching = false
        }
    }

    private fun read(uri: Uri, attached: List<OutgoingFile>): OutgoingFile {
        val resolver = phone.contentResolver
        val stream = resolver.openInputStream(uri) ?: throw StorageException("A picture couldn't be opened.")
        return stream.use { readPicture(it, resolver.getType(uri), attached) }
    }

    /** Writes the file that was waiting to the place the person chose. */
    fun save(uri: Uri?) = act {
        val file = saving
        saving = null
        // No place was chosen.
        if (uri == null) return@act
        problem = null
        if (file == null) throw StorageException("The attachment wasn't saved. Save it again.")
        io {
            val stream = phone.contentResolver.openOutputStream(uri, "wt")
                ?: throw StorageException("The attachment couldn't be saved there.")
            stream.use { it.write(file.data) }
        }
    }

    /** Opens file n of a text for the screen. */
    suspend fun attachment(history: Place.History, sid: String, n: Int): Attachment = try {
        io {
            val file = history.texts.media(sid, n)
            when {
                file == null -> Attachment.NotStoredYet
                file.isPicture -> Attachment.Picture(decode(file))
                else -> Attachment.Other(file)
            }
        }
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        // No problem to tell means that the sign-in or unlock screen has taken this one's place.
        Attachment.Failed(explain(e).orEmpty())
    }

    private fun decode(file: MediaFile): Bitmap =
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(file.data))) { decoder, info, _ ->
            val (width, height) = shownSize(info.size.width, info.size.height, MAX_PICTURE_SIDE)
            if (Size(width, height) != info.size) decoder.setTargetSize(width, height)
        }

    private fun signedOut(ended: Boolean) {
        place = Place.SignedOut(ended)
        open = null
        settingsOpen = false
        dialing = false
        picking = null
        saving = null
    }

    /** Runs one step at a time. */
    private fun step(action: suspend () -> Unit) {
        if (working) return
        working = true
        act {
            try {
                action()
            } finally {
                working = false
            }
        }
    }

    /** Runs an action and says on screen what went wrong. */
    private fun act(action: suspend () -> Unit) {
        viewModelScope.launch {
            try {
                action()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                problem = explain(e)
            }
        }
    }

    /** What the screen says; null when it's the sign-in or the unlock screen, which says what happened. */
    private fun explain(e: Exception): String? {
        Log.e(TAG, "Something failed", e)
        // With a session still there, it's a late answer to a request from before this one began.
        if (e is ApiException && e.status == UNAUTHORIZED && !api.hasSession && place is Place.SignedIn) {
            // What was being written stays for when this phone is signed in again.
            signedOut(ended = true)
            return null
        }
        lockedPlace(e)?.let {
            place = it
            return null
        }
        return when (e) {
            is NoCredentialException -> "No passkey app on this phone offered a passkey for ${BuildConfig.APP_ORIGIN}. (${e.errorMessage ?: e.type})"
            is GetCredentialException -> passkeyProblem(e.errorMessage?.toString(), e.type)
            else -> problemText(e, BuildConfig.APP_ORIGIN)
        }
    }

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    companion object {
        /** Stands for the number of a conversation that hasn't started. */
        const val NEW = ""
        private const val TAG = "PrivatePhone"
        private const val UNAUTHORIZED = 401
        private const val MAX_PICTURE_SIDE = 1600
        private const val START_POLL_MS = 3_000L
        private const val START_LIMIT_MS = 600_000L
    }
}
