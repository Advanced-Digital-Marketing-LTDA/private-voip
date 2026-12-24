package com.adm.privatephone.fresh

import android.Manifest
import androidx.test.uiautomator.By
import com.adm.privatephone.ALICE
import com.adm.privatephone.CONTROL
import com.adm.privatephone.EmulatorTest
import com.adm.privatephone.NTFY_APP
import com.adm.privatephone.testing.control
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Test

/**
 * The app as it is right after installing, before Android lets it notify or listen. emulator.sh runs this
 * on its own, since taking a permission back would stop the test. It leaves the phone approved
 * with notifications on, for emulator.sh to push to it while the app isn't running.
 */
class FreshInstallTest : EmulatorTest() {
    @Test
    fun thePhoneIsReadyOnlyOnceAndroidAllowsNotificationsAndTheMicrophone() {
        unrestricted(context.packageName, true)
        unrestricted(NTFY_APP, true)
        approved()
        receive(1, ALICE, "Are you up?")
        press("Settings")
        press("Turn on")
        waitUntilGone(ready("Turn on"))
        find(By.textStartsWith("Android is blocking"))
        press("Notification settings")
        find(By.pkg("com.android.settings"))
        allow(Manifest.permission.POST_NOTIFICATIONS)
        comeBack()
        find(By.textStartsWith("Android doesn’t let this app use the microphone"))
        // A call can ring, but answering it says what's missing, and lets the caller go.
        control(CONTROL, "ringFor", JsonObject(mapOf("seconds" to JsonPrimitive("60"))))
        val caller = control(CONTROL, "callIn", JsonObject(mapOf("from" to JsonPrimitive(ALICE)))).jsonObject.getValue("caller")
        find(By.text("Answer")).click()
        find(By.textStartsWith("Android doesn’t let this app use the microphone. Open Settings"))
        await("the caller's call to end", 15_000) { caller in control(CONTROL, "hungUp").jsonArray }
        press("Close")
        comeBack()
        press("Microphone settings")
        find(By.pkg("com.android.settings"))
        allow(Manifest.permission.RECORD_AUDIO)
        comeBack()
        find(By.textStartsWith("Notifications are on"))
    }
}
