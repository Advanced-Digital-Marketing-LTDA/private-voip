package com.adm.privatephone

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import com.adm.privatephone.core.KeyHolder
import com.adm.privatephone.core.P256
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.KeyAgreement

/** This phone's own key, made in Android Keystore the first time it's used. The private half never leaves it. */
class DeviceKey : KeyHolder {
    private val entry by lazy {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        if (!store.containsAlias(ALIAS)) generate()
        store.getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry
    }

    override val publicRaw: ByteArray get() = P256.raw(entry.certificate.publicKey as ECPublicKey)

    override fun agree(otherRaw: ByteArray): ByteArray = KeyAgreement.getInstance("ECDH", KEYSTORE).run {
        init(entry.privateKey)
        doPhase(P256.publicKey(otherRaw), true)
        generateSecret()
    }

    private fun generate() {
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_AGREE_KEY)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .build()
        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).run {
            initialize(spec)
            generateKeyPair()
        }
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val ALIAS = "device"
    }
}
