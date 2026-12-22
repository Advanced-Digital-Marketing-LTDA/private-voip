package com.adm.privatephone.core

/** The account private key, in memory only while the app runs; it opens every stored text. */
class AccountKey internal constructor(pkcs8: ByteArray, override val publicRaw: ByteArray) : KeyHolder {
    private val privateKey = P256.privateKey(pkcs8)

    override fun agree(otherRaw: ByteArray): ByteArray = P256.agree(privateKey, otherRaw)
}

/** Where this phone stands: what the next screen has to be. */
sealed interface Standing {
    /** No device has set up encryption; that happens in the web app. */
    data object NotSetUp : Standing

    /** Waiting for an approved device to compare this code, or for the recovery key. */
    class Pending(val code: String, internal val state: KeyState) : Standing

    class Approved(val key: AccountKey) : Standing
}

/** This phone's part in the device keys: the same steps as the web app's keys.js. */
class DeviceSteps(private val api: ServerApi, private val device: KeyHolder, private val label: String) {

    /** Ties the session to this phone's key and says where the phone stands. */
    fun standing(): Standing {
        var state = api.keys() ?: return Standing.NotSetUp
        val mine = device.publicRaw.toBase64Url()
        if (state.device?.publicKey != mine) {
            api.hello(device.publicRaw, label)?.let { proof ->
                val token = SealedBox.open(device, proof.sealedToken, Purpose.DEVICE_PROOF, proof.deviceId.encodeToByteArray())
                api.prove(proof, token.decodeToString())
            }
            state = checkNotNull(api.keys()) { "the server lost its keys" }
            check(state.device?.publicKey == mine) { "the server didn't tie this session to this phone" }
        }
        if (!state.device.approved) return Standing.Pending(deviceCode(device.publicRaw), state)
        val wrapped = checkNotNull(state.device.wrappedAccountKey) { "the server approved this phone but has no key for it" }
        val pkcs8 = SealedBox.open(device, wrapped, Purpose.ACCOUNT_KEY, device.publicRaw)
        try {
            return Standing.Approved(AccountKey(pkcs8, state.accountPublicRaw))
        } finally {
            pkcs8.fill(0)
        }
    }

    /** Approves this phone with the recovery key; call standing() after it. */
    fun recover(pending: Standing.Pending, typed: String) {
        val recovery = RecoveryKey.parse(typed)
        val pkcs8 = recovery.unwrap(pending.state.recoveryWrap, pending.state.accountPublicRaw)
        try {
            api.recover(recovery.verifier(), SealedBox.seal(device.publicRaw, pkcs8, Purpose.ACCOUNT_KEY, device.publicRaw))
        } finally {
            pkcs8.fill(0)
        }
    }
}
