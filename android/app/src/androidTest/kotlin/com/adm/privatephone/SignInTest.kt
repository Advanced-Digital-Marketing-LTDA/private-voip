package com.adm.privatephone

import android.content.Intent
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import com.adm.privatephone.core.ApiException
import com.adm.privatephone.core.ServerApi
import com.adm.privatephone.core.SessionStore
import com.adm.privatephone.testing.SoftPasskey
import com.adm.privatephone.testing.control
import java.util.regex.Pattern
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test

private const val CONTROL = "http://localhost:3101"
private const val WAIT_MS = 30_000L

/**
 * The app on an emulator without Google services, against the real server: signing in goes
 * through Android's own Credential Manager to the stand-in passkey app.
 */
class SignInTest {
    private val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val session get() = (context.applicationContext as PhoneApp).session

    @Before
    fun freshServerAndApp() {
        control(CONTROL, "reset")
        // Forgets any session without stopping this test, which runs inside the app's process.
        session.token = null
        launch()
    }

    private fun launch() {
        val open = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        context.startActivity(open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
    }

    private fun find(selector: BySelector): UiObject2 =
        checkNotNull(device.wait(Until.findObject(selector), WAIT_MS)) { "never appeared: $selector" }

    private val signInButton = By.text("Sign in with a passkey")
    private val sheet = By.pkg("com.android.credentialmanager")
    private val signedIn = By.text("Signed in with the passkey “phone”.")

    /** Presses the sign-in button, then the button of Android's own passkey sheet. */
    private fun signIn() {
        find(signInButton).click()
        find(sheet.text(Pattern.compile("Continue|Sign.in"))).click()
    }

    private fun signInWithSavedPasskey() {
        control(CONTROL, "passkey", SoftPasskey.registration)
        signIn()
        find(signedIn)
    }

    @Test
    fun aPasskeyAddedOnTheWebSignsInAndSigningOutEndsTheSession() {
        signInWithSavedPasskey()
        val copy = object : SessionStore {
            override var token = session.token
        }
        find(By.text("Sign out")).click()
        find(signInButton)
        assertNull(session.token)
        assertEquals(401, assertThrows(ApiException::class.java) { ServerApi(BuildConfig.APP_ORIGIN, copy).passkey() }.status)
    }

    @Test
    fun theAppStaysSignedInWhenItIsOpenedAgain() {
        signInWithSavedPasskey()
        launch()
        find(signedIn)
    }

    @Test
    fun aPasskeyTheServerDoesNotKnowStaysSignedOutAndSaysWhy() {
        signIn()
        find(By.textContains("Sign-in failed"))
        find(signInButton)
    }

    @Test
    fun leavingThePasskeySheetSaysSoAndSignInWorksAgain() {
        find(signInButton).click()
        find(sheet)
        device.pressBack()
        find(By.textContains("TYPE_USER_CANCELED"))
        signInWithSavedPasskey()
    }

    @Test
    fun aSessionThatEndedOnTheServerAsksToSignInAgain() {
        signInWithSavedPasskey()
        control(CONTROL, "reset")
        find(By.text("Sign out")).click()
        find(By.text("Sign in needed"))
        find(signInButton)
    }

    @Test
    fun anUnreachableServerIsNamedAndTryAgainRecovers() {
        find(signInButton)
        control(CONTROL, "stop")
        launch()
        find(By.textContains("Can't reach"))
        control(CONTROL, "start")
        find(By.text("Try again")).click()
        find(signInButton)
    }
}
