package dev.clusty.app.relay

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** End to end encrypted push content (section 11). The bridge seals, this phone opens. Port of push.ts. */
@Serializable
data class PushContent(
    val title: String,
    val body: String,
    /** The label's second line (project and branch), docs/attention.md. */
    val subtitle: String? = null,
    /** Opaque ids for deep links, e.g. sessionId, tabId, machineId. */
    val ids: Map<String, String>? = null,
    val category: String? = null,
    val thread: String? = null,
    /** Deliver silently. */
    val quiet: Boolean? = null,
)

object PushCrypto {
    const val PUSH_VERSION = 0x02
    const val PUSH_LABEL = "clusty/v2 push"
    const val PUSH_CT_MAX = 3072
    /** Largest plaintext that still fits PUSH_CT_MAX base64url characters. */
    const val PUSH_PT_MAX = (PUSH_CT_MAX * 3) / 4 - 1 - 12 - 16

    private val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

    private fun ad(room: ByteArray) = Bytes.concat(Bytes.lp(PUSH_LABEL), Bytes.lp(room))

    /** base64url(0x02 || nonce(12) || ciphertext || tag(16)). The bridge does this, kept here for tests. */
    fun seal(pushEncKey: ByteArray, room: ByteArray, plaintextJson: String, nonce: ByteArray = Bytes.random(12)): String {
        val pt = Bytes.utf8(plaintextJson)
        require(pt.size <= PUSH_PT_MAX) { "push content too large" }
        require(nonce.size == 12) { "nonce must be 12 bytes" }
        val ct = Crypto.chachaSeal(pushEncKey, nonce, ad(room), pt)
        return Bytes.b64url(Bytes.concat(byteArrayOf(PUSH_VERSION.toByte()), nonce, ct))
    }

    /** Throws on a wrong key, a wrong room or a malformed box. */
    fun open(pushEncKey: ByteArray, room: ByteArray, sealed: String): PushContent {
        if (sealed.length > PUSH_CT_MAX) throw IllegalArgumentException("push ciphertext too long")
        val b = Bytes.fromB64(sealed)
        require(b.size >= 1 + 12 + 16 && b[0] == PUSH_VERSION.toByte()) { "bad push ciphertext" }
        val pt = Crypto.chachaOpen(pushEncKey, b.copyOfRange(1, 13), ad(room), b.copyOfRange(13, b.size))
        return json.decodeFromString(PushContent.serializer(), Bytes.fromUtf8Strict(pt))
    }

    /** collapseId = base64url(first 16 bytes of HMAC-SHA256(collapseKey, utf8(key))), 22 characters. */
    fun collapseId(collapseKey: ByteArray, key: String): String =
        Bytes.b64url(Crypto.hmacSha256(collapseKey, Bytes.utf8(key)).copyOf(16))
}
