package com.adm.privatephone

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.media.AudioAttributes
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.test.uiautomator.By
import com.adm.privatephone.core.Stage
import com.adm.privatephone.testing.control
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

private fun json(vararg fields: Pair<String, String>) = JsonObject(fields.associate { (k, v) -> k to JsonPrimitive(v) })

/**
 * Stands in for Twilio's side of a call: it asks the real server where the call goes, as Twilio does, and
 * connects only if the server puts it through.
 */
private class StandInTwilio : VoiceService {
    class Leg(val answer: JsonObject, val news: VoiceNews) : VoiceLeg {
        @Volatile var muted = false
        @Volatile var hungUp = false

        override fun mute(on: Boolean) {
            muted = on
        }

        override fun hangUp() {
            hungUp = true
            main.post { news.ended(null) }
        }
    }

    val legs = CopyOnWriteArrayList<Leg>()

    @Volatile var problem: String? = null

    override fun connect(token: String, params: Map<String, String>, news: VoiceNews): VoiceLeg {
        problem?.let { why ->
            main.post { news.ended(why) }
            return Leg(json(), news)
        }
        var answer = json()
        // Android allows no network on the main thread.
        thread { answer = control(CONTROL, "connect", json(*params.toList().toTypedArray())).jsonObject }.join()
        val through = answer["call"] != JsonNull || answer["number"] != JsonNull
        main.post { if (through) news.connected() else news.ended(null) }
        return Leg(answer, news).also(legs::add)
    }

    private companion object {
        val main = Handler(Looper.getMainLooper())
    }
}

/** How soon news of a call must take effect: well before its 60 seconds of ringing end it anyway. */
private const val SOON_MS = 15_000L

private const val PIN = "1234"

/** Calls through the real server and ntfy, on the phone's real screens. */
class CallsTest : EmulatorTest() {
    private val phone get() = context.applicationContext as PhoneApp
    private val twilio = StandInTwilio()

    @Before
    fun readyForCalls() {
        allowAll()
        phone.calls.voice = twilio
        approved()
        turnOn()
        press("Back")
        find(ready("Refresh"))
        control(CONTROL, "ringFor", json("seconds" to "60"))
    }

    @After
    fun endAnyCall() {
        phone.mainExecutor.execute { phone.calls.live.value?.let { phone.calls.end(it.key) } }
        device.wakeUp()
        if (keyguard.isDeviceLocked) unlock()
        if (keyguard.isDeviceSecure) device.executeShellCommand("locksettings clear --old $PIN")
    }

    /** Types the PIN, as a person does. Taking the PIN away first can leave Android asking for one that's gone. */
    private fun unlock() {
        waitUntilGone(By.pkg(context.packageName))
        device.executeShellCommand("wm dismiss-keyguard")
        find(By.pkg("com.android.systemui").text("1"))
        device.executeShellCommand("input text $PIN")
        device.pressEnter()
        await("the phone unlocked") { !keyguard.isKeyguardLocked }
    }

    /** ALICE calls; the call's id and the leg she's on. */
    private fun callIn(): Pair<String, String> {
        val call = control(CONTROL, "callIn", json("from" to ALICE)).jsonObject
        return call.getValue("call").jsonPrimitive.content to call.getValue("caller").jsonPrimitive.content
    }

    private fun hungUp() = control(CONTROL, "hungUp").jsonArray.map { it.jsonPrimitive.content }

    private fun awaitHungUp(caller: String) = await("the caller's call to end", SOON_MS) { caller in hungUp() }

    private val keyguard get() = context.getSystemService(KeyguardManager::class.java)

    /** Locks the phone with a PIN, without which the emulator has no lock screen. */
    private fun lock() {
        leave()
        device.executeShellCommand("locksettings set-pin $PIN")
        device.sleep()
        await("the phone locked") { keyguard.isDeviceLocked }
    }

    /** Whether the phone makes the sound of a ringtone. */
    private fun rings() = context.getSystemService(AudioManager::class.java).activePlaybackConfigurations
        .any { it.audioAttributes.usage == AudioAttributes.USAGE_NOTIFICATION_RINGTONE }

    @Test
    fun aCallRingsOnALockedPhoneWithItsNumberAndIsAnsweredMutedAndHungUp() {
        lock()
        val (id) = callIn()
        find(By.text(ALICE))
        await("the ringtone") { rings() }
        press("Answer")
        find(By.text("On a call"))
        await("quiet") { !rings() }
        val leg = twilio.legs.single()
        assertEquals(id, leg.answer.getValue("call").jsonPrimitive.content)
        assertFalse(leg.muted)
        find(By.text("Mute")).click()
        await("the microphone off") { leg.muted }
        find(By.text("Mute")).click()
        await("the microphone on") { !leg.muted }
        press("Hang up")
        waitUntilGone(By.text("On a call"))
        await("the end of this phone's leg") { leg.hungUp }
        // Nothing of the app shows without unlocking the phone.
        assertTrue(keyguard.isDeviceLocked)
        waitUntilGone(By.pkg(context.packageName))
    }

    @Test
    fun theSpeakerButtonSaysSoWhenThereIsNothingElseToPlayOn() {
        callIn()
        pressInNotification("Answer")
        find(By.text("On a call"))
        // The emulator has a loudspeaker and no earpiece.
        await("the speaker") { phone.calls.onSpeaker.value }
        find(By.text("Speaker")).click()
        find(By.text(context.getString(R.string.sound_stays)))
        assertTrue(phone.calls.onSpeaker.value)
        assertFalse(twilio.legs.single().hungUp)
    }

    @Test
    fun aCallIsAnsweredAndHungUpFromItsNotificationsWhileThePhoneIsInUse() {
        leave()
        repeat(2) { n ->
            callIn()
            find(By.text(ALICE))
            pressInNotification("Answer")
            find(By.text("On a call"))
            leave()
            device.openNotification()
            pressInNotification("Hang up")
            await("the end of call $n", SOON_MS) { twilio.legs[n].hungUp }
            device.pressHome()
        }
    }

    @Test
    fun decliningEndsTheCallForTheCaller() {
        lock()
        val (_, caller) = callIn()
        press("Decline")
        waitUntilGone(By.text("Incoming call"))
        awaitHungUp(caller)
        assertTrue(twilio.legs.isEmpty())
        await("quiet") { !rings() }
    }

    @Test
    fun aDeclineFromTheNotificationThatTheServerNeverGetsSaysSo() {
        leave()
        callIn()
        find(By.text(ALICE))
        control(CONTROL, "hold", json("path" to "/api/calls/decline"))
        pressInNotification("Decline")
        await("the ringing to stop") { phone.calls.live.value == null }
        await("the failure") { phone.calls.live.value?.stage == Stage.FAILED }
        device.openNotification()
        find(By.textStartsWith("The caller may have gone on hearing ringing")).click()
        press("Close")
        await("the notification gone") { notices().none { it.startsWith("The caller") } }
    }

    private fun notices() = context.getSystemService(NotificationManager::class.java).activeNotifications
        .mapNotNull { it.notification.extras.getCharSequence(Notification.EXTRA_TEXT)?.toString() }

    @Test
    fun ringingStopsWhenTheCallerHangsUp() {
        lock()
        val (_, caller) = callIn()
        find(ready("Answer"))
        control(CONTROL, "callerGone", json("caller" to caller))
        waitUntilGone(By.text("Answer"), SOON_MS)
    }

    @Test
    fun ringingStopsWhenAnotherDeviceAnswers() {
        lock()
        val (id) = callIn()
        find(ready("Answer"))
        control(CONTROL, "connect", json("call" to id))
        waitUntilGone(By.text("Answer"), SOON_MS)
    }

    @Test
    fun answeringTooLateSaysSoAndLeavesTheCallToWhoeverHasIt() {
        lock()
        val (id, caller) = callIn()
        find(ready("Answer"))
        // This phone doesn't hear in time that a browser took the call, which is still connecting there.
        control(CONTROL, "forgetAddresses")
        control(CONTROL, "connect", json("call" to id, "silent" to "yes"))
        press("Answer")
        find(By.textStartsWith("Another device answered first"))
        SystemClock.sleep(2_000)
        assertFalse(caller in hungUp())
    }

    @Test
    fun aCallRingsForTheTimeInTheSettingsEvenIfNoPushEndsIt() {
        press("Settings")
        find(By.text("60")).text = "61"
        press("Save ring time")
        find(By.textStartsWith("The ring time must be"))
        find(By.text("61")).text = "15"
        press("Save ring time")
        find(By.textStartsWith("Incoming calls ring for 15 seconds"))
        lock()
        val start = SystemClock.uptimeMillis()
        callIn()
        find(ready("Answer"))
        control(CONTROL, "forgetAddresses")
        waitUntilGone(By.text("Answer"))
        val rang = SystemClock.uptimeMillis() - start
        assertTrue("rang for $rang ms", rang in 13_000..22_000)
    }

    @Test
    fun aCallRingsWithoutItsNumberWhenTheServerCannotSayWhoIsCalling() {
        lock()
        val id = "A".repeat(22)
        control(CONTROL, "stop")
        try {
            control(CONTROL, "push", json("kind" to "call", "call" to id))
            find(ready("Answer"))
            find(By.textStartsWith("Can't reach"))
            control(CONTROL, "push", json("kind" to "call-over", "call" to id))
            waitUntilGone(By.text("Answer"), SOON_MS)
        } finally {
            control(CONTROL, "start")
        }
    }

    @Test
    fun aCallThatCannotConnectSaysWhyAndEndsForTheCaller() {
        twilio.problem = "Twilio: Access Token expired (20104)"
        lock()
        val (_, caller) = callIn()
        press("Answer")
        find(By.text("Twilio: Access Token expired (20104)"))
        awaitHungUp(caller)
        press("Close")
        waitUntilGone(By.text("Close"))
    }

    @Test
    fun aDroppedConnectionShowsUntilItIsBack() {
        callIn()
        pressInNotification("Answer")
        find(By.text("On a call"))
        val news = twilio.legs.single().news
        phone.mainExecutor.execute { news.trouble("The connection dropped") }
        find(By.text("The connection dropped"))
        phone.mainExecutor.execute { news.trouble(null) }
        waitUntilGone(By.text("The connection dropped"))
        find(By.text("On a call"))
    }

    @Test
    fun aSecondCallLeavesTheFirstOneAlone() {
        leave()
        callIn()
        pressInNotification("Answer")
        find(By.text("On a call"))
        val (second) = callIn()
        // The second call's own end reaches the phone too, and then a text, which shows that both have.
        control(CONTROL, "connect", json("call" to second))
        control(CONTROL, "push", json("kind" to "text"))
        val manager = context.getSystemService(NotificationManager::class.java)
        await("the text") { manager.activeNotifications.any { it.notification.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString() == "New text" } }
        find(By.text("On a call"))
        assertFalse(twilio.legs.single().hungUp)
    }

    @Test
    fun aTypedNumberIsCalled() {
        press("New call")
        find(By.clazz("android.widget.EditText")).text = "555"
        press("Call")
        find(By.textStartsWith("Enter the number with its country code"))
        find(By.clazz("android.widget.EditText")).text = "+1 (555) 123-0001"
        press("Call")
        find(By.text("On a call"))
        find(By.text(ALICE))
        assertEquals(ALICE, twilio.legs.single().answer.getValue("number").jsonPrimitive.content)
        press("Hang up")
        find(ready("Refresh"))
    }

    @Test
    fun whatIsPressedWhileACallConnectsStillCounts() {
        control(CONTROL, "hold", json("path" to "/api/voice/token"))
        press("New call")
        find(By.clazz("android.widget.EditText")).text = ALICE
        press("Call")
        find(By.text("Connecting…"))
        press("Hang up")
        waitUntilGone(By.text("Connecting…"))
        control(CONTROL, "release")
        SystemClock.sleep(3_000)
        assertTrue(twilio.legs.isEmpty())

        control(CONTROL, "hold", json("path" to "/api/voice/token"))
        press("New call")
        find(By.clazz("android.widget.EditText")).text = ALICE
        press("Call")
        find(By.text("Mute")).click()
        await("the mute button") { phone.calls.muted.value }
        control(CONTROL, "release")
        find(By.text("On a call"))
        await("the microphone off") { twilio.legs.single().muted }
    }
}
