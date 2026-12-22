package com.adm.privatephone

import android.app.Application
import android.content.Context
import android.os.Build
import com.adm.privatephone.core.Account
import com.adm.privatephone.core.ServerApi
import com.adm.privatephone.core.SessionStore

class PhoneApp : Application() {
    val session: SessionStore by lazy { SavedSession(this) }
    val api by lazy { ServerApi(BuildConfig.APP_ORIGIN, session) }

    /** The web app shows the phone's model next to its approval code. */
    val account by lazy { Account(api, DeviceKey(), Build.MODEL) }
}

class StorageException(message: String) : Exception(message)

/** The session token, in this app's private storage. It can sign requests but can't open a text. */
private class SavedSession(context: Context) : SessionStore {
    private val prefs = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    override var token: String?
        get() = prefs.getString(TOKEN, null)
        // The KTX edit { } drops commit()'s result, and with it a failed save.
        @Suppress("UseKtx")
        set(value) {
            if (!prefs.edit().putString(TOKEN, value).commit()) throw StorageException("This phone couldn't save the session.")
        }

    private companion object {
        const val TOKEN = "token"
    }
}
