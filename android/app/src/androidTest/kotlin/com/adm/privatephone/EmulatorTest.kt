package com.adm.privatephone

import android.Manifest
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import com.adm.privatephone.core.SessionStore
import com.adm.privatephone.core.toBase64Url
import com.adm.privatephone.testing.control
import java.io.ByteArrayOutputStream
import java.util.regex.Pattern
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import org.junit.Before
import org.unifiedpush.android.connector.UnifiedPush

const val CONTROL = "http://localhost:3101"
const val ALICE = "+15551230001"
const val NTFY_APP = "com.adm.testpush"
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
        UnifiedPush.unregister(context)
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

    protected fun waitUntilGone(selector: BySelector, ms: Long = WAIT_MS) =
        check(device.wait(Until.gone(selector), ms)) { "never went away: $selector" }

    /** A button that can be pressed. Its label is a node of its own, which says it's enabled even while the button isn't. */
    protected fun ready(text: String): BySelector = By.clickable(true).enabled(true).hasChild(By.text(text))

    protected fun press(text: String) = find(ready(text)).click()

    /** Presses a button of a call's notification, which Android draws itself: it adds an icon and may write it in capitals. */
    protected fun pressInNotification(label: String) =
        find(By.pkg("com.android.systemui").desc(Pattern.compile(label, Pattern.CASE_INSENSITIVE)).clickable(true)).click()

    protected fun signedIn() {
        session.token = text("session", "token")
        launch()
    }

    protected fun approved() {
        control(CONTROL, "setUp")
        signedIn()
        find(ready("Check again"))
        control(CONTROL, "approve")
        press("Check again")
        find(By.text("New text"))
    }

    protected fun receive(n: Int, from: String, body: String, files: Map<ByteArray, String> = emptyMap(), missing: Int = 0) {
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

    /** Lets an app run in the background, or not, as a person does under App battery usage. */
    protected fun unrestricted(app: String, yes: Boolean) {
        device.executeShellCommand("dumpsys deviceidle whitelist ${if (yes) "+" else "-"}$app")
    }

    protected fun allow(permission: String) =
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, permission)

    /** Everything a phone needs for texts and calls, but for the address that turnOn() gets. */
    protected fun allowAll() {
        allow(Manifest.permission.POST_NOTIFICATIONS)
        allow(Manifest.permission.RECORD_AUDIO)
        unrestricted(context.packageName, true)
        unrestricted(NTFY_APP, true)
        ntfyApp("--ez offline false --ez installed true")
    }

    /** Tells the stand-in for the ntfy app how to behave; DistributorService lists what it understands. */
    protected fun ntfyApp(extras: String) {
        device.executeShellCommand("am start-foreground-service -n $NTFY_APP/.DistributorService $extras")
    }

    protected val on: BySelector = By.textStartsWith("Notifications are on")

    protected fun turnOn() {
        press("Settings")
        press("Turn on")
        find(on)
    }

    protected fun leave() {
        device.pressHome()
        waitUntilGone(By.pkg(context.packageName))
    }

    protected fun await(what: String, ms: Long = WAIT_MS, reached: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + ms
        while (!reached()) {
            check(SystemClock.uptimeMillis() < end) { "never saw $what" }
            SystemClock.sleep(100)
        }
    }

    /** Leaves the app and opens it again. */
    protected fun comeBack() {
        device.pressHome()
        waitUntilGone(By.pkg(context.packageName))
        open(Intent.FLAG_ACTIVITY_NEW_TASK)
    }

    protected fun text(command: String, field: String) = control(CONTROL, command).jsonObject.getValue(field).jsonPrimitive.content
}
