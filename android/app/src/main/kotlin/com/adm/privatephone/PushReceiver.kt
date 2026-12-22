package com.adm.privatephone

import android.util.Log
import com.adm.privatephone.core.PushException
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/** What the ntfy app tells this app through UnifiedPush; the connector library has already decrypted the pushes. */
class PushReceiver : PushService() {
    private val app get() = application as PhoneApp

    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) = app.keepUp {
        address(endpoint.url, endpoint.pubKeySet?.pubKey, endpoint.pubKeySet?.auth)
    }

    /** Shows it at once: a call must not wait for a request to the server that is still running. */
    override fun onMessage(message: PushMessage, instance: String) {
        val arrival = try {
            app.pushes.arrival(message.content, message.decrypted)
        } catch (e: PushException) {
            Log.e("PrivatePhone", "A push couldn't be read", e)
            // An address whose pushes can't be read is no use: turning notifications on makes another, with new keys.
            return app.keepUp {
                UnifiedPush.unregister(app)
                unreadable()
            }
        } catch (e: Exception) {
            Log.e("PrivatePhone", "A push wasn't understood", e)
            return app.keepUp { unknown() }
        }
        app.arrived(arrival)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = app.keepUp { refused(reason.name) }

    override fun onTempUnavailable(instance: String) = app.keepUp { unavailable() }

    override fun onUnregistered(instance: String) = app.keepUp { dropped() }
}
