package dev.clusty.app.net

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.pairing.PairKeys
import dev.clusty.app.pairing.PairingOffer
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.PairReply
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.WireJson
import dev.clusty.app.relay.PairInputs
import dev.clusty.app.relay.PairQr
import dev.clusty.app.relay.PairV2
import dev.clusty.app.relay.RelayKeys
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

/** The two pairing flows. Both end with the bridge's `{t:"ok", deviceId}` after the Mac user typed the code. */
object Pairer {
    /**
     * v1 direct (PLAN.md "Pairing"): pinned WSS, wait for hello, send `pair`, show the SAS (computed
     * locally before this call), then wait for the ok until the QR expires.
     */
    suspend fun pairDirect(offer: PairingOffer, name: String, keys: PairKeys, nowS: () -> Long = { System.currentTimeMillis() / 1000 }): String {
        var last: Exception = BridgeException("Not connected to your computer.")
        for (host in offer.hosts) {
            val pipe = try {
                DirectPipe.open(host, offer.port, offer.fingerprint)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                last = e
                continue
            }
            try {
                withTimeout(10_000) {
                    while (ServerEvent.decode(pipe.receiveText()) !is ServerEvent.HelloEvent) continue
                }
                pipe.sendText(
                    ClientRequest.Pair(name, Bytes.b64(keys.pubkey), Bytes.b64(keys.approval), Bytes.b64(keys.watch), offer.mac(keys)).encode("pair"),
                )
                val waitMs = maxOf(20L, offer.expiresAtS - nowS() + 10) * 1000
                return withTimeout(waitMs) { awaitDeviceId(pipe) }
            } catch (e: BridgeException) {
                if (e.isServerReply) throw e
                last = e
            } catch (e: TimeoutCancellationException) {
                last = BridgeException("Your computer did not confirm in time.")
            } finally {
                pipe.close(1000, "paired")
            }
        }
        throw last
    }

    /** What the phone creates for a v2 pairing and keeps afterwards. */
    class RelaySecrets(val phoneStatic: Crypto.X25519KeyPair, val roomSecret: ByteArray) {
        companion object {
            fun generate() = RelaySecrets(Crypto.x25519Generate(), Bytes.random(32))
        }
    }

    /**
     * v2 relay (docs/relay-protocol.md section 7): admit with the pair key, Noise XK with the pairing
     * payload in message 3, show the SAS from the handshake hash, wait for the ok, then for the bridge's
     * hello (sent after `pairDone`, so the phone verifier is registered before this returns).
     */
    suspend fun pairRelay(
        qr: PairQr,
        name: String,
        keys: PairKeys,
        secrets: RelaySecrets,
        onSas: (String) -> Unit,
        nowS: () -> Long = { System.currentTimeMillis() / 1000 },
    ): String {
        val room = RelayKeys.roomId(qr.rs, qr.pid)
        val inputs = PairInputs(name, keys.pubkey, keys.approval, keys.watch, secrets.roomSecret)
        val payload = PairV2.buildPairPayload(qr, secrets.phoneStatic.publicKey, inputs)
        val target = RelayTarget(qr.relay, qr.rs, qr.pid, secrets.phoneStatic, RelayKeys.pairAdmitKey(qr.s, room))
        val pipe = RelayPipe.connect(target, payload)
        try {
            onSas(pipe.sas)
            val waitMs = maxOf(20L, qr.exp - nowS() + 10) * 1000
            val deviceId = try {
                withTimeout(waitMs) { awaitDeviceId(pipe) }
            } catch (e: TimeoutCancellationException) {
                throw BridgeException("Your computer did not confirm in time.")
            }
            withTimeoutOrNull(10_000) {
                while (ServerEvent.decode(pipe.receiveText()) !is ServerEvent.HelloEvent) continue
            }
            return deviceId
        } finally {
            pipe.close(1000, "paired")
        }
    }

    private suspend fun awaitDeviceId(pipe: MessagePipe): String {
        while (true) {
            val text = pipe.receiveText()
            when (val ev = runCatching { ServerEvent.decode(text) }.getOrNull()) {
                is ServerEvent.Ok -> return WireJson.decodeFromJsonElement(PairReply.serializer(), ev.body).deviceId
                is ServerEvent.Err -> throw BridgeException(ev.message, ev.code, isServerReply = true)
                else -> {}
            }
        }
    }
}
