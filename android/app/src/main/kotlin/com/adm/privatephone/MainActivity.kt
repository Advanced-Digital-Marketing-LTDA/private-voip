package com.adm.privatephone

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.CreateDocument
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import com.adm.privatephone.core.MAX_FILES
import com.adm.privatephone.core.Place

class MainActivity : ComponentActivity() {
    private val model: PhoneViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Android otherwise keeps a picture of the open texts for the list of recent apps.
        setRecentsScreenshotEnabled(false)
        enableEdgeToEdge()
        setContent {
            val context = LocalContext.current
            val colors = if (isSystemInDarkTheme()) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
            MaterialTheme(colorScheme = colors) {
                Surface(Modifier.fillMaxSize()) {
                    Box(Modifier.safeDrawingPadding()) { Phone(model, onSignIn = { model.signIn(this@MainActivity) }) }
                }
            }
        }
    }

    /** Texts may have come in, or the web app may have approved this phone, while it was away. */
    override fun onStart() {
        super.onStart()
        model.returned()
    }
}

@Composable
private fun Phone(model: PhoneViewModel, onSignIn: () -> Unit) {
    // Registered on every screen: if Android stops the app while a choice is open, the answer
    // comes back here at once, and not to whichever conversation is opened next.
    val pick = rememberLauncherForActivityResult(PickMultipleVisualMedia(MAX_FILES)) { model.attach(it) }
    val save = rememberLauncherForActivityResult(CreateDocument("application/octet-stream")) { model.save(it) }
    val place = model.place
    val open = model.open
    when {
        place !is Place.History -> AccountScreen(model, place, onSignIn)
        open == null -> ConversationList(model, place)
        else -> ConversationScreen(
            model,
            place,
            open,
            onPick = { draft ->
                model.picking = draft
                pick.launch(PickVisualMediaRequest(PickVisualMedia.ImageOnly))
            },
            onSave = { file, name ->
                model.saving = file
                save.launch(name)
            },
        )
    }
}

/** Whether a step is running, and what went wrong. */
@Composable
fun Status(model: PhoneViewModel, modifier: Modifier = Modifier) {
    if (model.working) Text(stringResource(R.string.working), modifier.semantics { liveRegion = LiveRegionMode.Polite })
    for (problem in listOfNotNull(model.problem, model.loadProblem)) {
        Problem(problem, modifier)
    }
}

@Composable
fun Problem(problem: String, modifier: Modifier = Modifier) =
    Text(problem, color = MaterialTheme.colorScheme.error, modifier = modifier.semantics { liveRegion = LiveRegionMode.Assertive })
