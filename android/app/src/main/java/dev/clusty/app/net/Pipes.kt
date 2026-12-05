package dev.clusty.app.net

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.relay.NoiseTransport
import dev.clusty.app.relay.PairV2
import dev.clusty.app.relay.RelayKeys
import dev.clusty.app.relay.TransportException
import dev.clusty.app.relay.XKHandshake
import dev.clusty.app.wire.WireMessage
import kotlinx.coroutines.channels.ClosedReceiveChannelException
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import dev.clusty.app.protocol.WireJson

/**
 * A channel of v1 JSON messages to one bridge. Direct mode: text frames on a pinned WSS.
 * Relay mode: Noise transport frames through the relay. The v1 protocol on top is the same.
 */
interface MessagePipe {
    /** The auth string for this channel: the cert fingerprint (v1) or the Noise handshake hash (v2). */
    fun authMessage(nonce: String, deviceId: String): String
    fun sendText(text: String)
    /** Next v1 JSON message. Throws [PipeClosedException] when the channel ends. */
    suspend fun receiveText(): String
    fun close(code: Int = 1000, reason: String = "bye")
}

/** v1 direct: `wss://<host>:<port>/v1`, leaf certificate pinned by SHA-256. */
class DirectPipe(private val raw: RawSocket, private val fingerprint: String) : MessagePipe {
    override fun authMessage(nonce: String, deviceId: String) = WireMessage.auth(nonce, fingerprint, deviceId)

    override fun sendText(text: String) {
        if (!raw.sendText(text)) throw PipeClosedException(0, "Connection closed.")
    }

    override suspend fun receiveText(): String {
        while (true) {
            when (val m = next(raw)) {
                is RawIn.Text -> return m.text
                is RawIn.Binary -> return String(m.bytes, Charsets.UTF_8)
                is RawIn.Closed -> throw PipeClosedException(m.code, m.reason)
                is RawIn.Failed -> throw PipeClosedException(0, m.message)
            }
        }
    }

    override fun close(code: Int, reason: String) = raw.close(code, reason)

    companion object {
        suspend fun open(host: String, port: Int, fingerprint: String): DirectPipe {
            val h = if (host.contains(':')) "[$host]" else host
            val raw = OkHttpRawSocket.open(Http.pinned(fingerprint), "wss://$h:$port/v1")
            return DirectPipe(raw, fingerprint)
        }
    }
}

internal suspend fun next(raw: RawSocket): RawIn = try {
    raw.incoming.receive()
} catch (_: ClosedReceiveChannelException) {
    RawIn.Closed(1006, "Connection closed.")
}

/** What a relay connection needs (docs/relay-protocol.md sections 4, 5 and 8). */
class RelayTarget(
    val relayUrl: String,
    /** Bridge static public key from the QR, pinned. The only thing that authenticates the bridge. */
    val rs: ByteArray,
    val pid: ByteArray,
    /** This phone's X25519 static key for this pairing. */
    val phoneStatic: Crypto.X25519KeyPair,
    /** Ed25519 admission key: the pair admit key while pairing, the phone admit key afterwards. */
    val admitKey: RelayKeys.AdmitKey,
) {
    val room: ByteArray = RelayKeys.roomId(rs, pid)
}

/**
 * Phone side of one Noise session through the relay. [open] runs admission, waits for the bridge,
 * runs the XK handshake (message 3 carries [payload3], the pairing JSON or nothing) and returns the
 * secure pipe. Relay control frames after that are handled here and never reach the v1 layer.
 */
class RelayPipe private constructor(
    private val raw: RawSocket,
    private val transport: NoiseTransport,
) : MessagePipe {
    val handshakeHash: ByteArray get() = transport.handshakeHash
    val sas: String get() = PairV2.sas(transport.handshakeHash)

    override fun authMessage(nonce: String, deviceId: String) = PairV2.authMessage(nonce, transport.handshakeHash, deviceId)

    override fun sendText(text: String) {
        for (c in transport.encodeJson(text)) {
            if (!raw.sendBinary(c)) throw PipeClosedException(0, "Connection closed.")
        }
    }

    /** Relay control op without waiting for a reply (push token registration, ping). */
    fun sendControl(o: JsonObject) {
        raw.sendText(o.toString())
    }

    override suspend fun receiveText(): String {
        while (true) {
            when (val m = next(raw)) {
                is RawIn.Binary -> {
                    val text = try {
                        transport.decodeText(m.bytes)
                    } catch (e: TransportException) {
                        // Fatal: close 4400 and forget the session (section 10).
                        raw.close(CLOSE_PROTOCOL, "bad frame")
                        throw PipeClosedException(CLOSE_PROTOCOL, "The secure channel broke (${e.message}).")
                    }
                    if (text != null) return text
                }
                is RawIn.Text -> {
                    val o = runCatching { WireJson.parseToJsonElement(m.text).jsonObject }.getOrNull() ?: continue
                    val t = (o["t"] as? JsonPrimitive)?.contentOrNull
                    if (t == "bridge" && (o["up"] as? JsonPrimitive)?.booleanOrNull == false) {
                        raw.close(1000, "bridge gone")
                        throw PipeClosedException(CLOSE_BRIDGE_GONE, "Your computer went offline.")
                    }
                }
                is RawIn.Closed -> throw PipeClosedException(m.code, relayCloseText(m.code, m.reason))
                is RawIn.Failed -> throw PipeClosedException(0, m.message)
            }
        }
    }

    override fun close(code: Int, reason: String) = raw.close(code, reason)

    companion object {
        const val CLOSE_PROTOCOL = 4400
        const val CLOSE_DENIED = 4401
        const val CLOSE_REVOKED = 4403
        const val CLOSE_ROOM_GONE = 4410
        /** Local code: the relay said the bridge socket went away. */
        const val CLOSE_BRIDGE_GONE = 4999

        fun relayCloseText(code: Int, reason: String): String = when (code) {
            CLOSE_DENIED -> "The relay did not let this phone in."
            CLOSE_REVOKED -> "Your computer removed this phone. Pair again."
            CLOSE_ROOM_GONE -> "This pairing was deleted on your computer. Pair again."
            4408 -> "The relay timed out."
            4409 -> "Another connection replaced this one."
            4429 -> "The relay is rate limiting this pairing. Try again later."
            4413 -> "A message was too big for the relay."
            else -> reason.ifEmpty { "Connection closed." }
        }

        suspend fun connect(target: RelayTarget, payload3: ByteArray = ByteArray(0)): RelayPipe {
            val url = target.relayUrl.trimEnd('/') + "/v2/connect"
            val raw = OkHttpRawSocket.open(
                Http.base,
                url,
                mapOf("X-Clusty-Room" to Bytes.hex(target.room), "X-Clusty-Role" to "phone"),
            )
            return try {
                handshake(raw, target, payload3)
            } catch (e: Throwable) {
                raw.close(1000, "failed")
                throw e
            }
        }

        /** Admission, bridge presence and the XK handshake on an open socket. Separate for tests. */
        suspend fun handshake(raw: RawSocket, target: RelayTarget, payload3: ByteArray, timeoutMs: Long = 20_000): RelayPipe =
            withTimeout(timeoutMs) {
                var bridgeUp = false
                // Admission (section 5): challenge, auth, ready.
                while (true) {
                    val m = next(raw)
                    if (m is RawIn.Closed) throw PipeClosedException(m.code, relayCloseText(m.code, m.reason))
                    if (m is RawIn.Failed) throw PipeClosedException(0, m.message)
                    if (m !is RawIn.Text) throw PipeClosedException(CLOSE_PROTOCOL, "Unexpected data before admission.")
                    val o = runCatching { WireJson.parseToJsonElement(m.text).jsonObject }.getOrNull() ?: continue
                    when ((o["t"] as? JsonPrimitive)?.contentOrNull) {
                        "challenge" -> {
                            val nonce = Bytes.fromB64((o["nonce"] as JsonPrimitive).content)
                            val sig = RelayKeys.signAdmission(target.admitKey, "phone", nonce, target.room)
                            raw.sendText(buildJsonObject { put("t", "auth"); put("v", 2); put("sig", Bytes.b64url(sig)) }.toString())
                        }
                        "ready" -> {
                            bridgeUp = (o["bridge"] as? JsonPrimitive)?.booleanOrNull == true
                            break
                        }
                    }
                }
                // Wait for the bridge socket if it is not there yet.
                while (!bridgeUp) {
                    val m = next(raw)
                    if (m is RawIn.Closed) throw PipeClosedException(m.code, relayCloseText(m.code, m.reason))
                    if (m is RawIn.Failed) throw PipeClosedException(0, m.message)
                    if (m is RawIn.Text) {
                        val o = runCatching { WireJson.parseToJsonElement(m.text).jsonObject }.getOrNull() ?: continue
                        if ((o["t"] as? JsonPrimitive)?.contentOrNull == "bridge" && (o["up"] as? JsonPrimitive)?.booleanOrNull == true) bridgeUp = true
                    }
                }
                // Noise XK (section 8).
                val hs = XKHandshake(initiator = true, prologue = XKHandshake.clustyPrologue(target.pid), s = target.phoneStatic, rs = target.rs)
                raw.sendBinary(hs.writeMessage())
                while (true) {
                    val m = next(raw)
                    if (m is RawIn.Closed) throw PipeClosedException(m.code, relayCloseText(m.code, m.reason))
                    if (m is RawIn.Failed) throw PipeClosedException(0, m.message)
                    if (m is RawIn.Binary) {
                        try {
                            hs.readMessage(m.bytes)
                        } catch (e: Exception) {
                            raw.close(CLOSE_PROTOCOL, "noise failure")
                            throw PipeClosedException(CLOSE_PROTOCOL, "This is not the computer you paired with (secure handshake failed).")
                        }
                        break
                    }
                    // Text here: a relay control message (bridge went away and back, pong). Ignore.
                }
                raw.sendBinary(hs.writeMessage(payload3))
                RelayPipe(raw, NoiseTransport(hs.finish()))
            }
    }
}
