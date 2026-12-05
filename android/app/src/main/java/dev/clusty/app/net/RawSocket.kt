package dev.clusty.app.net

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/** What arrives on a WebSocket. */
sealed interface RawIn {
    data class Text(val text: String) : RawIn
    class Binary(val bytes: ByteArray) : RawIn
    data class Closed(val code: Int, val reason: String) : RawIn
    data class Failed(val message: String) : RawIn
}

/** A WebSocket as the protocol layers see it. OkHttp in the app, an in-memory fake in tests. */
interface RawSocket {
    val incoming: ReceiveChannel<RawIn>
    fun sendText(text: String): Boolean
    fun sendBinary(bytes: ByteArray): Boolean
    fun close(code: Int, reason: String)
}

class PipeClosedException(val code: Int, reason: String) : Exception(reason.ifEmpty { "Connection closed." })

/**
 * Trusts exactly one self-signed leaf certificate: the one whose SHA-256 (of the DER) is in the pairing
 * QR. Same rule as the iOS PinningDelegate. The system store is never consulted, so a valid public
 * certificate for the same host is refused too.
 */
class PinnedLeafTrustManager(fingerprintHex: String) : X509TrustManager {
    private val pin = fingerprintHex.lowercase().filter { it.isDigit() || it in 'a'..'f' }

    init {
        require(pin.length == 64) { "pin must be 64 hex chars" }
    }

    fun matches(leaf: X509Certificate): Boolean = Bytes.hex(Crypto.sha256(leaf.encoded)) == pin

    override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
        val leaf = chain?.firstOrNull() ?: throw CertificateException("no certificate")
        if (!matches(leaf)) throw CertificateException("The computer's certificate does not match the one you paired with.")
    }

    override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) =
        throw CertificateException("client certificates are not used")

    override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
}

object Http {
    /** Shared base client: no Origin header is ever added (the bridge and the relay refuse one). */
    val base: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()
    }

    /** A client that only talks to the bridge whose leaf certificate hashes to [fingerprint]. */
    fun pinned(fingerprint: String): OkHttpClient {
        val tm = PinnedLeafTrustManager(fingerprint)
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf(tm), SecureRandom())
        return base.newBuilder()
            .sslSocketFactory(ctx.socketFactory, tm)
            // The certificate is pinned exactly, so its names do not matter (MagicDNS name or tailnet IP).
            .hostnameVerifier { _, session ->
                (session.peerCertificates.firstOrNull() as? X509Certificate)?.let(tm::matches) == true
            }
            .build()
    }
}

/** Opens an OkHttp WebSocket and waits until it is open or failed. */
class OkHttpRawSocket private constructor() : RawSocket {
    private val ch = Channel<RawIn>(Channel.UNLIMITED)
    override val incoming: ReceiveChannel<RawIn> get() = ch
    private lateinit var ws: WebSocket

    override fun sendText(text: String) = ws.send(text)
    override fun sendBinary(bytes: ByteArray) = ws.send(bytes.toByteString())
    override fun close(code: Int, reason: String) {
        runCatching { ws.close(code, reason) }
        ws.cancel()
    }

    companion object {
        suspend fun open(client: OkHttpClient, url: String, headers: Map<String, String> = emptyMap()): OkHttpRawSocket {
            val s = OkHttpRawSocket()
            val opened = CompletableDeferred<Unit>()
            val req = Request.Builder().url(url.replaceFirst("wss://", "https://").replaceFirst("ws://", "http://"))
            headers.forEach { (k, v) -> req.header(k, v) }
            s.ws = client.newWebSocket(req.build(), object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    opened.complete(Unit)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    s.ch.trySend(RawIn.Text(text))
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    s.ch.trySend(RawIn.Binary(bytes.toByteArray()))
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    s.ch.trySend(RawIn.Closed(code, reason))
                    webSocket.close(code, null)
                    s.ch.close()
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    s.ch.trySend(RawIn.Closed(code, reason))
                    s.ch.close()
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    val msg = when {
                        response?.code == 404 -> "The server refused the connection."
                        t is javax.net.ssl.SSLException || t.cause is CertificateException ->
                            "The computer's certificate does not match the one you paired with."
                        t is java.net.UnknownHostException -> "Can't find your computer. Check your network and Tailscale."
                        t is java.net.ConnectException -> "Your computer did not answer. Check that it is awake and the bridge is running."
                        t is java.net.SocketTimeoutException -> "Your computer did not answer in time."
                        else -> t.message ?: "Connection failed."
                    }
                    if (!opened.isCompleted) opened.completeExceptionally(PipeClosedException(0, msg))
                    s.ch.trySend(RawIn.Failed(msg))
                    s.ch.close()
                }
            })
            try {
                opened.await()
            } catch (e: Throwable) {
                s.ws.cancel()
                throw e
            }
            return s
        }
    }
}
