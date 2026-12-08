package dev.clusty.app

import dev.clusty.app.mock.MockBridge
import dev.clusty.app.net.BridgeException
import dev.clusty.app.protocol.BridgeFeature
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.FriendlyErrors
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermTab
import dev.clusty.app.protocol.Tree
import dev.clusty.app.ui.home.canNest
import dev.clusty.app.ui.home.canShowOnComputer
import dev.clusty.app.ui.home.moveTargets
import dev.clusty.app.ui.home.nestTargets
import dev.clusty.app.ui.home.terminalLabel
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Tab group requests (same JSON as the iOS encoder), the any-terminal contract fields and its rules. */
class GroupOpsTest {
    @Test
    fun groupRequestsEncodeLikeIos() {
        assertEquals("""{"groupId":"g1","id":"r1","t":"tab.move","tabId":"t1"}""", ClientRequest.TabMove("t1", "g1").encode("r1"))
        assertEquals("""{"groupId":null,"id":"r1","t":"tab.move","tabId":"t1"}""", ClientRequest.TabMove("t1", null).encode("r1"))
        assertEquals(
            """{"color":"#0a84ff","id":"r2","name":"API","t":"group.create","tabIds":["t1","t2"]}""",
            ClientRequest.GroupCreate("API", "#0a84ff", listOf("t1", "t2")).encode("r2"),
        )
        assertEquals("""{"color":"#0a84ff","id":"r2","name":"API","t":"group.create"}""", ClientRequest.GroupCreate("API", "#0a84ff").encode("r2"))
        assertEquals("""{"groupId":"g1","id":"r3","name":"Docs","t":"group.rename"}""", ClientRequest.GroupRename("g1", "Docs").encode("r3"))
        assertEquals("""{"color":"#ff375f","groupId":"g1","id":"r4","t":"group.color"}""", ClientRequest.GroupColor("g1", "#ff375f").encode("r4"))
        assertEquals("""{"groupId":"g1","id":"r5","t":"group.delete"}""", ClientRequest.GroupDelete("g1").encode("r5"))
        assertEquals("""{"groupId":"g2","id":"r6","parentId":"g1","t":"group.parent"}""", ClientRequest.GroupParent("g2", "g1").encode("r6"))
        assertEquals("""{"groupId":"g2","id":"r6","parentId":null,"t":"group.parent"}""", ClientRequest.GroupParent("g2", null).encode("r6"))
        assertEquals("""{"id":"r7","t":"tab.rename","tabId":"t1","title":"api"}""", ClientRequest.TabRename("t1", "api").encode("r7"))
        assertEquals("""{"id":"r8","t":"tab.focus","tabId":"t1"}""", ClientRequest.TabFocus("t1").encode("r8"))
    }

    @Test
    fun contractFieldsDecodeAndStayOptional() {
        val json = """{"t":"tree","groups":[
            {"id":"g1","name":"A","color":"#ff0000","tabIds":["t1"],"source":"pty","canNest":true},
            {"id":"g2","name":"B","color":"#00ff00","tabIds":[],"canNest":"yes","source":7}
          ],"tabs":[
            {"id":"t1","title":"x","groupId":"g1","index":0,"sessions":[],"source":"pty","canFocus":false},
            {"id":"t2","title":"y","index":1,"sessions":[]}
          ]}"""
        val t = (ServerEvent.decode(json) as ServerEvent.TreeEvent).tree
        val g1 = t.groups.first { it.id == "g1" }
        val g2 = t.groups.first { it.id == "g2" }
        assertEquals("pty", g1.source)
        assertEquals(true, g1.canNest)
        assertNull(g2.canNest)
        assertNull(g2.source)
        assertEquals(false, t.tabs[0].canFocus)
        assertFalse(t.tabs[0].canShowOnComputer)
        assertNull(t.tabs[1].canFocus)
        assertTrue(t.tabs[1].canShowOnComputer)
    }

    private fun group(id: String, source: String? = null, parentId: String? = null, canNest: Boolean? = null, windowId: String? = "w1") =
        TabGroup(id, id.uppercase(), "#0a84ff", tabIds = emptyList(), windowId = windowId, parentId = parentId, source = source, canNest = canNest)

    @Test
    fun movePickerListsOnlySameSourceGroups() {
        val tree = Tree(
            groups = listOf(group("a", "iterm2"), group("pty1", "pty", windowId = "pty"), group("b", "iterm2"), group("sub", "iterm2", parentId = "a"), group("old")),
            tabs = emptyList(),
        )
        val ptyTab = TermTab("t1", source = "pty")
        val itermTab = TermTab("t2", source = "iterm2")
        val oldTab = TermTab("t3")
        assertEquals(listOf("pty1", "old"), moveTargets(tree, ptyTab).map { it.id })
        // Sub-groups sit right under their parent.
        assertEquals(listOf("a", "sub", "b", "old"), moveTargets(tree, itermTab).map { it.id })
        assertEquals(listOf("a", "sub", "pty1", "b", "old"), moveTargets(tree, oldTab).map { it.id })
    }

    @Test
    fun terminalLabelOnlyWhenSourcesMix() {
        val pty = TermTab("p", source = "pty")
        val iterm = TermTab("i", source = "iterm2")
        val old = TermTab("o")
        val mixed = Tree(groups = emptyList(), tabs = listOf(pty, iterm, old))
        assertEquals("Other terminal", terminalLabel(mixed, pty))
        assertEquals("Ghostty", terminalLabel(mixed, pty.copy(terminal = "Ghostty")))
        assertEquals("Other terminal", terminalLabel(mixed, pty.copy(terminal = "x\u0007y")))
        assertEquals("iTerm2", terminalLabel(mixed, iterm))
        assertNull(terminalLabel(mixed, old))
        assertNull(terminalLabel(Tree(groups = emptyList(), tabs = listOf(pty, old)), pty))
    }

    @Test
    fun nestingFollowsCanNestThenTheMachineFeature() {
        val none = emptySet<String>()
        val nest = setOf(BridgeFeature.GROUPS_NEST)
        assertTrue(canNest(group("a", canNest = true), none))
        assertFalse(canNest(group("a", canNest = false), nest))
        assertFalse(canNest(group("a"), none))
        assertTrue(canNest(group("a"), nest))

        val tree = Tree(
            groups = listOf(
                group("a", "iterm2", canNest = true), group("b", "iterm2", canNest = true), group("c", "iterm2", parentId = "b", canNest = true),
                group("p", "pty", canNest = true, windowId = "pty"), group("q", "pty", canNest = true, windowId = "pty"),
                group("other-window", "iterm2", canNest = true, windowId = "w2"),
            ),
            tabs = emptyList(),
        )
        val byId = tree.groups.associateBy { it.id }
        // Only top-level groups of the same window and source, never itself.
        assertEquals(listOf("b"), nestTargets(tree, byId["a"]!!, none).map { it.id })
        // A group with a sub-group can't be nested (one level deep).
        assertEquals(emptyList<String>(), nestTargets(tree, byId["b"]!!, none).map { it.id })
        // A sub-group can move to another top-level group, not its own parent.
        assertEquals(listOf("a"), nestTargets(tree, byId["c"]!!, none).map { it.id })
        assertEquals(listOf("q"), nestTargets(tree, byId["p"]!!, none).map { it.id })
        // A source that cannot nest offers nothing.
        val flat = tree.copy(groups = tree.groups.map { if (it.id == "p") it.copy(canNest = false) else it })
        assertEquals(emptyList<String>(), nestTargets(flat, flat.groups.first { it.id == "p" }, nest))
    }

    @Test
    fun demoBridgeRunsGroupOps() = runTest {
        val mock = MockBridge(this)
        mock.request(ClientRequest.GroupCreate("API", "#0a84ff", listOf("t-home")))
        var t = latestTree(mock)
        val api = t.groups.first { it.name == "API" }
        assertEquals(listOf("t-home"), api.tabIds)
        assertEquals(api.id, t.tabs.first { it.id == "t-home" }.groupId)

        mock.request(ClientRequest.GroupParent(api.id, "g-docs"))
        mock.request(ClientRequest.GroupRename(api.id, "API 2"))
        mock.request(ClientRequest.GroupColor(api.id, "#ff375f"))
        t = latestTree(mock)
        val api2 = t.groups.first { it.id == api.id }
        assertEquals("g-docs", api2.parentId)
        assertEquals("API 2", api2.name)
        assertEquals("#ff375f", api2.safeColor)

        // The Ghostty tab can't join an iTerm2 group, and the bridge says so in a sentence.
        val e = runCatching { mock.request(ClientRequest.TabMove("t-ghostty", "g-docs")) }.exceptionOrNull() as BridgeException
        assertEquals("E_SOURCE_MISMATCH", e.code)
        assertTrue(e.message!!.contains("Ghostty"))
        val f = runCatching { mock.request(ClientRequest.TabFocus("t-ghostty")) }.exceptionOrNull() as BridgeException
        assertEquals("E_UNSUPPORTED", f.code)

        mock.request(ClientRequest.TabMove("t-home", null))
        mock.request(ClientRequest.GroupDelete(api.id))
        t = latestTree(mock)
        assertNull(t.tabs.first { it.id == "t-home" }.groupId)
        assertTrue(t.groups.none { it.id == api.id })
    }

    /** The mock publishes every tree change. Snapshot asks for the current one. */
    private suspend fun latestTree(mock: MockBridge): Tree {
        val got = CompletableDeferred<Tree>()
        val job = CoroutineScope(Dispatchers.Unconfined).launch {
            mock.events.collect { if (it is ServerEvent.TreeEvent) got.complete(it.tree) }
        }
        mock.send(ClientRequest.Snapshot)
        val t = got.await()
        job.cancel()
        return t
    }

    @Test
    fun errorsShowTheSentenceNeverTheCode() {
        val sentence = "That tab is in Ghostty and this group is in iTerm2, so it can't move there."
        val err = ServerEvent.decode("""{"t":"err","id":"r1","error":"$sentence","code":"E_SOURCE_MISMATCH"}""") as ServerEvent.Err
        assertEquals(sentence, err.message)
        assertEquals("E_SOURCE_MISMATCH", err.code)
        val bare = ServerEvent.decode("""{"t":"err","id":"r1","code":"E_UNSUPPORTED"}""") as ServerEvent.Err
        assertEquals(FriendlyErrors.forCode("E_UNSUPPORTED"), bare.message)
        assertFalse(bare.message.contains("E_"))
        assertEquals("Unknown tab.", FriendlyErrors.text("unknown tab", null))
        assertEquals("Tab is gone.", FriendlyErrors.text("E_NOT_FOUND: tab is gone", "E_NOT_FOUND"))
        assertEquals(FriendlyErrors.forCode(null), FriendlyErrors.text("E_WHATEVER", "E_WHATEVER"))
    }
}
