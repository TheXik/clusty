package dev.clusty.app

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Bytes.fromHex
import dev.clusty.app.pairing.PairKeys
import dev.clusty.app.pairing.PairingLink
import dev.clusty.app.pairing.PairingOffer
import dev.clusty.app.relay.PairV2
import dev.clusty.app.relay.PairingLinkException
import dev.clusty.app.wire.WireMessage
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

/** v1 pairing vector (PLAN.md), the signed strings, and the DER signature format the bridge verifies. */
class WireSignTest {
    private val f = Fixtures.json("v1/pairing.json").jsonObject
    private fun s(k: String) = f[k]!!.jsonPrimitive.content

    @Test
    fun v1PairingVectorMacAndSas() {
        val keys = PairKeys(fromHex(s("pubkey")), fromHex(s("approvalPubkey")), fromHex(s("watchApprovalPubkey")))
        val now = 1_800_000_000L
        val offer = PairingOffer.parse("pajama://pair?h=mac.tail0c0ffee.ts.net&ip=100.101.7.42&p=7878&fp=${s("fp")}&s=${s("s")}&exp=${now + 300}", now)
        assertEquals(s("secretHex"), Bytes.hex(offer.secret))
        assertEquals(s("mac"), offer.mac(keys))
        assertEquals(s("sas"), offer.sas(keys))
        val a = f["authMessage"]!!.jsonObject
        assertEquals(a["expect"]!!.jsonPrimitive.content, WireMessage.auth(a["nonce"]!!.jsonPrimitive.content, s("fp"), a["deviceId"]!!.jsonPrimitive.content))
    }

    @Test
    fun v1LinkRulesMatchIos() {
        val now = 1_800_000_000L
        val fp = "ab".repeat(32)
        fun url(h: String, exp: Long = now + 300, ip: String = "") = "pajama://pair?h=$h$ip&p=7878&fp=$fp&s=${s("s")}&exp=$exp"
        PairingOffer.parse(url("100.64.0.1"), now)
        assertThrows(PairingLinkException::class.java) { PairingOffer.parse(url("evil.example.com"), now) }
        assertThrows(PairingLinkException::class.java) { PairingOffer.parse(url("100.128.0.1"), now) }
        assertThrows(PairingLinkException::class.java) { PairingOffer.parse(url("mac.tail.ts.net", ip = "&ip=192.168.1.2"), now) }
        assertThrows(PairingLinkException::class.java) { PairingOffer.parse(url("mac.tail.ts.net", exp = now + 601), now) }
        assertThrows(PairingLinkException::class.java) { PairingLink.parse(url("mac.tail.ts.net", exp = now - 1), now) }
        assertTrue(PairingLink.parse(url("mac.tail.ts.net"), now) is PairingLink.Direct)
        assertThrows(PairingLinkException::class.java) { PairingLink.parse("https://example.com", now) }
    }

    @Test
    fun signedStringsAreByteForByteTheIosOnes() {
        val bytes = Bytes.utf8("pajama-action-v1\nclose_tab\n{\"tabId\":\"t3\"}")
        val digest = Bytes.hex(dev.clusty.app.crypto.Crypto.sha256(bytes))
        assertEquals("pajama-approve-v1|ap1|$digest|true", WireMessage.approve("ap1", bytes, true))
        assertEquals("pajama-approve-v1|ap1|$digest|false", WireMessage.approve("ap1", bytes, false))
        assertEquals("pajama-mac-v1|ch1|n1|clipboard.get", WireMessage.mac("ch1", "n1", "clipboard.get"))
        assertEquals("clusty-auth-v2|n0|${"ab".repeat(32)}|dev1", PairV2.authMessage("n0", ByteArray(32) { 0xab.toByte() }, "dev1"))
    }

    /** Android Keystore signs with the same JCA algorithm. Its output is DER, like iOS `derRepresentation`. */
    @Test
    fun p256Sha256SignatureIsDerAndVerifies() {
        val g = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
        val kp = g.generateKeyPair()
        val msg = Bytes.utf8(WireMessage.auth("nonce", "ab".repeat(32), "dev1"))
        val der = Signature.getInstance("SHA256withECDSA").apply { initSign(kp.private); update(msg) }.sign()
        assertEquals(0x30, der[0].toInt() and 0xff)
        assertEquals(der.size - 2, der[1].toInt() and 0xff)
        assertTrue(Signature.getInstance("SHA256withECDSA").apply { initVerify(kp.public); update(msg) }.verify(der))
        val x963 = dev.clusty.app.security.DeviceKeys.x963(kp.public as ECPublicKey)
        assertEquals(65, x963.size)
        assertEquals(4, x963[0].toInt())
    }
}
