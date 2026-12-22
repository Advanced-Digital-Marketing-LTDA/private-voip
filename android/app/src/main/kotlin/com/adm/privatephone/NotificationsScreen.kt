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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.adm.privatephone.core.Need
import org.unifiedpush.android.connector.UnifiedPush

/** What still keeps notifications from reaching this phone, each with the button that fixes it. */
@Composable
fun NotificationsScreen(model: PhoneViewModel, onTurnOn: () -> Unit) {
    BackHandler { model.showNotifications(false) }
    val context = LocalContext.current
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        TextButton(onClick = { model.showNotifications(false) }) { Text(stringResource(R.string.back)) }
        Text(stringResource(R.string.notifications), style = MaterialTheme.typography.headlineMedium)
        if (model.missing.isEmpty()) Text(stringResource(R.string.notifications_ready))
        for (need in model.missing) {
            when (need) {
                Need.PERMISSION -> Fix(R.string.notifications_blocked, R.string.notification_settings) { context.openNotificationSettings() }
                Need.ADDRESS -> {
                    model.pushProblem?.let { Problem(it) }
                    Fix(R.string.notifications_off, R.string.turn_on, onTurnOn)
                }
                Need.APP_BATTERY -> Fix(R.string.app_battery, R.string.app_settings) { context.openAppSettings(context.packageName) }
                Need.NTFY_BATTERY -> Fix(R.string.ntfy_battery, R.string.ntfy_settings) {
                    // Asked again: the ntfy app may have been removed since this screen was drawn.
                    UnifiedPush.getAckDistributor(context)?.let(context::openAppSettings) ?: model.check()
                }
            }
        }
        Status(model)
    }
}

@Composable
private fun Fix(missing: Int, button: Int, onClick: () -> Unit) {
    Text(stringResource(missing))
    Button(onClick = onClick) { Text(stringResource(button)) }
}

private fun Context.openNotificationSettings() =
    startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))

private fun Context.openAppSettings(app: String) =
    startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", app, null)))
