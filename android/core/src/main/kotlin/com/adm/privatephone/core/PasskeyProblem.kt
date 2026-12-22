package com.adm.privatephone.core

/** What the screen says when the passkey app gave no passkey: Android's reason, and its name for the error. */
fun passkeyProblem(reason: String?, type: String): String = "${reason ?: "The passkey app gave no reason."} ($type)"
