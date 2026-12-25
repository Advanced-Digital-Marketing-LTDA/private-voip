package com.adm.privatephone

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import com.adm.privatephone.core.Need
import org.unifiedpush.android.connector.UnifiedPush

/** How long calls ring, and what still keeps texts and calls from reaching this phone, each with the button that fixes it. */
@Composable
fun SettingsScreen(model: PhoneViewModel, onTurnOn: () -> Unit) {
    BackHandler { model.showSettings(false) }
    val context = LocalContext.current
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        TextButton(onClick = { model.showSettings(false) }) { Text(stringResource(R.string.back)) }
        Text(stringResource(R.string.settings), style = MaterialTheme.typography.headlineMedium)
        model.pushProblem?.let { Problem(it) }
        if (model.missing.isEmpty()) Text(stringResource(R.string.notifications_ready))
        for (need in model.missing) {
            when (need) {
                Need.PERMISSION -> Fix(R.string.notifications_blocked, R.string.notification_settings) { context.openNotificationSettings() }
                Need.ADDRESS -> Fix(R.string.notifications_off, R.string.turn_on, onTurnOn)
                Need.APP_BATTERY -> Fix(R.string.app_battery, R.string.app_settings) { context.openAppSettings(context.packageName) }
                Need.NTFY_BATTERY -> Fix(R.string.ntfy_battery, R.string.ntfy_settings) {
                    // Asked again: the ntfy app may have been removed since this screen was drawn.
                    UnifiedPush.getAckDistributor(context)?.let(context::openAppSettings) ?: model.check()
                }
                Need.FULL_SCREEN -> Fix(R.string.full_screen_blocked, R.string.full_screen_settings) { context.openFullScreenSettings() }
                Need.MICROPHONE -> Fix(R.string.microphone_blocked, R.string.microphone_settings) { context.openAppSettings(context.packageName) }
            }
        }
        RingTime(model)
        Status(model)
    }
}

@Composable
private fun Fix(missing: Int, button: Int, onClick: () -> Unit) {
    Text(stringResource(missing))
    Button(onClick = onClick) { Text(stringResource(button)) }
}

@Composable
private fun RingTime(model: PhoneViewModel) {
    val saved = model.ringSeconds ?: return
    Text(pluralStringResource(R.plurals.rings_for, saved, saved))
    OutlinedTextField(
        value = model.typedRingSeconds,
        onValueChange = { model.typedRingSeconds = it },
        label = { Text(stringResource(R.string.ring_time)) },
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
        singleLine = true,
    )
    Button(onClick = model::saveRingTime, enabled = !model.working && model.typedRingSeconds != saved.toString()) {
        Text(stringResource(R.string.save_ring_time))
    }
}

private fun Context.openFullScreenSettings() =
    startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, Uri.fromParts("package", packageName, null)))

private fun Context.openNotificationSettings() =
    startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))

private fun Context.openAppSettings(app: String) =
    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", app, null)))
