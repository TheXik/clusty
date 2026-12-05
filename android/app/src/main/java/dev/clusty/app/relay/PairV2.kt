package dev.clusty.app.relay

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.URI
import java.net.URLDecoder

/** Pairing QR v2, the message 3 payload, the SAS and the v2 auth strings (section 3, 7, 9), port of pairing.ts. */
data class PairQr(
    /** Relay base URL, wss:// (ws:// only for localhost development). */
    val relay: String,
    /** Bridge static X25519 public key. */
    val rs: ByteArray,
    /** Pairing id, 16 random bytes. */
    val pid: ByteArray,
    /** One-time pairing secret, 32 random bytes. */
    val s: ByteArray,
    /** Unix seconds after which the QR is dead. */
    val exp: Long,
) {
    val relayHost: String get() = runCatching { URI(relay).host }.getOrNull() ?: relay
}

class PairInputs(
    val name: String,
    val pubkey: ByteArray,
    val approvalPubkey: ByteArray,
    val watchApprovalPubkey: ByteArray,
    val roomSecret: ByteArray,
)

object PairV2 {
    const val MAX_NAME_BYTES = 100
    const val AUTH_V2_PREFIX = "clusty-auth-v2"
    const val WATCH_AUTH_V2_PREFIX = "clusty-watch-auth-v2"

    fun checkRelayUrl(u: String) {
        val url = try {
            URI(u)
        } catch (_: Exception) {
            throw PairingLinkException("The relay address is not a URL.")
        }
        val host = url.host ?: throw PairingLinkException("The relay address has no host.")
        val local = host == "localhost" || host == "127.0.0.1" || host == "[::1]" || host == "::1"
        val scheme = url.scheme?.lowercase()
        if (scheme != "wss" && !(scheme == "ws" && local)) throw PairingLinkException("The relay must use wss://.")
        if (url.rawUserInfo != null || url.rawQuery != null || url.rawFragment != null) {
            throw PairingLinkException("The relay address must not carry a login, query or fragment.")
        }
    }

    /** Parses `clusty://pair?v=2&relay=...&rs=...&pid=...&s=...&exp=...`. */
    fun parse(text: String, nowS: Long = System.currentTimeMillis() / 1000): PairQr {
        val uri = try {
            URI(text.trim())
        } catch (_: Exception) {
            throw PairingLinkException("That is not a Clusty pairing link.")
        }
        if (uri.scheme?.lowercase() != "clusty" || uri.host != "pair") throw PairingLinkException("That is not a Clusty pairing link.")
        val params = HashMap<String, MutableList<String>>()
        for (part in (uri.rawQuery ?: "").split('&')) {
            if (part.isEmpty()) continue
            val i = part.indexOf('=')
            val k = URLDecoder.decode(if (i < 0) part else part.substring(0, i), "UTF-8")
            val v = URLDecoder.decode(if (i < 0) "" else part.substring(i + 1), "UTF-8")
            params.getOrPut(k) { ArrayList() }.add(v)
        }
        fun g(k: String): String {
            val all = params[k]
            if (all == null || all.size != 1) throw PairingLinkException("The pairing link is missing or repeats \"$k\".")
            return all[0]
        }
        if (g("v") != "2") throw PairingLinkException("This pairing link is from a newer or older Clusty. Update the app.")
        val relay = g("relay")
        checkRelayUrl(relay)
        fun strict(k: String, n: Int): ByteArray {
            val v = g(k)
            if (!Regex("^[A-Za-z0-9_-]+$").matches(v)) throw PairingLinkException("The pairing link field \"$k\" is malformed.")
            val b = Bytes.fromB64(v)
            if (b.size != n) throw PairingLinkException("The pairing link field \"$k\" has the wrong size.")
            return b
        }
        val rs = strict("rs", 32)
        val pid = strict("pid", 16)
        val s = strict("s", 32)
        val expS = g("exp")
        if (!Regex("^\\d{1,12}$").matches(expS)) throw PairingLinkException("The pairing link has a bad expiry.")
        val exp = expS.toLong()
        if (exp < nowS) throw PairingLinkException("That code expired. Run the pair command again, it is good for 5 minutes.")
        if (exp > nowS + 600) throw PairingLinkException("This pairing link claims to be valid for too long. Run the pair command again.")
        return PairQr(relay, rs, pid, s, exp)
    }

    /**
     * mac = HMAC-SHA256(key = s, lp("clusty/v2 pair-mac") || lp(pid) || lp(rs) || lp(phoneStatic) ||
     *   lp(pubkey) || lp(approvalPubkey) || lp(watchApprovalPubkey) || lp(roomSecret) || lp(utf8(name)))
     */
    fun pairMac(s: ByteArray, pid: ByteArray, rs: ByteArray, phoneStatic: ByteArray, k: PairInputs): ByteArray =
        Crypto.hmacSha256(
            s,
            Bytes.concat(
                Bytes.lp("clusty/v2 pair-mac"), Bytes.lp(pid), Bytes.lp(rs), Bytes.lp(phoneStatic),
                Bytes.lp(k.pubkey), Bytes.lp(k.approvalPubkey), Bytes.lp(k.watchApprovalPubkey), Bytes.lp(k.roomSecret),
                Bytes.lp(Bytes.utf8(k.name)),
            ),
        )

    fun checkInputs(k: PairInputs) {
        for ((n, v) in listOf("pubkey" to k.pubkey, "approvalPubkey" to k.approvalPubkey, "watchApprovalPubkey" to k.watchApprovalPubkey)) {
            require(v.size == 65 && v[0] == 0x04.toByte()) { "$n must be a 65-byte X9.63 P-256 key" }
        }
        require(
            !k.pubkey.contentEquals(k.approvalPubkey) && !k.pubkey.contentEquals(k.watchApprovalPubkey) &&
                !k.approvalPubkey.contentEquals(k.watchApprovalPubkey),
        ) { "the three keys must differ" }
        require(k.roomSecret.size == 32) { "roomSecret must be 32 bytes" }
        val nb = Bytes.utf8(k.name).size
        require(nb in 1..MAX_NAME_BYTES) { "name must be 1 to 100 UTF-8 bytes" }
    }

    /** Phone side: the message 3 payload bytes (JSON, UTF-8). */
    fun buildPairPayload(qr: PairQr, phoneStatic: ByteArray, k: PairInputs): ByteArray {
        checkInputs(k)
        val o = buildJsonObject {
            put("t", "pair")
            put("v", 2)
            put("name", k.name)
            put("pubkey", Bytes.b64(k.pubkey))
            put("approvalPubkey", Bytes.b64(k.approvalPubkey))
            put("watchApprovalPubkey", Bytes.b64(k.watchApprovalPubkey))
            put("roomSecret", Bytes.b64url(k.roomSecret))
            put("mac", Bytes.b64(pairMac(qr.s, qr.pid, qr.rs, phoneStatic, k)))
        }
        return Bytes.utf8(o.toString())
    }

    /** 6-digit SAS: SHA-256(lp("clusty/v2 sas") || lp(h)), first 4 bytes big-endian, mod 1 000 000, zero padded. */
    fun sas(handshakeHash: ByteArray): String {
        val d = Crypto.sha256(Bytes.concat(Bytes.lp("clusty/v2 sas"), Bytes.lp(handshakeHash)))
        return (Bytes.readU32be(d, 0) % 1_000_000L).toString().padStart(6, '0')
    }

    /** v1 auth string with the certificate fingerprint replaced by hex(handshake hash). */
    fun authMessage(nonce: String, handshakeHash: ByteArray, deviceId: String): String =
        "$AUTH_V2_PREFIX|$nonce|${Bytes.hex(handshakeHash)}|$deviceId"

    fun watchAuthMessage(nonce: String, handshakeHash: ByteArray, deviceId: String): String =
        "$WATCH_AUTH_V2_PREFIX|$nonce|${Bytes.hex(handshakeHash)}|$deviceId"
}

class PairingLinkException(message: String) : Exception(message)
