package dev.clusty.app

import dev.clusty.app.protocol.AuthReply
import dev.clusty.app.protocol.ClaudeStatus
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.HiddenChars
import dev.clusty.app.protocol.PairReply
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.SignedArgs
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermKey
import dev.clusty.app.protocol.Tree
import dev.clusty.app.protocol.WireJson
import dev.clusty.app.protocol.decodeAs
import dev.clusty.app.ui.home.sections
import dev.clusty.app.wire.WireMessage
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Decodes every golden message in protocol-fixtures/v1 (the same files the Swift side can read). */
class ProtocolFixturesTest {
    private val server = Fixtures.json("v1/server-messages.json").jsonArray.map { it.jsonObject }

    private fun case(name: String): Pair<ServerEvent, JsonObject> {
        val c = server.first { it["name"]!!.jsonPrimitive.content == name }
        return ServerEvent.decode(c["message"]!!.toString()) to c["expect"]!!.jsonObject
    }

    private fun JsonObject.s(k: String) = this[k]!!.jsonPrimitive.content

    @Test
    fun helloDecodesWithExtraFields() {
        val (ev, e) = case("hello")
        val h = (ev as ServerEvent.HelloEvent).hello
        assertEquals(e.s("nonce"), h.nonce)
        assertEquals(e.s("machineName"), h.machine?.name)
        assertEquals(e["features"]!!.jsonArray.map { it.jsonPrimitive.content }, h.machine?.features)
    }

    @Test
    fun treeDecodesNestedGroupsAndToleratesBadFields() {
        val (ev, e) = case("tree with nested groups and tolerant fields")
        val t = (ev as ServerEvent.TreeEvent).tree
        assertEquals(e["groups"]!!.jsonPrimitive.content.toInt(), t.groups.size)
        assertEquals(e["tabs"]!!.jsonPrimitive.content.toInt(), t.tabs.size)
        assertEquals("g1", t.groups.first { it.id == "g2" }.parentId)
        assertEquals(TabGroup.DEFAULT_COLOR, t.groups.first { it.id == e.s("defaultColorFor") }.safeColor)
        val statuses = e["statuses"]!!.jsonObject
        for ((tab, want) in statuses) {
            val got = t.tabs.first { it.id == tab }.claude?.state?.wire
            if (want is JsonNull) assertNull(got) else assertEquals(want.jsonPrimitive.content, got)
        }
        assertEquals("My billing pane", t.tabs.flatMap { it.sessions }.first { it.id == "s2" }.displayName)
        // provider 42 (wrong type) and an unknown status never fail the tree
        assertNull(t.tabs.first { it.id == "t3" }.primary?.agentProvider)
        assertEquals(ClaudeStatus.Working, t.tabs.first { it.id == "t1" }.claude?.state)
        // Home list: SERVER, its sub-group Billing (indented), then the empty tmux group, then loose tabs.
        val secs = sections(t, emptySet())
        assertEquals(listOf("g1", "g2", "g3", null), secs.map { it.group?.id })
        assertEquals(listOf(0, 1, 0, 0), secs.map { it.depth })
        assertTrue(sections(t, setOf("g1")).first { it.group?.id == "g2" }.hiddenByParent)
    }

    @Test
    fun repliesErrorsAndPushes() {
        val (auth, ae) = case("auth ok")
        assertEquals(ae.s("sessionToken"), (auth as ServerEvent.Ok).body.decodeAs(AuthReply.serializer()).sessionToken)
        assertEquals("auth", auth.id)
        val (snap, _) = case("snapshot ok")
        assertEquals(3, (snap as ServerEvent.Ok).body.decodeAs(Tree.serializer()).tabs.size)
        val (pair, pe) = case("pair ok")
        assertEquals(pe.s("deviceId"), (pair as ServerEvent.Ok).body.decodeAs(PairReply.serializer()).deviceId)
        val (err, ee) = case("err with code")
        err as ServerEvent.Err
        assertEquals(ee.s("message"), err.message)
        assertEquals(ee.s("code"), err.code)
        assertEquals("r7", err.id)
        assertEquals(ServerEvent.NoticeEvent::class, case("notice").first::class)
        assertEquals("thinking", (case("agent.status").first as ServerEvent.AgentStatusEvent).status.state)
        assertEquals("Done.", (case("agent.msg").first as ServerEvent.AgentMsgEvent).msg.text)
        assertEquals("ap_fixture_1", (case("agent.approval.cancel").first as ServerEvent.ApprovalCancelled).cancel.approvalId)
        assertTrue(case("unknown type").first is ServerEvent.Unknown)
    }

    @Test
    fun approvalsRenderFromSignedBytesAndSignTheRightString() {
        val cases = server.filter { it["name"]!!.jsonPrimitive.content.startsWith("agent.approval ") }
        assertEquals(4, cases.size)
        for (c in cases) {
            val a = (ServerEvent.decode(c["message"]!!.toString()) as ServerEvent.Approval).approval
            val e = c["expect"]!!.jsonObject
            val signed = a.signedAction!!
            assertEquals(e.s("tool"), signed.tool)
            assertEquals(e.s("approveMessageAllow"), WireMessage.approve(a.approvalId, a.actionBytes!!, true))
            assertEquals(e.s("approveMessageDeny"), WireMessage.approve(a.approvalId, a.actionBytes!!, false))
            assertEquals(e["unshown"]!!.jsonArray.map { it.jsonPrimitive.content }, SignedArgs.unshown(signed))
            assertEquals(e.s("hiddenChars").toBoolean(), HiddenChars.found(signed))
        }
    }

    @Test
    fun framesSplitIntoTheRowsTheBridgeHashes() {
        for (c in Fixtures.json("v1/frames.json").jsonArray.map { it.jsonObject }) {
            val f = (ServerEvent.decode(c["message"]!!.toString()) as ServerEvent.FrameEvent).frame
            val want = c["expect"]!!.jsonObject["plainRows"]!!.jsonArray.map { it.jsonPrimitive.content }
            assertEquals(c.s("name"), want, f.plainRows)
            assertTrue(f.ansi.startsWith("\u001b[H\u001b[2J"))
        }
    }

    @Test
    fun clientRequestsEncodeToTheExactObjects() {
        val want = Fixtures.json("v1/client-requests.json").jsonArray.associate { it.jsonObject.s("name") to it.jsonObject["json"]!!.jsonObject }
        fun check(name: String, req: ClientRequest, id: String?) =
            assertEquals(name, want[name], WireJson.parseToJsonElement(req.encode(id)).jsonObject)
        check("snapshot", ClientRequest.Snapshot, null)
        check("subscribe", ClientRequest.Subscribe("s1"), null)
        check("input", ClientRequest.Input("s1", "npm test"), null)
        check("key", ClientRequest.Key("s1", TermKey.ShiftTab), null)
        check("tab.create claude", ClientRequest.TabCreate(groupId = "g1", claude = true), "r2")
        check("tab.close", ClientRequest.TabClose("t3"), "r3")
        check("claude.start", ClientRequest.ClaudeStart("s3"), "r4")
        check("agent.approve", ClientRequest.AgentApprove("ap_fixture_1", true, "MEUCIQ", "approval"), "r5")
        check("auth", ClientRequest.Auth("dev_7f3a9c21", "MEUCIQ"), "auth")
        // Keys come out sorted, like the iOS encoder (JSONSerialization .sortedKeys).
        assertEquals("""{"id":"r5","key":"enter","sessionId":"s","t":"key"}""", ClientRequest.Key("s", TermKey.Enter).encode("r5"))
    }
}
