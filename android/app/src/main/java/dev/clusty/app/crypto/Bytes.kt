package dev.clusty.app.crypto

import java.security.SecureRandom
import java.util.Base64

/** Byte helpers shared by every wire module. Same rules as relay/client/src/bytes.ts. */
object Bytes {
    private val rng = SecureRandom()

    fun utf8(s: String): ByteArray = s.toByteArray(Charsets.UTF_8)

    /** Strict UTF-8 decode: throws on malformed input instead of inserting U+FFFD. */
    fun fromUtf8Strict(b: ByteArray): String {
        val dec = Charsets.UTF_8.newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        return dec.decode(java.nio.ByteBuffer.wrap(b)).toString()
    }

    fun concat(vararg parts: ByteArray): ByteArray {
        val out = ByteArray(parts.sumOf { it.size })
        var o = 0
        for (p in parts) {
            p.copyInto(out, o)
            o += p.size
        }
        return out
    }

    /** Length prefix: 2-byte big-endian length, then the bytes. Every derived message field uses it. */
    fun lp(x: ByteArray): ByteArray {
        require(x.size <= 0xffff) { "lp: field too long" }
        val out = ByteArray(2 + x.size)
        out[0] = (x.size ushr 8).toByte()
        out[1] = (x.size and 0xff).toByte()
        x.copyInto(out, 2)
        return out
    }

    fun lp(s: String): ByteArray = lp(utf8(s))

    fun u32be(n: Long): ByteArray = byteArrayOf(
        (n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte(),
    )

    fun readU32be(b: ByteArray, off: Int = 0): Long =
        ((b[off].toLong() and 0xff) shl 24) or ((b[off + 1].toLong() and 0xff) shl 16) or
            ((b[off + 2].toLong() and 0xff) shl 8) or (b[off + 3].toLong() and 0xff)

    fun hex(b: ByteArray): String {
        val sb = StringBuilder(b.size * 2)
        for (x in b) {
            sb.append(HEX[(x.toInt() ushr 4) and 0xf])
            sb.append(HEX[x.toInt() and 0xf])
        }
        return sb.toString()
    }

    fun fromHex(s: String): ByteArray {
        require(s.length % 2 == 0 && s.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) { "bad hex" }
        return ByteArray(s.length / 2) { i -> s.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    /** Standard base64 with padding. */
    fun b64(b: ByteArray): String = Base64.getEncoder().encodeToString(b)

    /** base64url without padding (RFC 4648 section 5). */
    fun b64url(b: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(b)

    /** Decodes standard or url-safe base64, padding optional. Throws on any other character. */
    fun fromB64(s: String): ByteArray {
        require(Regex("^[A-Za-z0-9+/_-]*={0,2}$").matches(s)) { "bad base64" }
        val t = s.trimEnd('=').replace('-', '+').replace('_', '/')
        require(t.length % 4 != 1) { "bad base64 length" }
        return Base64.getDecoder().decode(t + "=".repeat((4 - t.length % 4) % 4))
    }

    /** Constant time for equal lengths. */
    fun equal(a: ByteArray, b: ByteArray): Boolean = java.security.MessageDigest.isEqual(a, b)

    fun random(n: Int): ByteArray = ByteArray(n).also { rng.nextBytes(it) }

    fun fill(n: Int, b: Int): ByteArray = ByteArray(n) { b.toByte() }

    private const val HEX = "0123456789abcdef"
}
