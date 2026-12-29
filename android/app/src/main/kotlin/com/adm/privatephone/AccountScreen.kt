package com.adm.privatephone

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.adm.privatephone.core.Place

/** Everything before the history opens: unlocking the server, signing in and getting this phone approved. */
@Composable
fun AccountScreen(model: PhoneViewModel, place: Place?, activity: ComponentActivity) {
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
        when (place) {
            null -> if (!model.working) Button(onClick = model::refresh) { Text(stringResource(R.string.try_again)) }
            is Place.SignedOut -> {
                if (place.ended) Text(stringResource(R.string.session_ended))
                Button(onClick = { model.signIn(activity) }, enabled = !model.working, modifier = Modifier.fillMaxWidth()) {
                    Text(stringResource(R.string.sign_in))
                }
            }
            is Place.Locked -> when {
                model.starting -> {
                    // Status says so, and there's nothing to press.
                }
                place.open -> {
                    Text(stringResource(R.string.app_not_running))
                    Button(onClick = { model.startApp(activity) }, enabled = !model.working) { Text(stringResource(R.string.start_app)) }
                    OutlinedButton(onClick = model::refresh, enabled = !model.working) { Text(stringResource(R.string.check_again)) }
                }
                else -> Locked(model, onUnlock = { model.unlock(activity, it) })
            }
            is Place.NotSetUp -> {
                Text(stringResource(R.string.not_set_up))
                Button(onClick = model::refresh, enabled = !model.working) { Text(stringResource(R.string.check_again)) }
                SignedInAs(model, place)
            }
            is Place.Waiting -> {
                Waiting(model, place)
                SignedInAs(model, place)
            }
            is Place.History -> error("the history has its own screens")
        }
        Status(model)
    }
}

@Composable
private fun Locked(model: PhoneViewModel, onUnlock: (passphrase: String) -> Unit) {
    // Not rememberSaveable: Android would write the passphrase to its saved state.
    var passphrase by remember { mutableStateOf("") }
    Text(stringResource(R.string.server_locked))
    OutlinedTextField(
        value = passphrase,
        onValueChange = { passphrase = it },
        label = { Text(stringResource(R.string.passphrase)) },
        singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        // Keeps the passphrase out of the keyboard's suggestions.
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
        modifier = Modifier.fillMaxWidth(),
    )
    Button(
        onClick = {
            onUnlock(passphrase)
            passphrase = ""
        },
        enabled = !model.working && passphrase.isNotEmpty(),
    ) {
        Text(stringResource(R.string.unlock))
    }
}

@Composable
private fun Waiting(model: PhoneViewModel, place: Place.Waiting) {
    // Not rememberSaveable: Android would write the recovery key to its saved state.
    var recoveryKey by remember { mutableStateOf("") }
    Text(stringResource(R.string.waiting))
    Text(place.code, style = MaterialTheme.typography.headlineLarge)
    Button(onClick = model::refresh, enabled = !model.working) { Text(stringResource(R.string.check_again)) }
    Text(stringResource(R.string.or_recovery_key))
    OutlinedTextField(
        value = recoveryKey,
        onValueChange = { recoveryKey = it },
        label = { Text(stringResource(R.string.recovery_key)) },
        // Keeps the key out of the keyboard's suggestions.
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
        modifier = Modifier.fillMaxWidth(),
    )
    Button(onClick = { model.recover(place, recoveryKey) }, enabled = !model.working && recoveryKey.isNotBlank()) {
        Text(stringResource(R.string.use_recovery_key))
    }
}

@Composable
fun SignedInAs(model: PhoneViewModel, place: Place.SignedIn) {
    Text(stringResource(R.string.signed_in, place.passkey))
    OutlinedButton(onClick = model::signOut, enabled = !model.working) { Text(stringResource(R.string.sign_out)) }
}
