package dev.clusty.app.relay

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.crypto.CryptoException

// Noise_XK_25519_ChaChaPoly_SHA256 (Noise spec rev 34), both roles, port of relay/client/src/noise.ts.
// Initiator = phone, responder = bridge. The responder static is known in advance (pairing QR `rs`).
//   <- s
//   ...
//   -> e, es
//   <- e, ee
//   -> s, se

object NoiseConst {
    const val PROTOCOL_NAME = "Noise_XK_25519_ChaChaPoly_SHA256"
    const val DHLEN = 32
    const val HASHLEN = 32
    const val TAGLEN = 16
    /** Noise hard limit for one message, handshake or transport. */
    const val MAX_NOISE_MESSAGE = 65535
}

class NoiseException(message: String) : Exception(message)

/** Noise HKDF with two outputs (section 4.3 of the Noise spec), HMAC-SHA256 based. */
fun noiseHkdf2(ck: ByteArray, ikm: ByteArray): Pair<ByteArray, ByteArray> {
    val temp = Crypto.hmacSha256(ck, ikm)
    val o1 = Crypto.hmacSha256(temp, byteArrayOf(1))
    val o2 = Crypto.hmacSha256(temp, o1, byteArrayOf(2))
    return o1 to o2
}

/** Nonce = 4 zero bytes || u64le(n). */
private fun nonceBytes(n: ULong): ByteArray {
    val out = ByteArray(12)
    var v = n
    for (i in 0 until 8) {
        out[4 + i] = (v and 0xffu).toByte()
        v = v shr 8
    }
    return out
}

class CipherState(k: ByteArray? = null) {
    private var k: ByteArray? = k?.copyOf()
    var nonce: ULong = 0u
        private set

    fun hasKey(): Boolean = k != null

    fun encryptWithAd(ad: ByteArray, pt: ByteArray): ByteArray {
        val key = k ?: return pt.copyOf()
        if (nonce == ULong.MAX_VALUE) throw NoiseException("nonce exhausted")
        val ct = Crypto.chachaSeal(key, nonceBytes(nonce), ad, pt)
        nonce++
        return ct
    }

    /** Throws on a bad tag. The nonce only advances on success. */
    fun decryptWithAd(ad: ByteArray, ct: ByteArray): ByteArray {
        val key = k ?: return ct.copyOf()
        if (nonce == ULong.MAX_VALUE) throw NoiseException("nonce exhausted")
        val pt = try {
            Crypto.chachaOpen(key, nonceBytes(nonce), ad, ct)
        } catch (_: CryptoException) {
            throw NoiseException("noise: decryption failed")
        }
        nonce++
        return pt
    }

    /** Noise Rekey(): k = first 32 bytes of ENCRYPT(k, 2^64-1, empty, 32 zero bytes). The nonce is kept. */
    fun rekey() {
        val key = k ?: throw NoiseException("rekey without key")
        k = Crypto.chachaSeal(key, nonceBytes(ULong.MAX_VALUE), ByteArray(0), ByteArray(32)).copyOf(32)
    }
}

private class SymmetricState(protocolName: String) {
    var ck: ByteArray
    var h: ByteArray
    var cs = CipherState()

    init {
        val name = Bytes.utf8(protocolName)
        h = if (name.size <= NoiseConst.HASHLEN) ByteArray(NoiseConst.HASHLEN).also { name.copyInto(it) } else Crypto.sha256(name)
        ck = h.copyOf()
    }

    fun mixKey(ikm: ByteArray) {
        val (ck2, k) = noiseHkdf2(ck, ikm)
        ck = ck2
        cs = CipherState(k)
    }

    fun mixHash(data: ByteArray) {
        h = Crypto.sha256(h, data)
    }

    fun encryptAndHash(pt: ByteArray): ByteArray = cs.encryptWithAd(h, pt).also { mixHash(it) }

    fun decryptAndHash(ct: ByteArray): ByteArray {
        val pt = cs.decryptWithAd(h, ct)
        mixHash(ct)
        return pt
    }

    fun split(): Pair<CipherState, CipherState> {
        val (k1, k2) = noiseHkdf2(ck, ByteArray(0))
        return CipherState(k1) to CipherState(k2)
    }
}

class HandshakeResult(
    /** Cipher for messages this side sends. */
    val send: CipherState,
    /** Cipher for messages this side receives. */
    val recv: CipherState,
    /** Final handshake hash h (32 bytes): channel binding for v2 auth signatures and the SAS. */
    val handshakeHash: ByteArray,
    /** Peer static public key. Initiator: rs from the QR. Responder: the phone key from message 3. */
    val remoteStatic: ByteArray,
)

/** One XK handshake. writeMessage and readMessage alternate: msg 1 (i to r), msg 2 (r to i), msg 3 (i to r). */
class XKHandshake(
    private val initiator: Boolean,
    prologue: ByteArray,
    private val s: Crypto.X25519KeyPair,
    rs: ByteArray? = null,
    /** Fixed ephemeral, for test vectors only. Never set in production. */
    private val fixedE: Crypto.X25519KeyPair? = null,
) {
    private val ss = SymmetricState(NoiseConst.PROTOCOL_NAME)
    private var e: Crypto.X25519KeyPair? = null
    private var rs: ByteArray? = rs?.copyOf()
    private var re: ByteArray? = null
    private var step = 0
    private var result: HandshakeResult? = null

    init {
        if (initiator && (rs == null || rs.size != NoiseConst.DHLEN)) throw NoiseException("XK initiator needs the responder static key")
        ss.mixHash(prologue)
        // Pre-message: <- s
        ss.mixHash(if (initiator) this.rs!! else s.publicKey)
    }

    val done: Boolean get() = result != null

    /** True when it is this side's turn to write. */
    val myTurn: Boolean get() = !done && (if (initiator) step != 1 else step == 1)

    /** Handshake hash so far. */
    val h: ByteArray get() = ss.h.copyOf()

    private fun newE(): Crypto.X25519KeyPair = fixedE ?: Crypto.x25519Generate()

    private fun dh(kp: Crypto.X25519KeyPair, pub: ByteArray): ByteArray = try {
        Crypto.x25519(kp.secretKey, pub)
    } catch (e: Exception) {
        throw NoiseException("noise: dh failed")
    }

    fun writeMessage(payload: ByteArray = ByteArray(0)): ByteArray {
        if (!myTurn) throw NoiseException("noise: not our turn to write")
        val out = when (step) {
            0 -> { // -> e, es
                val eph = newE().also { e = it }
                ss.mixHash(eph.publicKey)
                ss.mixKey(dh(eph, rs!!))
                Bytes.concat(eph.publicKey, ss.encryptAndHash(payload))
            }
            1 -> { // <- e, ee
                val eph = newE().also { e = it }
                ss.mixHash(eph.publicKey)
                ss.mixKey(dh(eph, re!!))
                Bytes.concat(eph.publicKey, ss.encryptAndHash(payload))
            }
            else -> { // -> s, se
                val encS = ss.encryptAndHash(s.publicKey)
                ss.mixKey(dh(s, re!!))
                Bytes.concat(encS, ss.encryptAndHash(payload))
            }
        }
        if (out.size > NoiseConst.MAX_NOISE_MESSAGE) throw NoiseException("noise: message too long")
        advance()
        return out
    }

    fun readMessage(msg: ByteArray): ByteArray {
        if (done || myTurn) throw NoiseException("noise: not our turn to read")
        if (msg.size > NoiseConst.MAX_NOISE_MESSAGE) throw NoiseException("noise: message too long")
        val d = NoiseConst.DHLEN
        val t = NoiseConst.TAGLEN
        val payload = when (step) {
            0 -> { // responder reads: e, es
                if (msg.size < d + t) throw NoiseException("noise: message 1 too short")
                val r = msg.copyOfRange(0, d).also { re = it }
                ss.mixHash(r)
                ss.mixKey(dh(s, r))
                ss.decryptAndHash(msg.copyOfRange(d, msg.size))
            }
            1 -> { // initiator reads: e, ee
                if (msg.size < d + t) throw NoiseException("noise: message 2 too short")
                val r = msg.copyOfRange(0, d).also { re = it }
                ss.mixHash(r)
                ss.mixKey(dh(e!!, r))
                ss.decryptAndHash(msg.copyOfRange(d, msg.size))
            }
            else -> { // responder reads: s, se
                if (msg.size < d + t + t) throw NoiseException("noise: message 3 too short")
                val remote = ss.decryptAndHash(msg.copyOfRange(0, d + t))
                rs = remote
                ss.mixKey(dh(e!!, remote))
                ss.decryptAndHash(msg.copyOfRange(d + t, msg.size))
            }
        }
        advance()
        return payload
    }

    private fun advance() {
        step++
        if (step == 3) {
            val (c1, c2) = ss.split()
            result = HandshakeResult(
                send = if (initiator) c1 else c2,
                recv = if (initiator) c2 else c1,
                handshakeHash = ss.h.copyOf(),
                remoteStatic = rs!!.copyOf(),
            )
        }
    }

    fun finish(): HandshakeResult = result ?: throw NoiseException("noise: handshake not complete")

    companion object {
        /** Prologue for every Clusty v2 handshake: UTF-8 "clusty/v2|" followed by the raw 16 pid bytes. */
        fun clustyPrologue(pid: ByteArray): ByteArray {
            require(pid.size == 16) { "pid must be 16 bytes" }
            return Bytes.concat(Bytes.utf8("clusty/v2|"), pid)
        }
    }
}
