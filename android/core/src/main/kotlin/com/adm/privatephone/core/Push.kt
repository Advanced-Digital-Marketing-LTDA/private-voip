package com.adm.privatephone.core

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/** All a push ever says: a text or a call came in. Who it's from is only in the sealed history. */
enum class Arrival(private val kind: String) {
    TEXT("text"),
    CALL("call");

    companion object {
        /** Throws for anything but {"kind":"text"} and {"kind":"call"}. */
        fun parse(content: ByteArray): Arrival {
            val kind = Json.parseToJsonElement(content.decodeToString()).jsonObject.getValue("kind").jsonPrimitive.content
            return entries.single { it.kind == kind }
        }
    }
}
