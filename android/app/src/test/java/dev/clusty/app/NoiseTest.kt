package dev.clusty.app

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Bytes.fromHex
import dev.clusty.app.crypto.Bytes.hex
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.relay.CipherState
import dev.clusty.app.relay.HandshakeResult
import dev.clusty.app.relay.NoiseException
import dev.clusty.app.relay.NoiseTransport
import dev.clusty.app.relay.TransportException
import dev.clusty.app.relay.XKHandshake
import dev.clusty.app.relay.noiseHkdf2
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

class NoiseTest {
    private val v = Fixtures.json("relay/vectors.json").jsonObject["cacophonyXK"]!!.jsonObject
    private fun s(k: String) = v[k]!!.jsonPrimitive.content

    @Test
    fun cacophonyXkVectorHandshakeHashAndTransport() {
        val ini = XKHandshake(true, fromHex(s("prologue")), Crypto.x25519FromSecret(fromHex(s("initStatic"))),
            rs = fromHex(s("initRemoteStatic")), fixedE = Crypto.x25519FromSecret(fromHex(s("initEphemeral"))))
        val res = XKHandshake(false, fromHex(s("prologue")), Crypto.x25519FromSecret(fromHex(s("respStatic"))),
            fixedE = Crypto.x25519FromSecret(fromHex(s("respEphemeral"))))
        assertEquals(s("initRemoteStatic"), hex(Crypto.x25519FromSecret(fromHex(s("respStatic"))).publicKey))
        val msgs = v["messages"]!!.jsonArray.map { (it as JsonArray).let { p -> p[0].jsonPrimitive.content to p[1].jsonPrimitive.content } }
        for (i in 0 until 3) {
            val (pl, ct) = msgs[i]
            val (w, r) = if (i % 2 == 0) ini to res else res to ini
            val out = w.writeMessage(fromHex(pl))
            assertEquals("handshake message $i", ct, hex(out))
            assertEquals(pl, hex(r.readMessage(out)))
        }
        val a = ini.finish()
        val b = res.finish()
        assertEquals(s("handshakeHash"), hex(a.handshakeHash))
        assertEquals(s("handshakeHash"), hex(b.handshakeHash))
        assertEquals(hex(Crypto.x25519FromSecret(fromHex(s("initStatic"))).publicKey), hex(b.remoteStatic))
        for (i in 3 until msgs.size) {
            val (pl, ct) = msgs[i]
            val (w, r) = if (i % 2 == 0) a to b else b to a
            val out = w.send.encryptWithAd(ByteArray(0), fromHex(pl))
            assertEquals("transport message $i", ct, hex(out))
            assertEquals(pl, hex(r.recv.decryptWithAd(ByteArray(0), out)))
        }
    }

    @Test
    fun x25519RejectsLowOrderPoints() {
        val a = Crypto.x25519Generate()
        assertThrows(Exception::class.java) { Crypto.x25519(a.secretKey, ByteArray(32)) }
        assertThrows(Exception::class.java) { Crypto.x25519(a.secretKey, fromHex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800")) }
        val b = Crypto.x25519Generate()
        assertArrayEquals(Crypto.x25519(a.secretKey, b.publicKey), Crypto.x25519(b.secretKey, a.publicKey))
    }

    @Test
    fun noiseHkdfMatchesHmacDefinitionFromTheJdk() {
        val ck = Bytes.random(32)
        val ikm = Bytes.random(32)
        fun hmac(k: ByteArray, d: ByteArray) = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(k, "HmacSHA256")) }.doFinal(d)
        val temp = hmac(ck, ikm)
        val o1 = hmac(temp, byteArrayOf(1))
        val o2 = hmac(temp, o1 + byteArrayOf(2))
        val (a, b) = noiseHkdf2(ck, ikm)
        assertArrayEquals(o1, a)
        assertArrayEquals(o2, b)
    }

    @Test
    fun cipherStateNonceLayoutMatchesJdkChaCha() {
        val k = Bytes.random(32)
        val cs = CipherState(k)
        cs.encryptWithAd(ByteArray(0), Bytes.utf8("skip"))
        val ad = Bytes.utf8("ad")
        val ct = cs.encryptWithAd(ad, Bytes.utf8("hello noise"))
        val nonce = ByteArray(12).also { it[4] = 1 } // 4 zero bytes || u64le(1)
        val c = Cipher.getInstance("ChaCha20-Poly1305")
        c.init(Cipher.DECRYPT_MODE, SecretKeySpec(k, "ChaCha20"), IvParameterSpec(nonce))
        c.updateAAD(ad)
        assertEquals("hello noise", String(c.doFinal(ct)))
    }

    private fun pair(prologue: ByteArray = XKHandshake.clustyPrologue(Bytes.random(16))): Triple<HandshakeResult, HandshakeResult, ByteArray> {
        val bs = Crypto.x25519Generate()
        val ps = Crypto.x25519Generate()
        val ini = XKHandshake(true, prologue, ps, rs = bs.publicKey)
        val res = XKHandshake(false, prologue, bs)
        res.readMessage(ini.writeMessage())
        ini.readMessage(res.writeMessage())
        val payload = res.readMessage(ini.writeMessage(Bytes.utf8("m3")))
        return Triple(ini.finish(), res.finish(), payload)
    }

    @Test
    fun randomKeysAgreeAndMessage3ArrivesWith48ByteFirstMessages() {
        val bs = Crypto.x25519Generate()
        val prologue = XKHandshake.clustyPrologue(Bytes.random(16))
        val ini = XKHandshake(true, prologue, Crypto.x25519Generate(), rs = bs.publicKey)
        val res = XKHandshake(false, prologue, bs)
        val m1 = ini.writeMessage()
        assertEquals(48, m1.size)
        res.readMessage(m1)
        val m2 = res.writeMessage()
        assertEquals(48, m2.size)
        ini.readMessage(m2)
        assertEquals("m3", String(res.readMessage(ini.writeMessage(Bytes.utf8("m3")))))
        assertArrayEquals(ini.finish().handshakeHash, res.finish().handshakeHash)
        assertEquals(26, prologue.size)
    }

    @Test
    fun wrongResponderStaticOrPrologueFails() {
        val bs = Crypto.x25519Generate()
        val pr = XKHandshake.clustyPrologue(Bytes.random(16))
        val ini = XKHandshake(true, pr, Crypto.x25519Generate(), rs = Crypto.x25519Generate().publicKey)
        val res = XKHandshake(false, pr, bs)
        assertThrows(NoiseException::class.java) { res.readMessage(ini.writeMessage()) }
        val ini2 = XKHandshake(true, XKHandshake.clustyPrologue(Bytes.random(16)), Crypto.x25519Generate(), rs = bs.publicKey)
        val res2 = XKHandshake(false, pr, bs)
        assertThrows(NoiseException::class.java) { res2.readMessage(ini2.writeMessage()) }
    }

    @Test
    fun transportChunkingReassemblyTamperAndUnknownType() {
        val (i, r, _) = pair()
        val a = NoiseTransport(i)
        val b = NoiseTransport(r)
        val big = "{\"t\":\"frame\",\"ansi\":\"" + "x".repeat(200_000) + "\"}"
        val chunks = a.encodeJson(big)
        assertEquals((Bytes.utf8(big).size + NoiseTransport.MAX_CHUNK_DATA - 1) / NoiseTransport.MAX_CHUNK_DATA, chunks.size)
        chunks.forEach { assert(it.size <= 65535) }
        var got: String? = null
        for (c in chunks) b.decodeText(c)?.let { got = it }
        assertEquals(big, got)
        // An empty message is still one chunk. Every encoded chunk must be delivered, the nonces count them.
        val empty = a.encodeJson("")
        assertEquals(1, empty.size)
        assertEquals("", b.decodeText(empty[0]))
        val t = a.encodeJson("{\"t\":\"ping\"}")[0]
        t[3] = (t[3].toInt() xor 1).toByte()
        assertThrows(TransportException::class.java) { b.decode(t) }

        val (i2, r2, _) = pair()
        assertThrows(TransportException::class.java) { NoiseTransport(r2).decode(NoiseTransport(i2).encode(0x05, Bytes.utf8("x"))[0]) }
    }

    @Test
    fun transportStaysInSyncAcrossSeveralRekeys() {
        val (i, r, _) = pair()
        val a = NoiseTransport(i, chunkSize = 64)
        val b = NoiseTransport(r, chunkSize = 64)
        val n = NoiseTransport.REKEY_INTERVAL.toInt() * 2 + 7
        for (k in 0 until n) assertEquals("{\"k\":$k}", b.decodeText(a.encodeJson("{\"k\":$k}")[0]))
        for (k in 0 until 10) {
            var m: String? = null
            for (c in b.encodeJson("{\"back\":$k,\"pad\":\"${"y".repeat(150)}\"}")) {
                val partial = a.decodeText(c)
                if (partial != null) m = partial else assertNull(m)
            }
            assertNotNull(m)
        }
    }

    @Test
    fun rekeyChangesTheKey() {
        val k = Bytes.random(32)
        val s1 = CipherState(k)
        val s2 = CipherState(k)
        s1.rekey()
        val ct = s1.encryptWithAd(ByteArray(0), Bytes.utf8("x"))
        assertThrows(NoiseException::class.java) { s2.decryptWithAd(ByteArray(0), ct) }
    }
}
