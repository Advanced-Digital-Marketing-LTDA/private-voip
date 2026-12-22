package com.adm.privatephone

import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.provider.MediaStore
import androidx.test.uiautomator.By
import com.adm.privatephone.core.Purpose
import com.adm.privatephone.core.SealedBox
import com.adm.privatephone.core.toBase64Url
import com.adm.privatephone.testing.control
import java.io.ByteArrayOutputStream
import java.util.regex.Pattern
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private const val ALICE = "+15551230001"
private const val BOB = "+15551230002"

/** Getting the phone approved, then reading and sending texts, with the key in the emulator's Android Keystore. */
class TextsTest : EmulatorTest() {
    /** A new selector each time: narrowing one, as text() does, changes it for good. */
    private val fields get() = By.clazz("android.widget.EditText")

    /** Words on the screen, as opposed to words being typed. */
    private fun shown(text: String) = By.clazz("android.widget.TextView").text(text)

    private fun signedIn() {
        session.token = text("session", "token")
        launch()
    }

    private fun approved() {
        control(CONTROL, "setUp")
        signedIn()
        find(ready("Check again"))
        control(CONTROL, "approve")
        press("Check again")
        find(By.text("New text"))
    }

    private fun receive(n: Int, from: String, body: String, files: Map<ByteArray, String> = emptyMap(), missing: Int = 0) {
        control(CONTROL, "receive", buildJsonObject {
            put("sid", "SM" + n.toString(16).padStart(32, '0'))
            put("from", from)
            put("body", body)
            put("arrivedAt", "2026-12-01T10:%02d:00.000Z".format(n))
            put("missing", missing)
            putJsonArray("files") {
                files.forEach { (data, type) -> addJsonObject { put("contentType", type); put("data", data.toBase64Url()) } }
            }
        })
    }

    private fun sent(): List<JsonObject> = control(CONTROL, "sent").jsonArray.map { it.jsonObject }

    private fun png() = ByteArrayOutputStream().also {
        Bitmap.createBitmap(64, 64, Bitmap.Config.ARGB_8888).apply { eraseColor(Color.RED) }.compress(Bitmap.CompressFormat.PNG, 100, it)
    }.toByteArray()

    @Test
    fun theWebAppApprovesThePhoneByItsCodeAndItStaysApproved() {
        control(CONTROL, "setUp")
        receive(1, ALICE, "Are you up?")
        signedIn()
        find(By.text("Use recovery key"))
        find(shown(text("approve", "code")))
        press("Check again")
        find(By.textContains("Are you up?")).click()
        find(By.text("Send"))
        find(shown("Are you up?"))
        receive(2, ALICE, "Hello?")
        session.token = text("session", "token")
        launch()
        find(By.textContains("Hello?"))
    }

    @Test
    fun thePhoneKeepsOneKeyInAndroidKeystore() {
        val first = DeviceKey()
        val sealed = SealedBox.seal(first.publicRaw, "for this phone".encodeToByteArray(), Purpose.MESSAGE, ByteArray(0))
        val afterRestart = DeviceKey()
        assertArrayEquals(first.publicRaw, afterRestart.publicRaw)
        assertEquals("for this phone", SealedBox.open(afterRestart, sealed, Purpose.MESSAGE, ByteArray(0)).decodeToString())
    }

    @Test
    fun theRecoveryKeyOpensTheHistoryAndAWrongOneSaysSo() {
        val recoveryKey = text("setUp", "recoveryKey")
        receive(1, ALICE, "Are you up?")
        signedIn()
        find(fields).text = recoveryKey.dropLast(1)
        press("Use recovery key")
        find(By.textStartsWith("That isn't a complete recovery key"))
        find(fields).text = recoveryKey
        press("Use recovery key")
        find(By.textContains("Are you up?"))
    }

    @Test
    fun aReplyIsSentAndShownAndTheBoxIsEmptied() {
        approved()
        receive(1, ALICE, "Are you up?")
        press("Refresh")
        find(By.textContains("Are you up?")).click()
        find(fields).text = "Yes"
        press("Send")
        find(shown("Yes"))
        waitUntilGone(fields.text("Yes"))
        assertEquals(listOf(ALICE to "Yes"), sent().map { it.getValue("to").jsonPrimitive.content to it.getValue("body").jsonPrimitive.content })
        device.pressBack()
        find(By.textContains("You: Yes"))
    }

    @Test
    fun aFirstTextToANewNumberOpensItsConversationAndLeavesNoDraft() {
        approved()
        press("New text")
        find(By.text("Send"))
        device.findObjects(fields)[0].text = "+1 (555) 123-0002"
        device.findObjects(fields)[1].text = "Hello"
        press("Send")
        find(shown(BOB))
        find(shown("Hello"))
        device.pressBack()
        press("New text")
        find(By.text("Send"))
        assertEquals(listOf("", ""), device.findObjects(fields).map { it.text.orEmpty().removePrefix("To").removePrefix("Message") })
    }

    @Test
    fun aRefusedTextSaysWhyAndStaysInTheBox() {
        approved()
        press("New text")
        find(By.text("Send"))
        control(CONTROL, "refuse", buildJsonObject { put("message", "Blocked"); put("code", 30034) })
        device.findObjects(fields)[0].text = "+1 (555) 123-0002"
        device.findObjects(fields)[1].text = "Hello"
        press("Send")
        find(By.textContains("Blocked"))
        // Coming back to the app loads the texts again, and still says what went wrong.
        device.pressHome()
        waitUntilGone(By.text("Send"))
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
        find(ready("Send"))
        find(By.textContains("Blocked"))
        find(fields.text("Hello"))
    }

    @Test
    fun aTextThatMayHaveBeenSentSaysSoUntilItIsSentOrEmptied() {
        val warning = By.textStartsWith("This text may have been sent")
        approved()
        receive(1, ALICE, "Are you up?")
        press("Refresh")
        find(By.textContains("Are you up?")).click()
        find(fields).text = "Yes"
        receive(2, ALICE, "Hello?")
        control(CONTROL, "refuse", buildJsonObject { put("message", "Internal error"); put("status", 500) })
        press("Send")
        find(warning)
        find(shown("Hello?"))
        // Leaving and coming back keeps the text and its warning.
        press("Back")
        find(By.textContains("Hello?")).click()
        find(warning)
        find(fields.text("Yes")).text = ""
        waitUntilGone(warning)
        find(fields).text = "Yes"
        press("Send")
        find(warning)
        control(CONTROL, "accept")
        press("Send")
        find(shown("Yes"))
        waitUntilGone(warning)
    }

    @Test
    fun aSessionThatEndedBeforeAnAttachmentOpensAsksToSignInAgain() {
        approved()
        receive(1, ALICE, "Look", mapOf(png() to "image/png"))
        press("Refresh")
        val conversation = find(By.textContains("Look"))
        find(ready("Refresh"))
        session.token = "ended"
        conversation.click()
        find(By.text("Your session ended. Sign in again."))
        // Coming back to the app asks the server again, and still says why.
        device.pressHome()
        waitUntilGone(By.text("Sign in with a passkey"))
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
        find(ready("Sign in with a passkey"))
        device.waitForIdle()
        find(By.text("Your session ended. Sign in again."))
    }

    @Test
    fun aTextThatArrivedWhileTheAppWasAwayIsThereOnReturn() {
        approved()
        device.pressHome()
        waitUntilGone(By.text("New text"))
        receive(1, BOB, "Call me")
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
        find(By.textContains("Call me"))
    }

    @Test
    fun aSentTextWhoseHistoryDoesNotLoadIsReportedAsSent() {
        approved()
        receive(1, ALICE, "one")
        receive(2, ALICE, "two")
        press("Refresh")
        find(By.textContains("two")).click()
        control(CONTROL, "swap", buildJsonObject {
            put("from", "SM" + "1".padStart(32, '0'))
            put("to", "SM" + "2".padStart(32, '0'))
        })
        find(fields).text = "Yes"
        press("Send")
        find(By.textStartsWith("Sent, but the history couldn't be loaded."))
        waitUntilGone(fields.text("Yes"))
        assertEquals(1, sent().size)
    }

    @Test
    fun textsStayOnScreenWhenTheServerIsOutOfReach() {
        approved()
        receive(1, ALICE, "Are you up?")
        press("Refresh")
        find(By.textContains("Are you up?"))
        control(CONTROL, "stop")
        press("Refresh")
        find(By.textStartsWith("Can't reach"))
        find(By.textContains("Are you up?"))
    }

    @Test
    fun whatWasBeingWrittenSurvivesASessionThatEnded() {
        approved()
        receive(1, ALICE, "Are you up?")
        press("Refresh")
        find(By.textContains("Are you up?")).click()
        find(fields).text = "Yes"
        session.token = "ended"
        press("Send")
        find(By.text("Your session ended. Sign in again."))
        session.token = text("session", "token")
        device.pressHome()
        waitUntilGone(By.text("Sign in with a passkey"))
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
        find(By.textContains("Are you up?")).click()
        find(fields.text("Yes"))
        assertEquals(0, sent().size)
    }

    @Test
    fun signingOutForgetsWhatWasBeingWritten() {
        approved()
        receive(1, ALICE, "Are you up?")
        press("Refresh")
        find(By.textContains("Are you up?")).click()
        find(fields).text = "Yes"
        press("Back")
        press("Sign out")
        find(ready("Sign in with a passkey"))
        session.token = text("session", "token")
        device.pressHome()
        waitUntilGone(By.text("Sign in with a passkey"))
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
        find(By.textContains("Are you up?")).click()
        find(ready("Send"))
        assertEquals("", find(fields).text.orEmpty().removePrefix("Message"))
    }

    @Test
    fun aPictureThatArrivesLaterOpensAfterARefreshAndADamagedOneIsNotBlamedOnTheServer() {
        approved()
        receive(1, ALICE, "", missing = 1)
        receive(2, ALICE, "damaged", mapOf("not a picture".encodeToByteArray() to "image/png"))
        press("Refresh")
        find(By.textContains("damaged")).click()
        find(By.textContains("Twilio still has attachment 1"))
        val damaged = find(By.textStartsWith("Couldn’t open attachment 1.")).text
        assertTrue(damaged, "Can't reach" !in damaged)
        receive(1, ALICE, "", mapOf(png() to "image/png"))
        press("Refresh")
        find(By.desc("Picture 1"))
    }

    @Test
    fun aReceivedPictureOpensAndAnyOtherFileIsSavedAsItCame() {
        approved()
        val document = "%PDF-1.7 test".encodeToByteArray()
        receive(1, ALICE, "", mapOf(png() to "image/png", document to "application/pdf"), missing = 1)
        press("Refresh")
        find(By.textContains("Picture")).click()
        find(By.desc("Picture 1"))
        find(By.textContains("Twilio still has attachment 3"))
        press("Save attachment 2")
        val saved = "/sdcard/Download/attachment-2.pdf"
        device.executeShellCommand("rm -f $saved")
        find(By.pkg(Pattern.compile(".*documentsui")).text(Pattern.compile("(?i)save"))).click()
        find(By.text("Attach pictures"))
        assertTrue(device.wait({ it.executeShellCommand("cat $saved") == "%PDF-1.7 test" }, 10_000))
        device.executeShellCommand("rm -f $saved")
    }

    @Test
    fun aPictureChosenInAndroidsOwnPickerIsSent() {
        approved()
        receive(1, ALICE, "Show me")
        press("Refresh")
        val picture = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, "test.png")
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
        }
        val uri = checkNotNull(context.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, picture))
        try {
            checkNotNull(context.contentResolver.openOutputStream(uri)).use { it.write(png()) }
            find(By.textContains("Show me")).click()
            press("Attach pictures")
            find(By.desc(Pattern.compile("(?i).*(photo|media|image).*(taken|item).*"))).click()
            find(By.text(Pattern.compile("(?i)(add|done).*")).enabled(true)).click()
            find(By.text("1 picture attached"))
            press("Send")
            find(By.desc("Picture 1"))
            assertEquals(1, sent().single().getValue("files").jsonPrimitive.int)
        } finally {
            context.contentResolver.delete(uri, null)
        }
    }
}
