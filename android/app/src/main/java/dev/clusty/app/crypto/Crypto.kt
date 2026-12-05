package dev.clusty.app.crypto

import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.macs.HMac
import org.bouncycastle.crypto.modes.ChaCha20Poly1305
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.crypto.params.KeyParameter
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.bouncycastle.math.ec.rfc7748.X25519

/**
 * The primitives the relay protocol needs, through BouncyCastle's lightweight API so they behave the
 * same on every Android version (the platform has no X25519 or Ed25519 before API 33).
 */
object Crypto {
    fun sha256(vararg parts: ByteArray): ByteArray {
        val d = SHA256Digest()
        for (p in parts) d.update(p, 0, p.size)
        return ByteArray(32).also { d.doFinal(it, 0) }
    }

    fun hmacSha256(key: ByteArray, vararg parts: ByteArray): ByteArray {
        val m = HMac(SHA256Digest())
        m.init(KeyParameter(key))
        for (p in parts) m.update(p, 0, p.size)
        return ByteArray(32).also { m.doFinal(it, 0) }
    }

    /** RFC 5869 HKDF-SHA256 (extract then expand). Not the Noise HKDF. */
    fun hkdf(ikm: ByteArray, salt: ByteArray, info: String, len: Int = 32): ByteArray {
        val g = HKDFBytesGenerator(SHA256Digest())
        g.init(HKDFParameters(ikm, salt, Bytes.utf8(info)))
        return ByteArray(len).also { g.generateBytes(it, 0, len) }
    }

    // X25519 (RFC 7748)

    class X25519KeyPair(val secretKey: ByteArray, val publicKey: ByteArray)

    fun x25519FromSecret(secret: ByteArray): X25519KeyPair {
        require(secret.size == 32) { "x25519 secret must be 32 bytes" }
        val pub = ByteArray(32)
        X25519.generatePublicKey(secret, 0, pub, 0)
        return X25519KeyPair(secret.copyOf(), pub)
    }

    fun x25519Generate(): X25519KeyPair = x25519FromSecret(Bytes.random(32))

    /** X25519 with the all-zero output (low-order peer key) rejected, as the spec requires. */
    fun x25519(secret: ByteArray, peerPublic: ByteArray): ByteArray {
        require(peerPublic.size == 32) { "bad x25519 public key length" }
        val out = ByteArray(32)
        if (!X25519.calculateAgreement(secret, 0, peerPublic, 0, out, 0)) throw CryptoException("x25519 produced the zero point")
        return out
    }

    // Ed25519 (RFC 8032), a private key is its 32-byte seed

    fun ed25519Public(seed: ByteArray): ByteArray = Ed25519PrivateKeyParameters(seed, 0).generatePublicKey().encoded

    fun ed25519Sign(seed: ByteArray, message: ByteArray): ByteArray {
        val s = Ed25519Signer()
        s.init(true, Ed25519PrivateKeyParameters(seed, 0))
        s.update(message, 0, message.size)
        return s.generateSignature()
    }

    fun ed25519Verify(publicKey: ByteArray, message: ByteArray, sig: ByteArray): Boolean = try {
        val v = Ed25519Signer()
        v.init(false, Ed25519PublicKeyParameters(publicKey, 0))
        v.update(message, 0, message.size)
        v.verifySignature(sig)
    } catch (_: Exception) {
        false
    }

    // ChaCha20-Poly1305 (RFC 8439), 12-byte nonce, 16-byte tag appended

    fun chachaSeal(key: ByteArray, nonce: ByteArray, ad: ByteArray, pt: ByteArray): ByteArray {
        val c = ChaCha20Poly1305()
        c.init(true, AEADParameters(KeyParameter(key), 128, nonce, ad))
        val out = ByteArray(c.getOutputSize(pt.size))
        val n = c.processBytes(pt, 0, pt.size, out, 0)
        c.doFinal(out, n)
        return out
    }

    /** Throws [CryptoException] on a bad tag. */
    fun chachaOpen(key: ByteArray, nonce: ByteArray, ad: ByteArray, ct: ByteArray): ByteArray {
        if (ct.size < 16) throw CryptoException("ciphertext too short")
        return try {
            val c = ChaCha20Poly1305()
            c.init(false, AEADParameters(KeyParameter(key), 128, nonce, ad))
            val out = ByteArray(c.getOutputSize(ct.size))
            val n = c.processBytes(ct, 0, ct.size, out, 0)
            c.doFinal(out, n)
            out
        } catch (e: Exception) {
            throw CryptoException("decryption failed")
        }
    }
}

class CryptoException(message: String) : Exception(message)
