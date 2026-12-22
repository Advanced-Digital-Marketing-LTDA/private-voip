package com.adm.privatephone

import android.app.Activity
import android.app.Application
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.adm.privatephone.core.ApiException
import com.adm.privatephone.core.passkeyProblem
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

sealed interface Screen {
    /** Finding out where the session stands; `failed` when the server couldn't be asked. */
    data class Checking(val failed: Boolean) : Screen
    data object SignedOut : Screen
    data class SignedIn(val passkey: String) : Screen
}

class PhoneViewModel(app: Application) : AndroidViewModel(app) {
    private val api = getApplication<PhoneApp>().api

    var screen by mutableStateOf<Screen>(Screen.Checking(failed = false))
        private set
    var problem by mutableStateOf<String?>(null)
        private set
    var working by mutableStateOf(false)
        private set

    init {
        refresh()
    }

    /** Asks the server whether this phone is signed in, and shows the screen that fits. */
    fun refresh() = step {
        screen = Screen.Checking(failed = true)
        screen = try {
            Screen.SignedIn(withContext(Dispatchers.IO) { api.passkey() })
        } catch (e: ApiException) {
            if (e.status != UNAUTHORIZED) throw e
            Screen.SignedOut
        }
    }

    /** Signs in with a passkey; `activity` is where the passkey app shows its own screen. */
    fun signIn(activity: Activity) = step {
        val request = GetCredentialRequest(listOf(GetPublicKeyCredentialOption(withContext(Dispatchers.IO) { api.loginOptions() })))
        val answer = CredentialManager.create(activity).getCredential(activity, request).credential
        if (answer !is PublicKeyCredential) {
            problem = "The passkey app answered with ${answer.type}, not a passkey."
            return@step
        }
        withContext(Dispatchers.IO) { api.login(answer.authenticationResponseJson) }
        // Signed in from here on, even if the next request fails.
        screen = Screen.Checking(failed = true)
        screen = Screen.SignedIn(withContext(Dispatchers.IO) { api.passkey() })
    }

    fun signOut() = step {
        withContext(Dispatchers.IO) { api.logout() }
        screen = Screen.SignedOut
    }

    /** Runs one step at a time and says on screen what went wrong. */
    private fun step(action: suspend () -> Unit) {
        if (working) return
        working = true
        problem = null
        viewModelScope.launch {
            try {
                action()
            } catch (e: NoCredentialException) {
                Log.e(TAG, "No passkey app offered a passkey", e)
                problem = "No passkey app on this phone offered a passkey for ${BuildConfig.APP_ORIGIN}. (${e.errorMessage ?: e.type})"
            } catch (e: GetCredentialException) {
                Log.e(TAG, "The passkey app gave no answer", e)
                problem = passkeyProblem(e.errorMessage?.toString(), e.type)
            } catch (e: ApiException) {
                Log.e(TAG, "The server refused a request", e)
                if (e.status == UNAUTHORIZED) screen = Screen.SignedOut
                problem = e.message
            } catch (e: IOException) {
                Log.e(TAG, "The server couldn't be reached", e)
                problem = "Can't reach ${BuildConfig.APP_ORIGIN}: ${e.message}"
            } catch (e: StorageException) {
                Log.e(TAG, "The session wasn't saved", e)
                problem = e.message
            } finally {
                working = false
            }
        }
    }

    private companion object {
        const val TAG = "PrivatePhone"
        const val UNAUTHORIZED = 401
    }
}
