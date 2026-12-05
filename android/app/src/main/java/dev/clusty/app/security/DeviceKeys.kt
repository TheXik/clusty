package dev.clusty.app.security

import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/**
 * Which P-256 key. Three per paired machine, like the three Secure Enclave keys on iOS
 * (PLAN.md "Approval keys"). Private keys never leave the Android Keystore (StrongBox when the
 * phone has one).
 */
enum class KeyRole(val raw: String) {
    /** Signs the auth challenge on every connection. Needs a user unlock in the last 300 s. */
    Auth("device-key-p256"),
    /** Signs agent approvals and Mac reads only. Every single use needs a BiometricPrompt. */
    Approval("approval-key-p256"),
    /**
     * Registered at pairing because the protocol needs three distinct keys. On iOS it signs decisions
     * from the paired watch. Android has no watch relay, so this key is never used to sign.
     */
    Watch("watch-approval-key-p256"),
}

object DeviceKeys {
    private const val STORE = "AndroidKeyStore"
    const val AUTH_REUSE_S = 300

    fun alias(role: KeyRole, slot: String) = "clusty.${role.raw}.$slot"

    private fun ks(): KeyStore = KeyStore.getInstance(STORE).apply { load(null) }

    fun exists(role: KeyRole, slot: String): Boolean = ks().containsAlias(alias(role, slot))

    /** Creates the key and returns its 65-byte X9.63 public key. Replaces a leftover with the same alias. */
    fun create(ctx: Context, role: KeyRole, slot: String): ByteArray {
        delete(role, slot)
        val strongBox = Build.VERSION.SDK_INT >= 28 && ctx.packageManager.hasSystemFeature(PackageManager.FEATURE_STRONGBOX_KEYSTORE)
        return try {
            generate(role, slot, strongBox)
        } catch (e: StrongBoxUnavailableException) {
            generate(role, slot, false)
        } catch (e: java.security.ProviderException) {
            if (strongBox) generate(role, slot, false) else throw e
        }
    }

    /** True when the private key lives in StrongBox (a separate secure chip). */
    fun isStrongBox(ctx: Context, role: KeyRole, slot: String): Boolean = runCatching {
        val key = privateKey(role, slot)
        val factory = java.security.KeyFactory.getInstance(key.algorithm, STORE)
        val info = factory.getKeySpec(key, android.security.keystore.KeyInfo::class.java)
        if (Build.VERSION.SDK_INT >= 31) info.securityLevel == KeyProperties.SECURITY_LEVEL_STRONGBOX else false
    }.getOrDefault(false)

    private fun generate(role: KeyRole, slot: String, strongBox: Boolean): ByteArray {
        val b = KeyGenParameterSpec.Builder(alias(role, slot), KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
        if (strongBox) b.setIsStrongBoxBacked(true)
        when (role) {
            KeyRole.Auth -> {
                b.setUserAuthenticationRequired(true)
                if (Build.VERSION.SDK_INT >= 30) {
                    b.setUserAuthenticationParameters(AUTH_REUSE_S, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
                } else {
                    @Suppress("DEPRECATION")
                    b.setUserAuthenticationValidityDurationSeconds(AUTH_REUSE_S)
                }
            }
            KeyRole.Approval -> {
                b.setUserAuthenticationRequired(true)
                // Per use: a key bound to one BiometricPrompt (CryptoObject) for every signature.
                if (Build.VERSION.SDK_INT >= 30) {
                    b.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL)
                } else {
                    @Suppress("DEPRECATION")
                    b.setUserAuthenticationValidityDurationSeconds(-1)
                }
                b.setInvalidatedByBiometricEnrollment(true)
            }
            KeyRole.Watch -> {}
        }
        val g = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, STORE)
        g.initialize(b.build())
        return x963(g.generateKeyPair().public as ECPublicKey)
    }

    fun publicKey(role: KeyRole, slot: String): ByteArray =
        x963(ks().getCertificate(alias(role, slot))?.publicKey as? ECPublicKey ?: throw MissingKeyException())

    fun privateKey(role: KeyRole, slot: String): PrivateKey =
        ks().getKey(alias(role, slot), null) as? PrivateKey ?: throw MissingKeyException()

    /** A Signature ready for signing. For the approval key it must go through BiometricPrompt's CryptoObject. */
    fun signature(role: KeyRole, slot: String): Signature =
        Signature.getInstance("SHA256withECDSA").apply { initSign(privateKey(role, slot)) }

    fun delete(role: KeyRole, slot: String) {
        runCatching { ks().deleteEntry(alias(role, slot)) }
    }

    /** Deletes the three keys of one machine. Never touches another machine's keys. */
    fun deleteAll(slot: String) = KeyRole.entries.forEach { delete(it, slot) }

    /** 65-byte X9.63 uncompressed encoding `04 || X || Y`, as iOS `x963Representation`. */
    fun x963(pub: ECPublicKey): ByteArray {
        fun fixed(b: java.math.BigInteger): ByteArray {
            val raw = b.toByteArray()
            return when {
                raw.size == 32 -> raw
                raw.size > 32 -> raw.copyOfRange(raw.size - 32, raw.size)
                else -> ByteArray(32 - raw.size) + raw
            }
        }
        return byteArrayOf(0x04) + fixed(pub.w.affineX) + fixed(pub.w.affineY)
    }
}

class MissingKeyException : Exception("This phone has no key for that machine. Pair again.")
