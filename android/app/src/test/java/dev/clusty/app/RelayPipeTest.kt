package dev.clusty.app

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.net.PipeClosedException
import dev.clusty.app.net.RawIn
import dev.clusty.app.net.RawSocket
import dev.clusty.app.net.RelayPipe
import dev.clusty.app.net.RelayTarget
import dev.clusty.app.protocol.WireJson
import dev.clusty.app.relay.NoiseTransport
import dev.clusty.app.relay.PairInputs
import dev.clusty.app.relay.PairQr
import dev.clusty.app.relay.PairV2
import dev.clusty.app.relay.RelayKeys
import dev.clusty.app.relay.XKHandshake
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** An in-memory WebSocket: what the phone sends lands in [sentText] and [sentBinary]. */
class FakeSocket : RawSocket {
    val toPhone = Channel<RawIn>(Channel.UNLIMITED)
    override val incoming get() = toPhone
    val sentText = Channel<String>(Channel.UNLIMITED)
    val sentBinary = Channel<ByteArray>(Channel.UNLIMITED)
    var closedWith: Int? = null
    override fun sendText(text: String) = sentText.trySend(text).isSuccess
    override fun sendBinary(bytes: ByteArray) = sentBinary.trySend(bytes).isSuccess
    override fun close(code: Int, reason: String) {
        closedWith = code
    }
}

/**
 * The phone side of a v2 pairing against a scripted relay plus a bridge built from this repo's own
 * Noise responder: admission, the bridge-up wait, XK, the pairing payload and its mac, the SAS on
 * both sides, transport both ways, and the bridge going away.
 */
class RelayPipeTest {
    private val bridgeStatic = Crypto.x25519Generate()
    private val pid = Bytes.random(16)
    private val s = Bytes.random(32)
    private val qr = PairQr("wss://relay.test", bridgeStatic.publicKey, pid, s, 0)
    private val room = RelayKeys.roomId(bridgeStatic.publicKey, pid)
    private val phoneStatic = Crypto.x25519Generate()
    private val roomSecret = Bytes.random(32)
    private val inputs = PairInputs(
        "Pixel 9", ByteArray(65) { if (it == 0) 4 else 1 }, ByteArray(65) { if (it == 0) 4 else 2 },
        ByteArray(65) { if (it == 0) 4 else 3 }, roomSecret,
    )

    @Test
    fun pairingThroughTheRelay() = runBlocking {
        val sock = FakeSocket()
        val target = RelayTarget(qr.relay, qr.rs, qr.pid, phoneStatic, RelayKeys.pairAdmitKey(s, room))
        val phone = async { RelayPipe.handshake(sock, target, PairV2.buildPairPayload(qr, phoneStatic.publicKey, inputs), timeoutMs = 5_000) }

        // Relay: challenge, then check the admission signature against the pairing verifier.
        val nonce = Bytes.random(32)
        sock.toPhone.send(RawIn.Text("""{"t":"challenge","v":2,"nonce":"${Bytes.b64url(nonce)}"}"""))
        val auth = WireJson.parseToJsonElement(withTimeout(2_000) { sock.sentText.receive() }).jsonObject
        assertEquals("auth", auth["t"]!!.jsonPrimitive.content)
        val sig = Bytes.fromB64(auth["sig"]!!.jsonPrimitive.content)
        assertTrue(RelayKeys.verifyAdmission(RelayKeys.pairAdmitKey(s, room).publicKey, "phone", nonce, room, sig))
        sock.toPhone.send(RawIn.Text("""{"t":"ready","v":2,"role":"phone","ch":7,"bridge":false}"""))
        sock.toPhone.send(RawIn.Text("""{"t":"pong","id":"x"}"""))
        sock.toPhone.send(RawIn.Text("""{"t":"bridge","up":true}"""))

        // Bridge: XK responder.
        val res = XKHandshake(false, XKHandshake.clustyPrologue(pid), bridgeStatic)
        val m1 = withTimeout(2_000) { sock.sentBinary.receive() }
        assertEquals(48, m1.size)
        res.readMessage(m1)
        sock.toPhone.send(RawIn.Binary(res.writeMessage()))
        val payload = res.readMessage(withTimeout(2_000) { sock.sentBinary.receive() })
        val hr = res.finish()
        assertArrayEquals(phoneStatic.publicKey, hr.remoteStatic)

        // Bridge checks the pairing payload and its mac exactly like openPairPayload.
        val p = WireJson.parseToJsonElement(String(payload)).jsonObject
        assertEquals("pair", p["t"]!!.jsonPrimitive.content)
        assertArrayEquals(roomSecret, Bytes.fromB64(p["roomSecret"]!!.jsonPrimitive.content))
        assertArrayEquals(PairV2.pairMac(s, pid, bridgeStatic.publicKey, hr.remoteStatic, inputs), Bytes.fromB64(p["mac"]!!.jsonPrimitive.content))

        val pipe = phone.await()
        assertEquals(PairV2.sas(hr.handshakeHash), pipe.sas)
        assertArrayEquals(hr.handshakeHash, pipe.handshakeHash)
        assertEquals("clusty-auth-v2|n1|${Bytes.hex(hr.handshakeHash)}|dev1", pipe.authMessage("n1", "dev1"))

        // Transport both ways, including a message big enough to be chunked.
        val bridge = NoiseTransport(hr)
        val big = """{"t":"frame","sessionId":"s","cols":80,"rows":24,"ansi":"${"x".repeat(150_000)}"}"""
        for (c in bridge.encodeJson("""{"t":"ok","id":"pair","deviceId":"dev1"}""")) sock.toPhone.send(RawIn.Binary(c))
        for (c in bridge.encodeJson(big)) sock.toPhone.send(RawIn.Binary(c))
        assertEquals("""{"t":"ok","id":"pair","deviceId":"dev1"}""", pipe.receiveText())
        assertEquals(big, pipe.receiveText())
        pipe.sendText("""{"t":"auth","deviceId":"dev1","sig":"x"}""")
        assertEquals("""{"t":"auth","deviceId":"dev1","sig":"x"}""", bridge.decodeText(sock.sentBinary.receive()))

        // The relay says the bridge left: the session ends.
        sock.toPhone.send(RawIn.Text("""{"t":"bridge","up":false}"""))
        val e = runCatching { pipe.receiveText() }.exceptionOrNull()
        assertTrue(e is PipeClosedException && e.code == RelayPipe.CLOSE_BRIDGE_GONE)
    }

    @Test
    fun aBridgeWithTheWrongStaticKeyIsRefused() = runBlocking {
        val sock = FakeSocket()
        val target = RelayTarget(qr.relay, qr.rs, qr.pid, phoneStatic, RelayKeys.pairAdmitKey(s, room))
        val phone = async { runCatching { RelayPipe.handshake(sock, target, ByteArray(0), timeoutMs = 5_000) } }
        sock.toPhone.send(RawIn.Text("""{"t":"challenge","v":2,"nonce":"${Bytes.b64url(Bytes.random(32))}"}"""))
        sock.sentText.receive()
        sock.toPhone.send(RawIn.Text("""{"t":"ready","v":2,"role":"phone","ch":1,"bridge":true}"""))
        // An impostor: it has the relay socket but not s_B, so it can't even read message 1.
        val impostor = XKHandshake(false, XKHandshake.clustyPrologue(pid), Crypto.x25519Generate())
        val m1 = sock.sentBinary.receive()
        assertThrows(Exception::class.java) { impostor.readMessage(m1) }
        // It answers with garbage of the right size: the phone must refuse and close 4400.
        sock.toPhone.send(RawIn.Binary(Bytes.random(48)))
        val r = phone.await()
        assertTrue(r.isFailure)
        assertEquals(RelayPipe.CLOSE_PROTOCOL, sock.closedWith)
    }

    @Test
    fun admissionDeniedMapsTo4401() = runBlocking {
        val sock = FakeSocket()
        val target = RelayTarget(qr.relay, qr.rs, qr.pid, phoneStatic, RelayKeys.pairAdmitKey(s, room))
        val phone = async { runCatching { RelayPipe.handshake(sock, target, ByteArray(0), timeoutMs = 5_000) } }
        sock.toPhone.send(RawIn.Closed(4401, "denied"))
        val e = phone.await().exceptionOrNull()
        assertTrue(e is PipeClosedException && e.code == 4401)
    }
}
