package dev.clusty.app.mock

import dev.clusty.app.crypto.Bytes
import dev.clusty.app.net.BridgeException
import dev.clusty.app.net.BridgeService
import dev.clusty.app.net.ConnectionState
import dev.clusty.app.protocol.AgentAction
import dev.clusty.app.protocol.AgentApproval
import dev.clusty.app.protocol.BridgeFeature
import dev.clusty.app.protocol.ClaudeInfo
import dev.clusty.app.protocol.ClientRequest
import dev.clusty.app.protocol.CursorPos
import dev.clusty.app.protocol.Hello
import dev.clusty.app.protocol.MachineInfo
import dev.clusty.app.protocol.ScreenFrame
import dev.clusty.app.protocol.ServerEvent
import dev.clusty.app.protocol.TabAccount
import dev.clusty.app.protocol.TabGroup
import dev.clusty.app.protocol.TermKey
import dev.clusty.app.protocol.TermSession
import dev.clusty.app.protocol.TermTab
import dev.clusty.app.protocol.Tree
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Fake bridge for the demo ("Try the demo" on the pairing screen): the same sample machine as
 * ios/Pajama/Mock/MockBridge.swift (user "alex", project "acme"). No network, nothing stored.
 */
class MockBridge(private val scope: CoroutineScope) : BridgeService {
    private val _state = MutableStateFlow<ConnectionState>(ConnectionState.Idle)
    override val state: StateFlow<ConnectionState> = _state
    private val _events = MutableSharedFlow<ServerEvent>(extraBufferCapacity = 64)
    override val events: SharedFlow<ServerEvent> = _events

    private var tree = initialTree
    private val subscribed = LinkedHashSet<String>()
    private val screens = HashMap<String, MockScreen>()
    private var ticker: Job? = null
    private var tick = 0
    private var nextId = 100

    override fun start() {
        ticker?.cancel()
        ticker = scope.launch {
            _state.value = ConnectionState.Connecting(1)
            delay(450)
            _state.value = ConnectionState.Authenticating
            delay(250)
            _state.value = ConnectionState.Online
            _events.emit(ServerEvent.HelloEvent(Hello("", "mock", MachineInfo(id = "5a1e3b7c5a1e3b7c", name = "Mac", os = "darwin", backend = "iterm2", features = listOf(BridgeFeature.GROUPS_NEST, BridgeFeature.GROUPS_ANY)))))
            _events.emit(ServerEvent.TreeEvent(tree))
            delay(2500)
            _events.emit(ServerEvent.Approval(sampleApproval()))
            while (isActive) {
                delay(250)
                tick++
                for (sid in subscribed.toList()) pushFrame(sid)
            }
        }
    }

    override fun stop() {
        ticker?.cancel()
        ticker = null
        _state.value = ConnectionState.Idle
    }

    override fun retryNow() {}

    override fun send(req: ClientRequest) {
        when (req) {
            is ClientRequest.Subscribe -> { subscribed.add(req.sessionId); pushFrame(req.sessionId) }
            is ClientRequest.Unsubscribe -> subscribed.remove(req.sessionId)
            is ClientRequest.Input -> { screen(req.sessionId).type(req.text); pushFrame(req.sessionId) }
            is ClientRequest.Key -> { screen(req.sessionId).press(req.key); pushFrame(req.sessionId) }
            ClientRequest.Snapshot -> publish()
            else -> scope.launch { runCatching { request(req) } }
        }
    }

    override suspend fun request(req: ClientRequest): JsonObject {
        delay(120)
        fun obj(vararg p: Pair<String, Any?>) = JsonObject(p.filter { it.second != null }.associate { (k, v) ->
            k to when (v) {
                is Boolean -> JsonPrimitive(v)
                is Number -> JsonPrimitive(v)
                else -> JsonPrimitive(v.toString())
            }
        })
        when (req) {
            is ClientRequest.TabCreate -> {
                val dir = req.cwd ?: "/Users/alex"
                val job = if (req.claude) "claude" else req.command ?: "zsh"
                val claude = job.startsWith("claude")
                val id = addTab(req.groupId, dir, job)
                publish()
                return obj("tabId" to id, "sessionId" to "s-$id", "trusted" to if (claude) true else null, "cwd" to if (claude) dir else null)
            }
            is ClientRequest.TabMove -> {
                val tab = findTab(req.tabId)
                req.groupId?.let { gid ->
                    val g = findGroup(gid)
                    if (tab.source != g.source) {
                        throw BridgeException("That tab is in ${label(tab.source)} and this group is in ${label(g.source)}, so it can't move there.", "E_SOURCE_MISMATCH", true)
                    }
                }
                place(tab.id, req.groupId)
                publish()
            }
            is ClientRequest.TabFocus -> {
                val tab = findTab(req.tabId)
                if (tab.canFocus == false) throw BridgeException("${label(tab.source)} can't bring a tab to the front from the phone.", "E_UNSUPPORTED", true)
            }
            is ClientRequest.GroupCreate -> {
                val tabs = req.tabIds.orEmpty().map { findTab(it) }
                val source = tabs.firstOrNull()?.source ?: "iterm2"
                if (tabs.any { it.source != source }) throw BridgeException("Those tabs are in different terminals, so they can't share a group.", "E_SOURCE_MISMATCH", true)
                nextId++
                val id = "g-new$nextId"
                tree = tree.copy(groups = tree.groups + TabGroup(id, req.name, req.color, false, emptyList(), windowOf(source), source = source, canNest = true))
                // iTerm2 can't hold an empty group, so the computer opens a fresh tab in it (like the real bridge).
                if (tabs.isEmpty()) addTab(id, "/Users/alex", "zsh") else tabs.forEach { place(it.id, id) }
                publish()
                return obj("groupId" to id)
            }
            is ClientRequest.GroupRename -> {
                findGroup(req.groupId)
                tree = tree.copy(groups = tree.groups.map { if (it.id == req.groupId) it.copy(name = req.name) else it })
                publish()
            }
            is ClientRequest.GroupColor -> {
                findGroup(req.groupId)
                tree = tree.copy(groups = tree.groups.map { if (it.id == req.groupId) it.copy(color = req.color) else it })
                publish()
            }
            is ClientRequest.GroupDelete -> {
                findGroup(req.groupId)
                // Its tabs stay open and become ungrouped. Its sub-groups move up a level.
                tree = tree.copy(
                    tabs = tree.tabs.map { if (it.groupId == req.groupId) it.copy(groupId = null) else it },
                    groups = tree.groups.filter { it.id != req.groupId }.map { if (it.parentId == req.groupId) it.copy(parentId = null) else it },
                )
                publish()
            }
            is ClientRequest.GroupParent -> {
                val g = findGroup(req.groupId)
                req.parentId?.let { pid ->
                    val p = findGroup(pid)
                    if (p.id == g.id || p.parentId != null || tree.groups.any { it.parentId == g.id }) {
                        throw BridgeException("Groups nest one level deep.", "E_UNSUPPORTED", true)
                    }
                    if (p.source != g.source) throw BridgeException("Those groups are in different terminals, so one can't hold the other.", "E_SOURCE_MISMATCH", true)
                }
                tree = tree.copy(groups = tree.groups.map { if (it.id == g.id) it.copy(parentId = req.parentId) else it })
                publish()
            }
            is ClientRequest.ClaudeStart -> {
                val tab = tree.tabs.firstOrNull { t -> t.sessions.any { it.id == req.sessionId } } ?: throw BridgeException("unknown session")
                val s = tab.sessions.first { it.id == req.sessionId }
                if (s.isClaude) throw BridgeException("Claude Code is already running in this tab.", "E_ALREADY_CLAUDE", true)
                if (s.kind != "shell") throw BridgeException("The tab runs another program.", "E_NOT_SHELL", true)
                val ns = s.copy(job = "claude", kind = "claude", claude = ClaudeInfo("idle"), provider = "claude", model = "claude-opus-5-5")
                tree = tree.copy(tabs = tree.tabs.map { t -> if (t.id == tab.id) t.copy(sessions = t.sessions.map { if (it.id == s.id) ns else it }) else t })
                screens.remove(req.sessionId)
                publish()
                return obj("trusted" to true, "cwd" to (s.cwd ?: "/Users/alex"))
            }
            is ClientRequest.TabClose -> {
                tree = tree.copy(tabs = tree.tabs.filter { it.id != req.tabId }, groups = tree.groups.map { it.copy(tabIds = it.tabIds - req.tabId) })
                publish()
            }
            is ClientRequest.TabRename -> {
                tree = tree.copy(tabs = tree.tabs.map { if (it.id == req.tabId) it.copy(title = req.title) else it })
                publish()
            }
            is ClientRequest.AgentApprove -> {
                _events.emit(ServerEvent.NoticeEvent(dev.clusty.app.protocol.Notice("info", if (req.allow) "Approved. The demo does not run anything." else "Denied.")))
            }
            is ClientRequest.Scrollback -> return JsonObject(mapOf("lines" to kotlinx.serialization.json.JsonArray(screen(req.sessionId).scrollback().map { JsonPrimitive(it) })))
            else -> {}
        }
        return JsonObject(emptyMap())
    }

    private fun publish() {
        _events.tryEmit(ServerEvent.TreeEvent(tree))
    }

    private fun findTab(id: String): TermTab =
        tree.tabs.firstOrNull { it.id == id } ?: throw BridgeException("That tab is no longer open.", "E_NOT_FOUND", true)

    private fun findGroup(id: String): TabGroup =
        tree.groups.firstOrNull { it.id == id } ?: throw BridgeException("That group is no longer there.", "E_NOT_FOUND", true)

    /** Puts a tab in a group (or none), keeping `groupId` and every group's `tabIds` in step. */
    private fun place(tabId: String, groupId: String?) {
        tree = tree.copy(
            tabs = tree.tabs.map { if (it.id == tabId) it.copy(groupId = groupId) else it },
            groups = tree.groups.map { g ->
                val without = g.tabIds - tabId
                g.copy(tabIds = if (g.id == groupId) without + tabId else without)
            },
        )
    }

    /** A new tab in the group's terminal (iTerm2 when ungrouped). Returns its id. */
    private fun addTab(groupId: String?, dir: String, job: String): String {
        nextId++
        val id = "t-new$nextId"
        val claude = job.startsWith("claude")
        val source = tree.groups.firstOrNull { it.id == groupId }?.source ?: "iterm2"
        val s = TermSession(
            id = "s-$id", title = job.substringBefore(' '), cwd = dir, job = job,
            claude = if (claude) ClaudeInfo("idle") else null, kind = kind(job),
            provider = if (claude) "claude" else null, model = if (claude) "claude-opus-5-5" else null,
        )
        val tab = TermTab(id, s.title, null, windowOf(source), tree.tabs.size, listOf(s), source = source, canFocus = source != "pty")
        tree = tree.copy(tabs = tree.tabs + tab)
        place(id, groupId)
        return id
    }

    private fun screen(sid: String): MockScreen = screens.getOrPut(sid) {
        MockScreen(tree.tabs.flatMap { it.sessions }.firstOrNull { it.id == sid })
    }

    private fun pushFrame(sid: String) {
        _events.tryEmit(ServerEvent.FrameEvent(screen(sid).render(sid, tick)))
    }

    companion object {
        const val DEMO_NAME = "Mac (demo)"

        private val mainAccount = TabAccount("main", "Personal", "Max 5x", "#eb5963")
        private val workAccount = TabAccount("work", "Work", "Pro", "#59ebe1")

        private fun kind(job: String): String = when {
            job.startsWith("claude") -> "claude"
            job in setOf("zsh", "bash", "fish", "sh") -> "shell"
            else -> "other"
        }

        private fun tab(id: String, title: String, group: String?, index: Int, cwd: String, job: String, status: String?, detail: String? = null, panes: Int = 1): TermTab {
            val sessions = (0 until panes).map { p ->
                val j = if (p == 0) job else "zsh"
                TermSession(
                    id = "s-$id" + if (p == 0) "" else "-$p",
                    title = if (p == 0) title else "$title (${p + 1})",
                    cwd = "/Users/alex/$cwd".trimEnd('/'),
                    job = j,
                    claude = if (p == 0 && status != null) ClaudeInfo(status, detail) else null,
                    kind = kind(j),
                    account = if (p == 0 && kind(job) == "claude") (if (id.sumOf { it.code } % 3 == 0) workAccount else mainAccount) else null,
                )
            }.toMutableList()
            val first = sessions[0]
            sessions[0] = when {
                job == "codex" -> first.copy(kind = "other", provider = "codex", model = "gpt-6.2-sol")
                job == "agy" -> first.copy(kind = "other", provider = "agy", model = "gemini-3.8-flash-medium")
                first.kind == "claude" -> first.copy(provider = "claude", model = if (id.length % 2 == 0) "claude-opus-5-5" else "claude-sonnet-5-5")
                else -> first
            }
            return TermTab(id, title, group, "w1", index, sessions, source = "iterm2")
        }

        /** What the error sentences call a terminal source. The demo's pty tabs live in Ghostty. */
        private fun label(source: String?): String = when (source) {
            "pty" -> "Ghostty"
            "tmux" -> "tmux"
            else -> "iTerm2"
        }

        /** pty groups and tabs all sit in the one "pty" window (shared contract). */
        private fun windowOf(source: String): String = if (source == "pty") "pty" else "w1"

        val initialTree: Tree by lazy {
            val tabs = listOf(
                tab("t-docs", "api guide", "g-docs", 0, "code/acme/docs", "claude", "working", "Writing the auth section"),
                tab("t-release", "release notes", "g-docs", 1, "code/acme/release-notes", "claude", "done", "3 drafts ready"),
                tab("t-plan", "plan the week", "g-personal", 2, "notes/planning", "claude", "idle"),
                tab("t-notes", "notes", "g-personal", 3, "notes", "nvim", null),
                tab("t-bridge", "api tests", "g-server", 4, "code/acme/api", "claude", "working", "Running npm test, 42 passing", panes = 2),
                tab("t-logs", "server logs", "g-server", 5, "code/acme/infra", "ssh", null),
                tab("t-ios", "ios app", "g-product", 6, "code/acme/ios", "claude", "waiting", "Allow Bash: xcodebuild -scheme App build?"),
                tab("t-web", "web landing", "g-product", 7, "code/acme/web", "claude", "waiting", "Pick a hero layout: 1, 2 or 3"),
                tab("t-dev", "next dev", "g-product", 8, "code/acme/web", "npm run dev", null),
                tab("t-codex", "api refactor", "g-product", 9, "code/acme/api", "codex", null),
                tab("t-agy", "landing copy", "g-docs", 10, "code/acme/site", "agy", null),
                tab("t-home", "~", null, 11, "", "zsh", null),
                tab("t-billing", "billing", "g-billing", 12, "code/acme/billing", "zsh", null),
                // A session started in Ghostty through `clusty run`: a pty holder the bridge can't raise.
                tab("t-ghostty", "deploy script", "g-scratch", 13, "code/acme/scripts", "zsh", null)
                    .copy(windowId = "pty", source = "pty", canFocus = false, terminal = "Ghostty"),
            )
            fun ids(g: String) = tabs.filter { it.groupId == g }.map { it.id }
            fun iterm(id: String, name: String, color: String, parentId: String? = null) =
                TabGroup(id, name, color, false, ids(id), "w1", parentId, source = "iterm2", canNest = true)
            Tree(
                groups = listOf(
                    iterm("g-docs", "DOCS", "#FF375F"),
                    iterm("g-personal", "PERSONAL", "#0A84FF"),
                    iterm("g-server", "SERVER", "#32D74B"),
                    iterm("g-billing", "Billing", "#0A84FF", parentId = "g-server"),
                    iterm("g-product", "PRODUCT", "#FF9F0A"),
                    TabGroup("g-scratch", "SCRATCH", "#BF5AF2", false, ids("g-scratch"), "pty", source = "pty", canNest = true),
                ),
                tabs = tabs,
            )
        }

        fun sampleApproval(nowMs: Long = System.currentTimeMillis()): AgentApproval {
            val args = """{"job":"claude","key":"enter","kind":"claude","sessionId":"s-t-ios","tabId":"t-ios","task":"Run the iOS build","text":"yes, run the build"}"""
            val bytes = "pajama-action-v1\nsend_to_terminal\n$args"
            return AgentApproval(
                approvalId = "ap_mock_1", tool = "send_to_terminal", summary = "Type into “ios app”",
                action = AgentAction("send_to_terminal"), actionBytesB64 = Bytes.b64(Bytes.utf8(bytes)),
                expiresAt = (nowMs + 60_000).toDouble(), tier = 2, warnings = emptyList(),
                utterance = "tell the ios one to go ahead with the build", influencedByTerminalOutput = false,
            )
        }
    }
}

/** One fake terminal. Renders a Claude Code style screen as a full ANSI repaint, like the iOS MockScreen. */
class MockScreen(session: TermSession?) {
    val cols = 64
    val rows = 34
    private val history = ArrayList<String>()
    private var input = ""
    private val cwd = (session?.cwd ?: "/Users/alex").replace(Regex("^/Users/[^/]+"), "~")
    private val status = session?.claude?.status
    private val detail = session?.claude?.detail
    private val job = session?.job ?: "zsh"
    private val isClaude = job.startsWith("claude")

    private val reset = "\u001b[0m"
    private fun fg(n: Int) = "\u001b[38;5;${n}m"
    private val bold = "\u001b[1m"
    private val dim = "\u001b[2m"

    init {
        history += if (isClaude) claudeIntro() else shellIntro()
    }

    fun type(text: String) {
        input += text
    }

    fun press(key: TermKey) {
        when (key) {
            TermKey.Enter -> {
                val line = input
                input = ""
                if (line.isEmpty()) return
                history += if (isClaude) {
                    listOf("", "${fg(245)}>$reset $line", "", "${fg(255)}⏺$reset On it. Reading the files I need first.")
                } else {
                    listOf("${fg(114)}alex@mac$reset ${fg(75)}$cwd$reset % $line", "zsh: command queued from Clusty")
                }
            }
            TermKey.Backspace -> if (input.isNotEmpty()) input = input.dropLast(1)
            TermKey.CtrlC -> { input = ""; history += "${fg(203)}^C$reset" }
            else -> {}
        }
    }

    fun scrollback(): List<String> =
        (1..40).map { "${fg(240)}${it.toString().padStart(4)}$reset  ${fg(250)}npm test: suite ${it % 7 + 1} ${fg(114)}✓ passed$reset" } + history

    private fun visibleLength(s: String): Int {
        var n = 0
        var inEsc = false
        for (c in s) {
            if (inEsc) { if (c.code in 0x40..0x7e && c != '[') inEsc = false; continue }
            if (c == '\u001b') { inEsc = true; continue }
            n++
        }
        return n
    }

    private fun box(lines: List<String>, color: Int): List<String> {
        val w = cols - 2
        val top = "${fg(color)}╭" + "─".repeat(w) + "╮$reset"
        val bot = "${fg(color)}╰" + "─".repeat(w) + "╯$reset"
        val mid = lines.map { l -> "${fg(color)}│$reset " + l + " ".repeat(maxOf(0, w - 1 - visibleLength(l))) + "${fg(color)}│$reset" }
        return listOf(top) + mid + listOf(bot)
    }

    private fun claudeIntro(): List<String> =
        box(listOf("${fg(216)}✻$reset ${bold}Welcome to Claude Code$reset", "", "$dim  cwd: $cwd$reset"), 216) +
            listOf("", "${fg(245)}>$reset add a settings screen with a dark mode toggle", "") +
            listOf("${fg(255)}⏺$reset I'll add a SettingsView with the toggle and keep", "  the choice in the app's preferences.", "") +
            listOf("${fg(114)}⏺$reset ${bold}Update$reset(App/Settings/SettingsView.swift)", "  $dim⎿$reset  Updated with ${fg(114)}142 additions$reset and ${fg(203)}3 removals$reset", "") +
            listOf("${fg(114)}⏺$reset ${bold}Read$reset(App/Core/Preferences.swift)", "  $dim⎿$reset  Read 312 lines", "")

    private fun shellIntro(): List<String> = listOfNotNull(
        "${dim}Last login: Wed Nov 19 23:41:07 on ttys004$reset",
        "${fg(114)}alex@mac$reset ${fg(75)}$cwd$reset % $job",
        if (job.contains("dev")) "${fg(81)}  ▲ Next.js 16.0$reset" else null,
        if (job.contains("dev")) "  - Local:   http://localhost:3000" else null,
        if (job.contains("dev")) "${fg(114)} ✓ Ready in 812ms$reset" else null,
    )

    fun render(sessionId: String, tick: Int): ScreenFrame {
        val lines = ArrayList(history)
        val cursorLine: Int
        val cursorX: Int
        if (isClaude) {
            when (status) {
                "working" -> {
                    val spin = listOf("✻", "✶", "✳", "✢", "·", "✢", "✳", "✶")[tick % 8]
                    lines += listOf("${fg(216)}$spin$reset ${fg(216)}${detail ?: "Thinking"}…$reset $dim(${12 + tick / 4}s · esc to interrupt)$reset", "")
                }
                "waiting" -> {
                    val ask = detail ?: "Do you want to proceed?"
                    val short = if (ask.length > cols - 6) ask.take(cols - 7) + "…" else ask
                    lines += box(listOf("$bold$short$reset", "", "${fg(75)}❯ 1. Yes$reset", "  2. Yes, and don't ask again this session", "  3. No, and tell Claude what to do $dim(esc)$reset"), 75)
                }
                "done" -> lines += listOf("${fg(114)}⏺$reset Done. All checks pass.", "")
            }
            lines += box(listOf("${fg(245)}>$reset $input"), 240)
            lines += "$dim  ? for shortcuts$reset"
            cursorLine = lines.size - 3
            cursorX = 4 + input.length
        } else {
            lines += "${fg(114)}alex@mac$reset ${fg(75)}$cwd$reset % $input"
            cursorLine = lines.size - 1
            cursorX = visibleLength(lines[cursorLine])
        }
        val drop = maxOf(0, lines.size - rows)
        val shown = lines.takeLast(rows)
        return ScreenFrame(sessionId, cols, rows, CursorPos(cursorX, maxOf(0, cursorLine - drop)), "\u001b[H\u001b[2J" + shown.joinToString("\r\n"))
    }
}
