package com.adm.privacyvoip.spike

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.unifiedpush.android.connector.UnifiedPush

/** Settings and readiness checks for the spike. Every check must read OK before a test call. */
class MainActivity : Activity() {

    private lateinit var prefs: Prefs
    private lateinit var serverUrl: EditText
    private lateinit var deviceSecret: EditText
    private lateinit var ringTimeout: EditText
    private lateinit var checks: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = Prefs(this)
        serverUrl = EditText(this).apply {
            hint = "Server URL, like https://calls.example.com"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(prefs.serverUrl)
        }
        deviceSecret = EditText(this).apply {
            hint = "Device secret"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText(prefs.deviceSecret)
        }
        ringTimeout = EditText(this).apply {
            hint = "Ring timeout in seconds (${Prefs.MIN_RING_TIMEOUT_SECONDS} to ${Prefs.MAX_RING_TIMEOUT_SECONDS})"
            inputType = InputType.TYPE_CLASS_NUMBER
            setText(prefs.ringTimeoutSeconds.toString())
        }
        checks = TextView(this).apply { textSize = 16f }

        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 48, 48, 48)
            addView(label("Server"))
            addView(serverUrl)
            addView(deviceSecret)
            addView(label("Ring timeout (seconds)"))
            addView(ringTimeout)
            addView(button("Save and register") { saveAndRegister() })
            addView(label("Readiness"))
            addView(checks)
            addView(button("Allow notifications") { requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1) })
            addView(button("Allow microphone") { requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 2) })
            addView(button("Allow full-screen calls") { openFullScreenSettings() })
            addView(button("Stop battery optimization for this app") { requestIgnoreBatteryOptimization() })
            addView(button("Open battery optimization list (for ntfy)") {
                startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            })
            addView(button("Refresh") { render() })
        }
        setContentView(ScrollView(this).apply { addView(column) })
    }

    override fun onResume() {
        super.onResume()
        render()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        render()
    }

    private fun saveAndRegister() {
        val timeout = ringTimeout.text.toString().toIntOrNull()
        if (timeout == null || timeout !in Prefs.MIN_RING_TIMEOUT_SECONDS..Prefs.MAX_RING_TIMEOUT_SECONDS) {
            ringTimeout.error = "Use ${Prefs.MIN_RING_TIMEOUT_SECONDS} to ${Prefs.MAX_RING_TIMEOUT_SECONDS}"
            return
        }
        val url = serverUrl.text.toString().trim().trimEnd('/')
        if (!url.startsWith("https://")) {
            serverUrl.error = "Must start with https://"
            return
        }
        prefs.serverUrl = url
        prefs.deviceSecret = deviceSecret.text.toString().trim()
        prefs.ringTimeoutSeconds = timeout
        if (prefs.endpoint != null) {
            // Already have a push endpoint: send the new settings to the server.
            PushReceiverService.registerWithServer(prefs)
        }
        UnifiedPush.tryUseCurrentOrDefaultDistributor(this) { success ->
            if (success) {
                UnifiedPush.register(this)
                prefs.registration = "Waiting for the distributor"
            } else {
                prefs.registration = "No UnifiedPush distributor. Install ntfy and point it at your server."
            }
            runOnUiThread { render() }
        }
    }

    private fun render() {
        val power = getSystemService(PowerManager::class.java)
        val notifications = getSystemService(NotificationManager::class.java)
        val distributor = UnifiedPush.getAckDistributor(this)
        val lines = listOf(
            check("Notifications allowed", checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED),
            check("Microphone allowed", checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED),
            check("Full-screen calls allowed", Build.VERSION.SDK_INT < 34 || notifications.canUseFullScreenIntent()),
            check("Battery optimization off for this app", power.isIgnoringBatteryOptimizations(packageName)),
            check("Distributor chosen (${distributor ?: "none"})", distributor != null),
            check(
                "Battery optimization off for the distributor",
                distributor != null && power.isIgnoringBatteryOptimizations(distributor),
            ),
            "Registration: ${prefs.registration}",
            "Last call: ${prefs.lastRing}",
        )
        checks.text = lines.joinToString("\n")
    }

    private fun check(name: String, ok: Boolean) = "${if (ok) "OK  " else "FIX "} $name"

    private fun openFullScreenSettings() {
        if (Build.VERSION.SDK_INT >= 34) {
            startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.parse("package:$packageName")))
        }
    }

    @SuppressLint("BatteryLife")
    private fun requestIgnoreBatteryOptimization() {
        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
    }

    private fun label(text: String) = TextView(this).apply {
        this.text = text
        textSize = 18f
        setPadding(0, 32, 0, 8)
    }

    private fun button(text: String, onClick: () -> Unit) = Button(this).apply {
        this.text = text
        setOnClickListener { onClick() }
    }
}
