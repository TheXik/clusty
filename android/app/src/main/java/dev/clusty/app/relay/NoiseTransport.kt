package dev.clusty.app.relay

import dev.clusty.app.crypto.Bytes

/**
 * Noise transport framing for Clusty v2 (docs/relay-protocol.md section 10), port of transport.ts.
 * One WebSocket binary message = one Noise transport message = one chunk.
 * Chunk plaintext: [header u8][data]. Header bit 0x80 = MORE, low 7 bits = type. Type 0x01 is one v1 JSON
 * message. Any other type is fatal. Each direction rekeys after every 4096 messages, counted on both sides.
 */
class NoiseTransport(r: HandshakeResult, chunkSize: Int = MAX_CHUNK_DATA) {
    val handshakeHash: ByteArray = r.handshakeHash
    val remoteStatic: ByteArray = r.remoteStatic
    private val send = r.send
    private val recv = r.recv
    private var sent = 0L
    private var received = 0L
    private val parts = ArrayList<ByteArray>()
    private var partBytes = 0
    private var partType = 0
    private val chunkSize = minOf(chunkSize, MAX_CHUNK_DATA).also { require(it >= 1) { "chunkSize must be positive" } }

    private fun encryptChunk(pt: ByteArray): ByteArray {
        val ct = send.encryptWithAd(ByteArray(0), pt)
        sent++
        if (sent % REKEY_INTERVAL == 0L) send.rekey()
        return ct
    }

    /** Encrypts one JSON message into one or more ciphertexts, each its own WS binary message. */
    fun encodeJson(text: String): List<ByteArray> = encode(TYPE_JSON, Bytes.utf8(text))

    fun encode(type: Int, data: ByteArray): List<ByteArray> {
        require(type in 1..0x7f) { "bad frame type" }
        if (data.size > MAX_MESSAGE_BYTES) throw TransportException("message too large")
        val out = ArrayList<ByteArray>()
        var off = 0
        do {
            val n = minOf(chunkSize, data.size - off)
            val more = off + n < data.size
            val pt = ByteArray(1 + n)
            pt[0] = (type or (if (more) FLAG_MORE else 0)).toByte()
            data.copyInto(pt, 1, off, off + n)
            out.add(encryptChunk(pt))
            off += n
        } while (off < data.size)
        return out
    }

    /**
     * Decrypts one ciphertext. Returns the whole message once its last chunk arrived, else null.
     * Throws [TransportException] on a bad tag, an unknown type, a type change mid-message or an
     * oversize message: the caller must then close the session.
     */
    fun decode(ct: ByteArray): Pair<Int, ByteArray>? {
        if (ct.size > NoiseConst.MAX_NOISE_MESSAGE) throw TransportException("ciphertext too long")
        val pt = try {
            recv.decryptWithAd(ByteArray(0), ct)
        } catch (_: NoiseException) {
            throw TransportException("decryption failed")
        }
        received++
        if (received % REKEY_INTERVAL == 0L) recv.rekey()
        if (pt.isEmpty()) throw TransportException("empty chunk")
        val type = pt[0].toInt() and 0x7f
        val more = (pt[0].toInt() and FLAG_MORE) != 0
        if (type != TYPE_JSON) throw TransportException("unknown frame type")
        if (parts.isNotEmpty() && type != partType) throw TransportException("type changed mid-message")
        partType = type
        partBytes += pt.size - 1
        if (partBytes > MAX_MESSAGE_BYTES) throw TransportException("message too large")
        parts.add(pt.copyOfRange(1, pt.size))
        if (more) return null
        val data = Bytes.concat(*parts.toTypedArray())
        parts.clear()
        partBytes = 0
        return type to data
    }

    /** decode() for JSON messages: the UTF-8 text once complete, null while chunks are pending. */
    fun decodeText(ct: ByteArray): String? {
        val m = decode(ct) ?: return null
        return try {
            Bytes.fromUtf8Strict(m.second)
        } catch (_: Exception) {
            throw TransportException("invalid utf-8")
        }
    }

    companion object {
        const val TYPE_JSON = 0x01
        const val FLAG_MORE = 0x80
        /** 65535 - 16 (tag) - 1 (header). */
        const val MAX_CHUNK_DATA = NoiseConst.MAX_NOISE_MESSAGE - NoiseConst.TAGLEN - 1
        const val MAX_MESSAGE_BYTES = 8 * 1024 * 1024
        const val REKEY_INTERVAL = 4096L
    }
}

class TransportException(message: String) : Exception(message)
