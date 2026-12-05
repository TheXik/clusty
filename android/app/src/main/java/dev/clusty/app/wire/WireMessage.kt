package dev.clusty.app.wire

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto

/**
 * The exact strings each P-256 signature covers. Byte for byte the same as ios/Pajama/Security/WireSign.swift
 * (WireMessage) and bridge/src/server/auth.ts. Strings are signed as UTF-8, signatures are ECDSA P-256
 * SHA-256 in DER, base64.
 */
object WireMessage {
    /** v1 direct: `"pajama-auth-v1|" + nonce + "|" + fp + "|" + deviceId`, auth key. */
    fun auth(nonce: String, fingerprint: String, deviceId: String) = "pajama-auth-v1|$nonce|$fingerprint|$deviceId"

    /** v1 direct, watch scope: `"pajama-watch-auth-v1|" + nonce + "|" + fp + "|" + deviceId`. Not used on Android. */
    fun watchAuth(nonce: String, fingerprint: String, deviceId: String) = "pajama-watch-auth-v1|$nonce|$fingerprint|$deviceId"

    /** `"pajama-approve-v1|" + approvalId + "|" + hex(sha256(actionBytes)) + "|" + ("true"|"false")`, approval key. */
    fun approve(approvalId: String, actionBytes: ByteArray, allow: Boolean): String =
        "pajama-approve-v1|$approvalId|${Bytes.hex(Crypto.sha256(actionBytes))}|${if (allow) "true" else "false"}"

    /** `"pajama-mac-v1|" + challengeId + "|" + nonce + "|" + action`, approval key only. */
    fun mac(challengeId: String, nonce: String, action: String) = "pajama-mac-v1|$challengeId|$nonce|$action"
}
