package com.adm.privatephone

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.os.SystemClock
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Until
import com.adm.privatephone.testing.control
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Before
import org.junit.Test
import org.unifiedpush.android.connector.UnifiedPush

/**
 * Pushes from the real server, through the real ntfy and a stand-in for the ntfy app, to what the
 * phone shows for them.
 */
class NotificationsTest : EmulatorTest() {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private val notWorking = By.textStartsWith("Notifications aren’t working yet")
    private val on = By.textStartsWith("Notifications are on")
    private val appRestricted = By.textStartsWith("Android may stop this app")
    private val ntfyRestricted = By.textStartsWith("Android may stop the ntfy app")

    @Before
    fun allowEverything() {
        allowNotifications()
        unrestricted(context.packageName, true)
        unrestricted(NTFY_APP, true)
        ntfyApp("--ez offline false --ez installed true")
        manager.cancelAll()
    }

    /** Tells the stand-in for the ntfy app how to behave; DistributorService lists what it understands. */
    private fun ntfyApp(extras: String) {
        device.executeShellCommand("am start-foreground-service -n $NTFY_APP/.DistributorService $extras")
    }

    private fun turnOn() {
        press("Notifications")
        press("Turn on")
        find(on)
    }

    private fun leave() {
        device.pressHome()
        waitUntilGone(By.pkg(context.packageName))
    }

    private fun push(kind: String) = control(CONTROL, "push", buildJsonObject { put("kind", kind) })

    private fun awaitSubscriptions(count: Int) = await("$count subscriptions") {
        control(CONTROL, "subscriptions").jsonArray.size == count
    }

    private fun await(what: String, reached: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + 30_000
        while (!reached()) {
            check(SystemClock.uptimeMillis() < end) { "never saw $what" }
            SystemClock.sleep(100)
        }
    }

    /** This app's notifications, without the summary Android adds when it groups them. */
    private fun shown() = manager.activeNotifications.map { it.notification }.filter { it.flags and Notification.FLAG_GROUP_SUMMARY == 0 }

    /** Waits for as many notifications as given, and answers with all the words in them. */
    private fun notifications(count: Int): List<String> {
        await("$count notifications") { shown().size == count }
        val words = listOf(
            Notification.EXTRA_TITLE, Notification.EXTRA_TEXT, Notification.EXTRA_SUB_TEXT, Notification.EXTRA_BIG_TEXT, Notification.EXTRA_INFO_TEXT,
        )
        return shown().flatMap { notice -> words.mapNotNull { notice.extras.getCharSequence(it)?.toString() } }
    }

    @Test
    fun aTextNotifiesWithNothingElseAndTappingShowsIt() {
        approved()
        find(notWorking)
        turnOn()
        press("Back")
        find(ready("Refresh"))
        waitUntilGone(notWorking)
        leave()
        receive(1, ALICE, "Are you up?")
        push("text")
        assertEquals(listOf("New text"), notifications(1))
        device.openNotification()
        find(By.text("New text")).click()
        find(By.textContains("Are you up?"))
    }

    @Test
    fun aCallNotifiesWithNothingElseForAsLongAsItRings() {
        approved()
        turnOn()
        leave()
        push("call")
        assertEquals(listOf("Incoming call"), notifications(1))
        assertEquals(30_000, shown().single().timeoutAfter)
    }

    @Test
    fun openingTheAppClearsItsNotifications() {
        approved()
        turnOn()
        leave()
        push("text")
        notifications(1)
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
        notifications(0)
    }

    @Test
    fun aTextThatArrivesWhileTheAppIsOpenShowsWithoutRefreshing() {
        approved()
        turnOn()
        press("Back")
        find(ready("Refresh"))
        receive(1, ALICE, "Are you up?")
        push("text")
        find(By.textContains("Are you up?"))
    }

    @Test
    fun everythingThatKeepsNotificationsAwayIsNamedUntilItIsFixed() {
        approved()
        turnOn()
        unrestricted(context.packageName, false)
        unrestricted(NTFY_APP, false)
        // A blocked kind of notification, as a person can make one in Android's settings.
        manager.createNotificationChannel(NotificationChannel("blocked", "Blocked", NotificationManager.IMPORTANCE_NONE))
        try {
            comeBack()
            find(By.textStartsWith("Android is blocking"))
            find(appRestricted)
            find(ntfyRestricted)
        } finally {
            manager.deleteNotificationChannel("blocked")
        }
        press("The ntfy app’s settings")
        find(By.pkg("com.android.settings").text("Test push"))
        unrestricted(context.packageName, true)
        comeBack()
        find(ntfyRestricted)
        waitUntilGone(appRestricted)
        unrestricted(NTFY_APP, true)
        comeBack()
        find(on)
    }

    @Test
    fun anAddressTheServerLostIsGivenAgainWhenTheAppStarts() {
        approved()
        turnOn()
        control(CONTROL, "forgetAddresses")
        launch()
        awaitSubscriptions(1)
        push("text")
        notifications(1)
    }

    @Test
    fun anAddressThatCouldNotReachTheServerIsGivenAgainWhenItCan() {
        approved()
        press("Notifications")
        find(ready("Turn on"))
        control(CONTROL, "stop")
        press("Turn on")
        find(By.textStartsWith("Can't reach"))
        control(CONTROL, "start")
        comeBack()
        find(on)
        awaitSubscriptions(1)
    }

    @Test
    fun whenTheNtfyAppRefusesOrIsMissingTheScreenSaysSo() {
        approved()
        press("Notifications")
        ntfyApp("--ez offline true")
        press("Turn on")
        find(By.textStartsWith("The ntfy app has no network connection"))
        ntfyApp("--ez offline false --ez installed false")
        await("no ntfy app") { UnifiedPush.getDistributors(context).isEmpty() }
        press("Turn on")
        find(By.textStartsWith("No app was chosen"))
        ntfyApp("--ez installed true")
        await("the ntfy app") { UnifiedPush.getDistributors(context).isNotEmpty() }
        press("Turn on")
        find(on)
    }

    @Test
    fun aDropByTheNtfyAppReachesTheServerAndTurningOnAgainWorks() {
        approved()
        turnOn()
        awaitSubscriptions(1)
        ntfyApp("--ez drop true")
        find(By.textStartsWith("The ntfy app stopped"))
        awaitSubscriptions(0)
        assertEquals(listOf("Notifications stopped"), notifications(1))
        press("Turn on")
        find(on)
        notifications(0)
        push("text")
        assertEquals(listOf("New text"), notifications(1))
    }

    @Test
    fun whenPushesStopWhileTheAppIsAwayANotificationSaysSoOnceAndTappingItLeadsToTheFix() {
        approved()
        turnOn()
        press("Back")
        find(ready("Refresh"))
        leave()
        ntfyApp("--ez drop true")
        assertEquals(listOf("Notifications stopped"), notifications(1))
        device.openNotification()
        find(By.text("Notifications stopped")).click()
        find(notWorking)
        notifications(0)
        turnOn()
        leave()
        push("text")
        assertEquals(listOf("New text"), notifications(1))
    }

    @Test
    fun aPushThisPhoneCannotReadSaysSoUntilTurningOnMakesNewKeys() {
        val unreadable = By.textStartsWith("Something arrived that this phone couldn't read")
        approved()
        turnOn()
        control(CONTROL, "pushUnreadable")
        find(unreadable)
        awaitSubscriptions(0)
        // Coming back to the app doesn't take the problem away.
        comeBack()
        find(unreadable)
        assertFalse(device.wait(Until.gone(unreadable), 5_000))
        press("Turn on")
        find(on)
        push("call")
        assertEquals(listOf("Incoming call"), notifications(1))
    }

    @Test
    fun aPushThisAppDoesNotUnderstandSaysSoAndLaterOnesStillNotify() {
        approved()
        turnOn()
        control(CONTROL, "pushUnknown")
        find(By.textStartsWith("Something arrived that this app doesn't understand"))
        find(on)
        awaitSubscriptions(1)
        leave()
        push("text")
        assertEquals(listOf("New text"), notifications(1))
    }

    @Test
    fun signingOutEndsThePushesOnTheServer() {
        approved()
        turnOn()
        press("Back")
        press("Sign out")
        find(By.text("Sign in with a passkey"))
        awaitSubscriptions(0)
    }

    @Test
    fun signingOutOfASessionThatAlreadyEndedStillEndsThePushesOnThePhone() {
        approved()
        turnOn()
        press("Back")
        val address = control(CONTROL, "subscriptions").jsonArray.single().jsonObject.getValue("endpoint")
        control(CONTROL, "endSessions")
        press("Sign out")
        find(By.text("Your session ended. Sign in again."))
        push("text")
        // The server still pushes to that address and ntfy has it, so only the phone can have ended it.
        assertEquals(1, control(CONTROL, "kept", buildJsonObject { put("endpoint", address) }).jsonArray.size)
        SystemClock.sleep(5_000)
        assertEquals(emptyList<String>(), notifications(0))
    }
}
