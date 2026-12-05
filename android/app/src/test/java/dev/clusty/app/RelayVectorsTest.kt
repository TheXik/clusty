package dev.clusty.app

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Bytes.fromHex
import dev.clusty.app.crypto.Bytes.hex
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.push.DecryptedPush
import dev.clusty.app.push.PushRoom
import dev.clusty.app.push.RoomPushDecryptor
import dev.clusty.app.relay.PairInputs
import dev.clusty.app.relay.PairQr
import dev.clusty.app.relay.PairV2
import dev.clusty.app.relay.PairingLinkException
import dev.clusty.app.relay.PushCrypto
import dev.clusty.app.relay.RelayKeys
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLEncoder
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** docs/relay-protocol.md section 12 reference vectors, from protocol-fixtures/relay/vectors.json. */
class RelayVectorsTest {
    private val f = Fixtures.json("relay/vectors.json").jsonObject
    private val input = f["inputs"]!!.jsonObject
    private val expect = f["expect"]!!.jsonObject
    private fun i(k: String) = fromHex(input[k]!!.jsonPrimitive.content)
    private fun e(k: String) = expect[k]!!.jsonPrimitive.content
    private fun eo(k: String) = expect[k]!!.jsonObject
    private fun JsonObject.s(k: String) = this[k]!!.jsonPrimitive.content

    private val bridge = Crypto.x25519FromSecret(i("bridgeStaticSecret"))
    private val phone = Crypto.x25519FromSecret(i("phoneStaticSecret"))
    private val pid = i("pid")
    private val s = i("s")
    private val roomSecret = i("roomSecret")
    private val nonce = i("admissionNonce")
    private val room = RelayKeys.roomId(bridge.publicKey, pid)
    private val keys = RelayKeys.roomKeys(roomSecret, room)

    @Test
    fun allSection12Vectors() {
        assertEquals(e("rs"), hex(bridge.publicKey))
        assertEquals(e("phoneStatic"), hex(phone.publicKey))
        assertEquals(e("roomId"), hex(room))
        assertEquals(e("bridgeVerifier"), hex(RelayKeys.bridgeAdmitKey(bridge.secretKey, room).publicKey))
        assertEquals(e("pairVerifier"), hex(RelayKeys.pairAdmitKey(s, room).publicKey))
        assertEquals(e("phoneVerifier"), hex(keys.phoneAdmit.publicKey))
        assertEquals(e("pushEncKey"), hex(keys.pushEncKey))
        assertEquals(e("collapseKey"), hex(keys.collapseKey))
        assertEquals(e("admitMessagePhone"), hex(RelayKeys.admitMessage("phone", nonce, room)))
        // RFC 8032 Ed25519 is deterministic, so the bytes match exactly.
        val sig = RelayKeys.signAdmission(keys.phoneAdmit, "phone", nonce, room)
        assertEquals(e("admitSignaturePhone"), hex(sig))
        assertTrue(RelayKeys.verifyAdmission(keys.phoneAdmit.publicKey, "phone", nonce, room, sig))
        assertFalse(RelayKeys.verifyAdmission(keys.phoneAdmit.publicKey, "bridge", nonce, room, sig))
        assertFalse(RelayKeys.verifyAdmission(keys.phoneAdmit.publicKey, "phone", Bytes.random(32), room, sig))

        val pm = eo("pairMac")
        val inputs = PairInputs(pm.s("name"), fromHex(pm.s("pubkey")), fromHex(pm.s("approvalPubkey")), fromHex(pm.s("watchApprovalPubkey")), roomSecret)
        assertEquals(pm.s("mac"), Bytes.b64(PairV2.pairMac(s, pid, bridge.publicKey, phone.publicKey, inputs)))

        assertEquals(eo("sas").s("code"), PairV2.sas(fromHex(eo("sas").s("h"))))

        val push = eo("push")
        assertEquals(push.s("ct"), PushCrypto.seal(keys.pushEncKey, room, push.s("plaintext"), fromHex(push.s("nonce"))))
        assertEquals(eo("collapseId").s("id"), PushCrypto.collapseId(keys.collapseKey, eo("collapseId").s("key")))
    }

    @Test
    fun hkdfMatchesRfc5869ByHandWithTheJdk() {
        fun hmac(k: ByteArray, d: ByteArray) = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(k, "HmacSHA256")) }.doFinal(d)
        val prk = hmac(room, roomSecret)
        val okm = hmac(prk, Bytes.utf8("clusty/v2 push-enc") + byteArrayOf(1))
        assertEquals(hex(okm), hex(keys.pushEncKey))
    }

    @Test
    fun pairPayloadIsTheJsonTheBridgeChecks() {
        val qr = PairQr("wss://r.example", bridge.publicKey, pid, s, 0)
        val inputs = PairInputs("Pixel", ByteArray(65) { if (it == 0) 4 else 1 }, ByteArray(65) { if (it == 0) 4 else 2 }, ByteArray(65) { if (it == 0) 4 else 4 }, roomSecret)
        val o = dev.clusty.app.protocol.WireJson.parseToJsonElement(String(PairV2.buildPairPayload(qr, phone.publicKey, inputs))).jsonObject
        assertEquals("pair", o.s("t"))
        assertEquals("2", o["v"]!!.jsonPrimitive.content)
        assertEquals(Bytes.b64url(roomSecret), o.s("roomSecret"))
        assertEquals(Bytes.b64(PairV2.pairMac(s, pid, bridge.publicKey, phone.publicKey, inputs)), o.s("mac"))
        assertThrows(IllegalArgumentException::class.java) {
            PairV2.buildPairPayload(qr, phone.publicKey, PairInputs("x", inputs.pubkey, inputs.pubkey, inputs.watchApprovalPubkey, roomSecret))
        }
        assertThrows(IllegalArgumentException::class.java) {
            PairV2.buildPairPayload(qr, phone.publicKey, PairInputs("", inputs.pubkey, inputs.approvalPubkey, inputs.watchApprovalPubkey, roomSecret))
        }
    }

    @Test
    fun qrV2ParsesAndRefuses() {
        val now = 1_800_000_000L
        fun url(relay: String = "wss://relay.example.com", exp: Long = now + 300, v: String = "2", extra: String = "") =
            "clusty://pair?v=$v&relay=${URLEncoder.encode(relay, "UTF-8")}&rs=${Bytes.b64url(bridge.publicKey)}&pid=${Bytes.b64url(pid)}&s=${Bytes.b64url(s)}&exp=$exp$extra"
        val q = PairV2.parse(url(), now)
        assertEquals("wss://relay.example.com", q.relay)
        assertEquals(hex(bridge.publicKey), hex(q.rs))
        assertEquals(hex(pid), hex(q.pid))
        assertEquals(now + 300, q.exp)
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url(), now + 301) }
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url(exp = now + 601), now) }
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url(relay = "https://relay.example.com"), now) }
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url(relay = "ws://relay.example.com"), now) }
        PairV2.parse(url(relay = "ws://127.0.0.1:8787"), now)
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url(v = "1"), now) }
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url(extra = "&s=${Bytes.b64url(s)}"), now) }
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url().replace("clusty://", "pajama://"), now) }
        assertThrows(PairingLinkException::class.java) { PairV2.parse(url().replace(Bytes.b64url(pid), Bytes.b64url(ByteArray(15))), now) }
    }

    @Test
    fun pushDecryptorTriesEveryRoomAndFallsBackToGeneric() {
        val sealed = PushCrypto.seal(keys.pushEncKey, room, """{"title":"A task finished","body":"Tab 3","ids":{"tabId":"t1"},"quiet":true}""")
        val other = PushRoom(Bytes.random(32), Bytes.random(32), "Other")
        val mine = PushRoom(room, keys.pushEncKey, "Mac")
        val d = RoomPushDecryptor { listOf(other, mine) }
        val opened = d.decrypt(mapOf("c" to sealed, "v" to "2")) as DecryptedPush.Opened
        assertEquals("A task finished", opened.content.title)
        assertEquals("t1", opened.content.ids!!["tabId"])
        assertEquals("Mac", opened.room.machineName)
        assertEquals(DecryptedPush.Generic, RoomPushDecryptor { listOf(other) }.decrypt(mapOf("c" to sealed, "v" to "2")))
        assertEquals(DecryptedPush.Generic, d.decrypt(mapOf("c" to sealed, "v" to "1")))
        assertEquals(DecryptedPush.Generic, d.decrypt(mapOf("c" to "AAAA", "v" to "2")))
        // Bound to the room: the right key with another room id fails.
        assertThrows(Exception::class.java) { PushCrypto.open(keys.pushEncKey, Bytes.random(32), sealed) }
    }
}
