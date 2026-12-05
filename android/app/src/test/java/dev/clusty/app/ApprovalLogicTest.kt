package dev.clusty.app

import dev.clusty.app.mock.MockBridge
import dev.clusty.app.mock.MockScreen
import dev.clusty.app.protocol.ActionNames
import dev.clusty.app.protocol.HiddenChars
import dev.clusty.app.protocol.TermKey
import dev.clusty.app.ui.approval.approvalBlock
import dev.clusty.app.ui.approval.resolveTarget
import dev.clusty.app.ui.home.needsYou
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalLogicTest {
    @Test
    fun plainWordsAndRiskLabels() {
        assertEquals("Type into a terminal", ActionNames.plain("send_to_terminal"))
        assertEquals("Start a new agent", ActionNames.plain("spawn_worker"))
        assertEquals("Close a tab", ActionNames.plain("close_tab"))
        assertEquals("Low risk", ActionNames.tierLabel(1))
        assertEquals("Check this", ActionNames.tierLabel(2))
        assertEquals("Risky", ActionNames.tierLabel(3))
    }

    @Test
    fun demoApprovalResolvesItsTargetAndCanBeAllowed() {
        val a = MockBridge.sampleApproval()
        val signed = a.signedAction!!
        val (title, problem) = resolveTarget(signed, MockBridge.initialTree)
        assertEquals("ios app", title)
        assertNull(problem)
        assertNull(approvalBlock(a, signed, problem))
        // Another machine's tree without that session blocks Allow.
        val (_, missing) = resolveTarget(signed, dev.clusty.app.protocol.Tree())
        assertEquals("The target terminal is not open on that machine.", approvalBlock(a, signed, missing))
        assertEquals("The signed action is unreadable.", approvalBlock(a.copy(actionBytesB64 = "bm9wZQ"), null, null))
    }

    @Test
    fun hiddenCharactersAreShown() {
        assertEquals("ls<U+202E>", HiddenChars.reveal("ls‮"))
        assertEquals("a<U+000A>b", HiddenChars.reveal("a\nb"))
        assertEquals("a\nb", HiddenChars.reveal("a\nb", allowNewlines = true))
        assertEquals("x\n[4 blank lines]\ny", HiddenChars.collapseBlankRuns("x\n\n\n\n\ny"))
    }

    @Test
    fun demoNeedsYouAndScreens() {
        assertEquals(listOf("t-ios", "t-web"), needsYou(MockBridge.initialTree).map { it.id })
        val s = MockScreen(MockBridge.initialTree.tabs.first { it.id == "t-ios" }.primary)
        s.type("hello")
        val f = s.render("s-t-ios", 0)
        assertTrue(f.ansi.startsWith("\u001b[H\u001b[2J"))
        assertTrue(f.plainRows.any { it.contains("hello") })
        s.press(TermKey.Enter)
        assertTrue(s.render("s-t-ios", 1).plainRows.any { it.contains("On it.") })
    }
}
