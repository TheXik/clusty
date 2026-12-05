package dev.clusty.app.pairing

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.relay.PairQr
import dev.clusty.app.relay.PairV2
import dev.clusty.app.relay.PairingLinkException
import java.net.URI
import java.net.URLDecoder

/** The three P-256 public keys registered at pairing, 65-byte X9.63 each. Same as iOS PairKeys. */
class PairKeys(val pubkey: ByteArray, val approval: ByteArray, val watch: ByteArray)

/**
 * v1 direct pairing link: `pajama://pair?h=<magicdns>&ip=<100.x>&p=7878&fp=<sha256 hex>&s=<secret b64url>&exp=<unix>`.
 * Same rules as ios/Pajama/Pairing/PairingInfo.swift (tailnet hosts only, expiry at most 600 s ahead).
 */
data class PairingOffer(
    val host: String,
    val ip: String?,
    val port: Int,
    /** Lowercase hex SHA-256 of the bridge certificate DER. */
    val fingerprint: String,
    val secret: ByteArray,
    /** The `s` string exactly as scanned (base64url), the SAS covers it. */
    val secretString: String,
    val expiresAtS: Long,
) {
    val isExpired: Boolean get() = expiresAtS < System.currentTimeMillis() / 1000
    val macName: String get() = host.substringBefore('.')
    val shortFingerprint: String get() = fingerprint.take(16).chunked(4).joinToString(" ")
    val hosts: List<String> get() = listOf(host) + listOfNotNull(ip)

    /** mac = HMAC-SHA256(key: secret, pubkey || approvalPubkey || watchApprovalPubkey), base64. */
    fun mac(keys: PairKeys): String = Bytes.b64(Crypto.hmacSha256(secret, keys.pubkey, keys.approval, keys.watch))

    /** sha256("pajama-sas-v1|fp|b64(pub)|b64(approval)|b64(watch)|s"), first 4 bytes big-endian mod 1e6. */
    fun sas(keys: PairKeys): String {
        val msg = "pajama-sas-v1|$fingerprint|${Bytes.b64(keys.pubkey)}|${Bytes.b64(keys.approval)}|${Bytes.b64(keys.watch)}|$secretString"
        val h = Crypto.sha256(Bytes.utf8(msg))
        return (Bytes.readU32be(h) % 1_000_000L).toString().padStart(6, '0')
    }

    companion object {
        fun parse(text: String, nowS: Long = System.currentTimeMillis() / 1000): PairingOffer {
            val uri = try {
                URI(text.trim())
            } catch (_: Exception) {
                throw PairingLinkException("That is not a Clusty pairing link.")
            }
            if (uri.scheme?.lowercase() != "pajama" || !(uri.host == "pair" || (uri.path ?: "").contains("pair"))) {
                throw PairingLinkException("That is not a Clusty pairing link.")
            }
            val q = HashMap<String, String>()
            for (part in (uri.rawQuery ?: "").split('&')) {
                val i = part.indexOf('=')
                if (i <= 0) continue
                val k = URLDecoder.decode(part.substring(0, i), "UTF-8")
                if (k !in q) q[k] = URLDecoder.decode(part.substring(i + 1), "UTF-8")
            }
            fun missing(k: String): Nothing = throw PairingLinkException("The pairing link is missing \"$k\". Run the pair command again.")
            val h = q["h"]?.takeIf { it.isNotEmpty() } ?: missing("h")
            val fp = q["fp"]?.let(::normalizeFingerprint)?.takeIf { it.length == 64 } ?: missing("fp")
            val sStr = q["s"] ?: missing("s")
            val secret = runCatching { Bytes.fromB64(sStr) }.getOrNull()?.takeIf { it.size >= 16 } ?: missing("s")
            val exp = q["exp"]?.toDoubleOrNull()?.toLong() ?: missing("exp")
            val host = h.lowercase()
            if (!(host.endsWith(".ts.net") || isTailscaleIp(host))) {
                throw PairingLinkException("\"$h\" is not a Tailscale address. Direct mode only pairs with a computer on your tailnet.")
            }
            val ip = q["ip"]?.takeIf { it.isNotEmpty() }
            if (ip != null && !isTailscaleIp(ip)) throw PairingLinkException("\"$ip\" is not a Tailscale address.")
            if (exp > nowS + 600) throw PairingLinkException("This pairing link claims to be valid for too long. Run the pair command again.")
            return PairingOffer(host, ip, q["p"]?.toIntOrNull() ?: 7878, fp, secret, sStr, exp)
        }

        fun normalizeFingerprint(s: String): String = s.lowercase().filter { it.isDigit() || it in 'a'..'f' }

        /** 100.64.0.0/10, the range Tailscale assigns. */
        fun isTailscaleIp(s: String): Boolean {
            val parts = s.split('.')
            if (parts.size != 4) return false
            val n = parts.map { it.toIntOrNull()?.takeIf { v -> v in 0..255 && it == v.toString() } ?: return false }
            return n[0] == 100 && n[1] in 64..127
        }
    }
}

/** What a scanned QR or pasted link is. */
sealed interface PairingLink {
    data class Direct(val offer: PairingOffer) : PairingLink
    data class Relay(val qr: PairQr) : PairingLink

    val expiresAtS: Long get() = when (this) {
        is Direct -> offer.expiresAtS
        is Relay -> qr.exp
    }

    /** Where it points, for the confirm card. */
    val target: String get() = when (this) {
        is Direct -> offer.host
        is Relay -> qr.relayHost
    }

    companion object {
        fun parse(text: String, nowS: Long = System.currentTimeMillis() / 1000): PairingLink {
            val t = text.trim()
            return when {
                t.startsWith("clusty:", ignoreCase = true) -> Relay(PairV2.parse(t, nowS))
                t.startsWith("pajama:", ignoreCase = true) -> {
                    val o = PairingOffer.parse(t, nowS)
                    if (o.expiresAtS < nowS) throw PairingLinkException("That code expired. Run the pair command again, it is good for 5 minutes.")
                    Direct(o)
                }
                else -> throw PairingLinkException("That is not a Clusty pairing link.")
            }
        }
    }
}
