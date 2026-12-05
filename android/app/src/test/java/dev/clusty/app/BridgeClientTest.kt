package dev.clusty.app

import dev.clusty.app.net.AuthSigner
import dev.clusty.app.net.BridgeClient
import dev.clusty.app.net.BridgeException
import dev.clusty.app.net.ConnectionState
import dev.clusty.app.net.MessagePipe
import dev.clusty.app.net.PipeClosedException
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.WireJson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakePipe : MessagePipe {
    val toPhone = Channel<Any>(Channel.UNLIMITED) // String or PipeClosedException
    val fromPhone = Channel<String>(Channel.UNLIMITED)
    override fun authMessage(nonce: String, deviceId: String) = "pajama-auth-v1|$nonce|fp|$deviceId"
    override fun sendText(text: String) {
        fromPhone.trySend(text)
    }
    override suspend fun receiveText(): String = when (val m = toPhone.receive()) {
        is String -> m
        is PipeClosedException -> throw m
        else -> error("bad")
    }
    override fun close(code: Int, reason: String) {}
}

/** The v1 session on top of any pipe: hello, auth, requests by id, pushes, revoke. */
class BridgeClientTest {
    @Test
    fun helloAuthRequestsAndRevoke() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val pipe = FakePipe()
        val signed = Channel<String>(Channel.UNLIMITED)
        val client = BridgeClient(scope, "dev1", { pipe }, AuthSigner { signed.trySend(it); byteArrayOf(0x30, 0) }, "Mac")
        val hello = async(start = CoroutineStart.UNDISPATCHED) { client.events.filterIsInstance<ServerEvent.HelloEvent>().first() }
        client.start()
        pipe.toPhone.send("""{"t":"hello","nonce":"n1","serverVersion":"1","machine":{"id":"x","name":"Mac"}}""")
        assertEquals("pajama-auth-v1|n1|fp|dev1", withTimeout(2_000) { signed.receive() })
        val auth = WireJson.parseToJsonElement(withTimeout(2_000) { pipe.fromPhone.receive() }).jsonObject
        assertEquals("auth", auth["t"]!!.jsonPrimitive.content)
        assertEquals("MAA=", auth["sig"]!!.jsonPrimitive.content)
        pipe.toPhone.send("""{"t":"ok","id":"auth","sessionToken":"tok","expiresAt":1}""")
        assertEquals("Mac", withTimeout(2_000) { hello.await() }.hello.machine?.name)
        withTimeout(2_000) { client.state.first { it == ConnectionState.Online } }
        assertEquals("tok", client.sessionToken)
        assertEquals("snapshot", WireJson.parseToJsonElement(pipe.fromPhone.receive()).jsonObject["t"]!!.jsonPrimitive.content)

        // A request resolves with its own ok, matched by id, while pushes keep flowing.
        val tree = async(start = CoroutineStart.UNDISPATCHED) { client.events.filterIsInstance<ServerEvent.TreeEvent>().first() }
        val reply = async { client.request(ClientRequest.TabClose("t1")) }
        val req = WireJson.parseToJsonElement(withTimeout(2_000) { pipe.fromPhone.receive() }).jsonObject
        val id = req["id"]!!.jsonPrimitive.content
        pipe.toPhone.send("""{"t":"tree","groups":[],"tabs":[]}""")
        pipe.toPhone.send("""{"t":"ok","id":"$id","closed":true}""")
        assertEquals("true", withTimeout(2_000) { reply.await() }["closed"]!!.jsonPrimitive.content)
        withTimeout(2_000) { tree.await() }

        // An err reply carries the bridge's code.
        val failing = async { runCatching { client.request(ClientRequest.ClaudeStart("s1")) } }
        val id2 = WireJson.parseToJsonElement(withTimeout(2_000) { pipe.fromPhone.receive() }).jsonObject["id"]!!.jsonPrimitive.content
        pipe.toPhone.send("""{"t":"err","id":"$id2","error":"not a shell","code":"E_NOT_SHELL"}""")
        val e = withTimeout(2_000) { failing.await() }.exceptionOrNull() as BridgeException
        assertEquals("E_NOT_SHELL", e.code)

        // Device revoked: no more retries.
        pipe.toPhone.send(PipeClosedException(4403, "revoked"))
        val st = withTimeout(2_000) { client.state.first { it is ConnectionState.Rejected } }
        assertTrue((st as ConnectionState.Rejected).reason.contains("Pair again"))
        scope.cancel()
    }
}
