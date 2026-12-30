package com.adm.privatephone

import androidx.test.uiautomator.By
import com.adm.privatephone.testing.SoftPasskey
import com.adm.privatephone.testing.control
import java.util.regex.Pattern
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Test

private const val PASSPHRASE = "correct horse battery staple"

/** The app after the server restarted, against the real unlock service. */
class UnlockTest : EmulatorTest() {
    private val passphrase = By.clazz("android.widget.EditText")

    private fun lock(refusals: Int = 0) = control(CONTROL, "lock", buildJsonObject {
        put("passphrase", PASSPHRASE)
        put("refusals", refusals)
    })

    /** Presses a button that asks for the passkey, then the button of Android's own passkey sheet. */
    private fun pressWithPasskey(button: String) {
        press(button)
        find(By.pkg("com.android.credentialmanager").text(Pattern.compile("Continue|Sign.in"))).click()
    }

    @Test
    fun theLockedServerOpensWithTheRightPassphraseAndTheTextsComeBackByThemselves() {
        control(CONTROL, "passkey", SoftPasskey.registration)
        approved()
        receive(1, ALICE, "before the restart")
        lock()
        press("Refresh")
        find(passphrase).text = "not it"
        pressWithPasskey("Unlock")
        find(By.textContains("4 tries left"))
        find(passphrase).text = PASSPHRASE
        pressWithPasskey("Unlock")
        find(By.text("before the restart"))
    }

    @Test
    fun aServerUnlockedFromAnotherDeviceMeanwhileOpensTheApp() {
        approved()
        lock()
        press("Refresh")
        find(passphrase).text = PASSPHRASE
        control(CONTROL, "unlockedElsewhere")
        press("Unlock")
        find(By.text("New text"))
        // Nothing is wrong, so nothing says so.
        waitUntilGone(By.textContains("not found"))
    }

    @Test
    fun anAppThatWasNotStartedIsStartedWithoutThePassphrase() {
        control(CONTROL, "passkey", SoftPasskey.registration)
        lock(refusals = 1)
        launch()
        find(passphrase).text = PASSPHRASE
        pressWithPasskey("Unlock")
        find(By.textContains("Coolify answered 503"))
        pressWithPasskey("Start the phone app")
        // This phone wasn't signed in, so that comes next.
        find(By.text("Sign in with a passkey"))
    }
}
