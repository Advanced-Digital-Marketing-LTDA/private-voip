package com.adm.privatephone.fresh

import androidx.test.uiautomator.By
import com.adm.privatephone.ALICE
import com.adm.privatephone.EmulatorTest
import com.adm.privatephone.NTFY_APP
import org.junit.Test

/**
 * The app as it is right after installing, before Android lets it notify. emulator.sh runs this on
 * its own, since taking that permission back would stop the test. It leaves the phone approved
 * with notifications on, for emulator.sh to push to it while the app isn't running.
 */
class FreshInstallTest : EmulatorTest() {
    @Test
    fun notificationsAreReadyOnlyOnceAndroidAllowsThem() {
        unrestricted(context.packageName, true)
        unrestricted(NTFY_APP, true)
        approved()
        receive(1, ALICE, "Are you up?")
        press("Notifications")
        press("Turn on")
        waitUntilGone(ready("Turn on"))
        find(By.textStartsWith("Android is blocking"))
        press("Notification settings")
        find(By.pkg("com.android.settings"))
        allowNotifications()
        comeBack()
        find(By.textStartsWith("Notifications are on"))
    }
}
