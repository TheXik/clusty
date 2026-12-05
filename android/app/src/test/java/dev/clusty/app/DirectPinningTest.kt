package dev.clusty.app

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.crypto.Crypto
import dev.clusty.app.net.DirectPipe
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** v1 direct mode against a real TLS WebSocket with a self-signed certificate, pinned by SHA-256. */
class DirectPinningTest {
    private val held = HeldCertificate.Builder().addSubjectAlternativeName("localhost").commonName("bridge").build()
    private val fp = Bytes.hex(Crypto.sha256(held.certificate.encoded))
    private lateinit var server: MockWebServer
    private var origin: String? = "unset"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.useHttps(HandshakeCertificates.Builder().heldCertificate(held).build().sslSocketFactory())
        server.start()
    }

    @After
    fun tearDown() {
        server.close()
    }

    private fun enqueueHello() {
        server.enqueue(
            MockResponse.Builder().webSocketUpgrade(object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    webSocket.send("""{"t":"hello","nonce":"abc","serverVersion":"test"}""")
                }
            }).build(),
        )
    }

    @Test
    fun theRightPinConnectsWithoutAnOriginHeader() = runBlocking {
        enqueueHello()
        val pipe = DirectPipe.open("localhost", server.port, fp)
        assertTrue(withTimeout(5_000) { pipe.receiveText() }.contains("\"hello\""))
        assertEquals("pajama-auth-v1|abc|$fp|dev1", pipe.authMessage("abc", "dev1"))
        val req = server.takeRequest()
        origin = req.headers["Origin"]
        assertNull(origin)
        assertEquals("/v1", req.url.encodedPath)
        pipe.close()
    }

    @Test
    fun aDifferentCertificateIsRefused() = runBlocking {
        enqueueHello()
        val wrong = "00" + fp.drop(2)
        val r = runCatching { DirectPipe.open("localhost", server.port, wrong) }
        assertTrue(r.isFailure)
    }
}
