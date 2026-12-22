package com.adm.privatephone

import android.content.Context
import android.content.Intent
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import com.adm.privatephone.core.SessionStore
import com.adm.privatephone.testing.control
import java.io.ByteArrayOutputStream
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Before

const val CONTROL = "http://localhost:3101"
private const val WAIT_MS = 30_000L

/** Drives the app as a person does, starting signed out on an empty server. */
abstract class EmulatorTest {
    protected val device: UiDevice = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
    protected val context: Context = InstrumentationRegistry.getInstrumentation().targetContext
    protected val session: SessionStore get() = (context.applicationContext as PhoneApp).session

    @Before
    fun freshServerAndApp() {
        control(CONTROL, "reset")
        // Forgets any session without stopping this test, which runs inside the app's process.
        session.token = null
        launch()
    }

    protected fun launch() = open(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)

    protected fun open(flags: Int) {
        val app = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        context.startActivity(app.addFlags(flags))
    }

    protected fun find(selector: BySelector): UiObject2 = checkNotNull(device.wait(Until.findObject(selector), WAIT_MS)) {
        val screen = ByteArrayOutputStream().also { device.dumpWindowHierarchy(it) }
        "never appeared: $selector on\n$screen"
    }

    protected fun waitUntilGone(selector: BySelector) =
        check(device.wait(Until.gone(selector), WAIT_MS)) { "never went away: $selector" }

    /** A button that can be pressed. Its label is a node of its own, which says it's enabled even while the button isn't. */
    protected fun ready(text: String): BySelector = By.clickable(true).enabled(true).hasChild(By.text(text))

    protected fun press(text: String) = find(ready(text)).click()

    protected fun text(command: String, field: String) = control(CONTROL, command).jsonObject.getValue(field).jsonPrimitive.content
}
