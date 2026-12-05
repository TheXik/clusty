package dev.clusty.app.net

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.protocol.AuthReply
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.WireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

sealed interface ConnectionState {
    data object Idle : ConnectionState
    data class Connecting(val attempt: Int) : ConnectionState
    data object Authenticating : ConnectionState
    data object Online : ConnectionState
    data class Offline(val reason: String, val retryInS: Double) : ConnectionState
    /** The device key needs a fresh unlock (fingerprint, face or screen lock) before signing in. */
    data object NeedsUnlock : ConnectionState
    /** The bridge rejected this device (revoked or unknown). No automatic retry. */
    data class Rejected(val reason: String) : ConnectionState

    val label: String
        get() = when (this) {
            Idle -> "Idle"
            is Connecting -> if (attempt > 1) "Reconnecting…" else "Connecting…"
            Authenticating -> "Signing in…"
            Online -> "Online"
            is Offline -> "Offline"
            NeedsUnlock -> "Locked"
            is Rejected -> "Not paired"
        }
}

class BridgeException(message: String, val code: String? = null, val isServerReply: Boolean = false) : Exception(message)

/** Signs the auth string with this phone's auth key. Returns a DER ECDSA P-256 SHA-256 signature. */
fun interface AuthSigner {
    suspend fun sign(message: String): ByteArray
}

/** The auth key needs a user unlock first. */
class NeedsUnlockException : Exception("Unlock Clusty to connect.")

/** What the UI talks to. [BridgeClient] is the real one, MockBridge serves the demo. */
interface BridgeService {
    val state: StateFlow<ConnectionState>
    val events: SharedFlow<ServerEvent>
    fun start()
    fun stop()
    /** Wake a sleeping retry (app back in the foreground, after an unlock). */
    fun retryNow()
    /** Fire and forget (input, key, subscribe). */
    fun send(req: ClientRequest)
    /** Request with an id: resolves with the raw `ok` object or throws [BridgeException] on `err`. */
    suspend fun request(req: ClientRequest): JsonObject
}

/** Retry timing, same as the iOS Reconnect enum. */
object Reconnect {
    const val STABLE_AFTER_S = 10.0
    fun backoff(attempt: Int, jitter: Double = Random.nextDouble(0.8, 1.2)): Double =
        min(15.0, 0.5 * 2.0.pow(maxOf(0, attempt - 1).toDouble())) * jitter
}

/**
 * One v1 session with reconnects: hello, auth, then requests and pushes. The [opener] gives a fresh
 * channel per attempt (direct pinned WSS, or Noise through the relay), so this class is the same for both.
 */
class BridgeClient(
    private val scope: CoroutineScope,
    private val deviceId: String,
    private val opener: suspend () -> MessagePipe,
    private val signer: AuthSigner,
    private val machineName: String,
) : BridgeService {
    private val _state = MutableStateFlow<ConnectionState>(ConnectionState.Idle)
    override val state: StateFlow<ConnectionState> = _state
    private val _events = MutableSharedFlow<ServerEvent>(extraBufferCapacity = 256)
    override val events: SharedFlow<ServerEvent> = _events

    @Volatile private var pipe: MessagePipe? = null
    private var runJob: Job? = null
    private val pending = ConcurrentHashMap<String, CompletableDeferred<JsonObject>>()
    private val nextId = AtomicInteger(1)
    private val subscriptions = ConcurrentHashMap.newKeySet<String>()
    private var authFailures = 0
    @Volatile var sessionToken: String? = null
        private set

    override fun start() {
        if (runJob?.isActive == true) return
        runJob = scope.launch { runLoop() }
    }

    override fun stop() {
        runJob?.cancel()
        runJob = null
        teardown(BridgeException("Connection closed."))
        _state.value = ConnectionState.Idle
    }

    override fun retryNow() {
        if (_state.value == ConnectionState.Online) return
        stop()
        start()
    }

    private suspend fun runLoop() {
        var attempt = 0
        while (scope.isActive) {
            attempt++
            _state.value = ConnectionState.Connecting(attempt)
            var onlineAtMs: Long? = null
            try {
                connect()
                onlineAtMs = System.currentTimeMillis()
                receiveLoop()
            } catch (e: CancellationException) {
                throw e
            } catch (e: NeedsUnlockException) {
                teardown(e)
                _state.value = ConnectionState.NeedsUnlock
                return
            } catch (e: Exception) {
                val code = (e as? PipeClosedException)?.code ?: 0
                teardown(e)
                if (onlineAtMs != null && (System.currentTimeMillis() - onlineAtMs) / 1000.0 >= Reconnect.STABLE_AFTER_S) attempt = 0
                val authFailed = code == 4401 || (e is BridgeException && e.isServerReply && e.message.orEmpty().lowercase().contains("auth"))
                if (authFailed) authFailures++
                if (code == 4403 || code == RelayPipe.CLOSE_ROOM_GONE || authFailures >= 3) {
                    _state.value = ConnectionState.Rejected(
                        if (code == 4403 || code == RelayPipe.CLOSE_ROOM_GONE) "$machineName removed this phone. Pair again."
                        else "$machineName no longer accepts this phone's key. Pair again.",
                    )
                    return
                }
                var wait = Reconnect.backoff(attempt)
                // Stay under the bridge's limit of 5 failed auths per minute.
                if (authFailed || code == 4429) wait = maxOf(wait, 15.0)
                _state.value = ConnectionState.Offline(e.message ?: "Connection failed.", wait)
                delay((wait * 1000).toLong())
            }
        }
    }

    private suspend fun connect() {
        val p = opener()
        pipe = p
        val hello = withTimeout(10_000) {
            var h: ServerEvent.HelloEvent? = null
            while (h == null) h = decodeOrNull(p.receiveText()) as? ServerEvent.HelloEvent
            h
        }.hello
        _state.value = ConnectionState.Authenticating
        val sig = signer.sign(p.authMessage(hello.nonce, deviceId))
        p.sendText(ClientRequest.Auth(deviceId, Bytes.b64(sig)).encode("auth"))
        val reply: JsonObject = withTimeout(10_000) {
            var r: JsonObject? = null
            while (r == null) {
                when (val ev = decodeOrNull(p.receiveText())) {
                    is ServerEvent.Ok -> r = ev.body
                    is ServerEvent.Err -> throw BridgeException(ev.message, ev.code, isServerReply = true)
                    else -> {}
                }
            }
            r
        }
        sessionToken = runCatching { WireJson.decodeFromJsonElement(AuthReply.serializer(), reply).sessionToken }.getOrNull()
        authFailures = 0
        _state.value = ConnectionState.Online
        _events.emit(ServerEvent.HelloEvent(hello))
        send(ClientRequest.Snapshot)
        for (sid in subscriptions) send(ClientRequest.Subscribe(sid))
    }

    private suspend fun receiveLoop() {
        val p = pipe ?: throw BridgeException("Not connected.")
        while (scope.isActive) {
            val ev = decodeOrNull(p.receiveText()) ?: continue
            when (ev) {
                is ServerEvent.Ok -> {
                    val d = ev.id?.let { pending.remove(it) }
                    if (d != null) d.complete(ev.body) else if (ev.body.containsKey("groups") && ev.body.containsKey("tabs")) {
                        // A snapshot sent fire-and-forget: its reply is the tree.
                        runCatching { WireJson.decodeFromJsonElement(dev.clusty.app.protocol.Tree.serializer(), ev.body) }
                            .getOrNull()?.let { _events.emit(ServerEvent.TreeEvent(it)) }
                    }
                }
                is ServerEvent.Err -> {
                    val d = ev.id?.let { pending.remove(it) }
                    if (d != null) d.completeExceptionally(BridgeException(ev.message, ev.code, isServerReply = true)) else _events.emit(ev)
                }
                is ServerEvent.HelloEvent -> {}
                else -> _events.emit(ev)
            }
        }
    }

    private fun decodeOrNull(text: String): ServerEvent? = runCatching { ServerEvent.decode(text) }.getOrNull()

    private fun teardown(e: Throwable) {
        pipe?.close(1000, "bye")
        pipe = null
        for ((_, d) in pending) d.completeExceptionally(BridgeException(e.message ?: "Connection closed."))
        pending.clear()
    }

    override fun send(req: ClientRequest) {
        when (req) {
            is ClientRequest.Subscribe -> subscriptions.add(req.sessionId)
            is ClientRequest.Unsubscribe -> subscriptions.remove(req.sessionId)
            else -> {}
        }
        val p = pipe ?: return
        if (_state.value != ConnectionState.Online && req !is ClientRequest.Snapshot && req !is ClientRequest.Subscribe) return
        runCatching { p.sendText(req.encode(null)) }
    }

    override suspend fun request(req: ClientRequest): JsonObject {
        val p = pipe
        if (p == null || _state.value != ConnectionState.Online) throw BridgeException("Not connected to your computer.")
        val id = "r${nextId.getAndIncrement()}"
        val d = CompletableDeferred<JsonObject>()
        pending[id] = d
        try {
            p.sendText(req.encode(id))
            return withTimeout(req.timeoutS * 1000) { d.await() }
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            throw BridgeException("The computer did not answer in time.")
        } finally {
            pending.remove(id)
        }
    }
}
