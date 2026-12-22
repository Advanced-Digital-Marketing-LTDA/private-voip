package com.adm.testpasskeys

import android.app.Activity
import android.app.PendingIntent
import android.content.Intent
import android.os.Bundle
import android.os.CancellationSignal
import android.os.OutcomeReceiver
import androidx.credentials.GetCredentialResponse
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.credentials.exceptions.ClearCredentialException
import androidx.credentials.exceptions.CreateCredentialException
import androidx.credentials.exceptions.CreateCredentialUnsupportedException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.provider.BeginCreateCredentialRequest
import androidx.credentials.provider.BeginCreateCredentialResponse
import androidx.credentials.provider.BeginGetCredentialRequest
import androidx.credentials.provider.BeginGetCredentialResponse
import androidx.credentials.provider.BeginGetPublicKeyCredentialOption
import androidx.credentials.provider.CredentialProviderService
import androidx.credentials.provider.PendingIntentHandler
import androidx.credentials.provider.ProviderClearCredentialStateRequest
import androidx.credentials.provider.PublicKeyCredentialEntry
import com.adm.privatephone.core.toBase64Url
import com.adm.privatephone.testing.SoftPasskey
import java.security.MessageDigest

/** Stands in for the phone's passkey app (Proton Pass) in the emulator tests: offers one passkey. */
class PasskeyService : CredentialProviderService() {
    override fun onBeginGetCredentialRequest(
        request: BeginGetCredentialRequest,
        cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<BeginGetCredentialResponse, GetCredentialException>,
    ) {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, AnswerActivity::class.java),
            PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val entries = request.beginGetCredentialOptions.filterIsInstance<BeginGetPublicKeyCredentialOption>()
            .map { PublicKeyCredentialEntry.Builder(this, "Test owner", open, it).build() }
        callback.onResult(BeginGetCredentialResponse(entries))
    }

    override fun onBeginCreateCredentialRequest(
        request: BeginCreateCredentialRequest,
        cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<BeginCreateCredentialResponse, CreateCredentialException>,
    ) = callback.onError(CreateCredentialUnsupportedException())

    override fun onClearCredentialStateRequest(
        request: ProviderClearCredentialStateRequest,
        cancellationSignal: CancellationSignal,
        callback: OutcomeReceiver<Void?, ClearCredentialException>,
    ) = callback.onResult(null)
}

/** Answers at once, naming the calling app by its signing certificate as Android's guide for passkey apps says. */
class AnswerActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val request = checkNotNull(PendingIntentHandler.retrieveProviderGetCredentialRequest(intent))
        val option = request.credentialOptions.filterIsInstance<GetPublicKeyCredentialOption>().single()
        val certificate = request.callingAppInfo.signingInfo.apkContentsSigners.single().toByteArray()
        val origin = "android:apk-key-hash:" + MessageDigest.getInstance("SHA-256").digest(certificate).toBase64Url()
        val result = Intent()
        val answer = PublicKeyCredential(SoftPasskey.answer(option.requestJson, origin))
        PendingIntentHandler.setGetCredentialResponse(result, GetCredentialResponse(answer))
        setResult(RESULT_OK, result)
        finish()
    }
}
