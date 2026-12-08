import Foundation
import UIKit

/// Fake bridge for `-mock` and the in-app demo ("Try the demo" on the pairing screen, Release too):
/// a realistic tree, Claude Code looking frames, ports and uploads. Lets the whole UI run without a
/// computer. Every name, path and text here is neutral sample content (user "alex", project "acme").
final class MockBridge: BridgeService {
    var onEvent: ((ServerEvent) -> Void)?
    var onState: ((ConnectionState) -> Void)?
    var fingerprint: String { paired.fingerprint }
    /// The machine this fake bridge plays (`-machines 2` runs a Mac and a Linux devbox).
    let paired: PairedMac
    private var isMac: Bool { paired.machineName == "Mac" }

    init(paired: PairedMac = MockBridge.pairedMac) {
        self.paired = paired
        tree = switch (paired.machineName == "Mac", LaunchOptions.tree) {
        case (false, _): MockBridge.serverTree
        case (true, "mixed"): MockBridge.mixedTree
        case (true, "empty"): .empty
        default: MockBridge.initialTree
        }
    }

    /// `-tree mixed`: the bridge reports sources, so it also says every source has groups.
    private var reportsSources: Bool { tree.tabs.contains { $0.source != nil } || tree.groups.contains { $0.source != nil } }

    static let pairedMac = PairedMac(host: "alex-mac.tail0c0ffee.ts.net", ip: "100.101.7.42", port: 7878,
                                     fingerprint: String(repeating: "5a1e3b7c", count: 8), deviceId: "dev_mock_7f3a9c21",
                                     pairedAt: Date(), machineName: "Mac")

    /// The demo's one machine. Its slot is never stored: the demo keeps nothing in the Keychain.
    static let demoSlot = "demo"

    /// The paired machines the mock app starts with. `-machines 2`: the Mac twice (an old slot from an
    /// earlier pairing plus the newer one, the bug the launch migration merges) and a distinct devbox.
    static var records: [(slot: String, mac: PairedMac)] {
        guard LaunchOptions.value("-machines") == "2" else { return [("", pairedMac)] }
        var old = pairedMac
        old.pairedAt = Date(timeIntervalSinceNow: -86_400)
        old.deviceId = "dev_mock_old"
        let devbox = PairedMac(host: "devbox.tail0c0ffee.ts.net", ip: "100.64.0.10", port: 7878,
                               fingerprint: String(repeating: "c0ffee11", count: 8), deviceId: "dev_mock_devbox",
                               pairedAt: Date(timeIntervalSinceNow: -3_600), machineName: "Devbox")
        return [("", old), ("a1b2c3d4", pairedMac), ("e5f60718", devbox)]
    }
    static let featuredTabId = "t-ios"
    static let featuredGroupId = "g-product"
    static let previewScheme = "pajama-mock"

    private var tree: Tree
    private var subscribed: Set<String> = []
    private var screens: [String: MockScreen] = [:]
    private var ticker: Task<Void, Never>?
    private var tick = 0
    private var nextId = 100
    // Yap Lord thread (agent.history, agent.item), same shapes as agent/src/thread.ts.
    private var threadId = UUID().uuidString.lowercased()
    private var thread: [ThreadItem] = MockBridge.seedThread
    private var nextSeq = MockBridge.seedThread.count + 1
    /// Yap Lord's brain (ROUND8 C). OpenAI has no key file, Gemini's has the wrong mode.
    private var brain = BrainChoice(provider: "claude", model: "claude-haiku-5-5")
    /// The fake Chrome tab while a takeover runs (Mac only).
    private var takeoverTab: MockTakeoverTab?
    /// `-screen takeover…`: the Mac offers a takeover right after connecting.
    static var offersTakeover: Bool { LaunchOptions.screen?.hasPrefix("takeover") ?? false }

    func start() {
        onState?(.connecting(host: paired.host, attempt: 1))
        ticker?.cancel()
        ticker = Task {
            try? await Task.sleep(for: .milliseconds(450))
            onState?(.authenticating)
            try? await Task.sleep(for: .milliseconds(250))
            onState?(.online)
            // `-screen mac-notakeover`: a Mac whose bridge has no Clusty Takeover (the setup row).
            let takeover = LaunchOptions.screen == "mac-notakeover" ? [] : [BridgeFeature.takeover, BridgeFeature.takeoverDesktop]
            let features = (isMac ? ["mac.clipboard", "mac.open", "mac.screenshot"] + takeover : []) + ["accounts", "usage", "resume", "brief", BridgeFeature.replies, BridgeFeature.providers] + (isMac ? [BridgeFeature.groupsNest] : [BridgeFeature.health])
                + (reportsSources ? [BridgeFeature.groupsAny] : [])
            var info = MachineInfo(id: paired.machineId, name: paired.machineName, os: isMac ? "darwin" : "linux",
                                   backend: isMac ? "iterm2" : "tmux", features: features)
            // The devbox has Claude and Codex only (no Gemini there).
            info.providers = isMac ? Self.providers : Array(Self.providers.prefix(2))
            onEvent?(.hello(Hello(nonce: "", serverVersion: "mock", machine: info, brain: brain)))
            onEvent?(.tree(tree))
            if LaunchOptions.screen == "approval" { onEvent?(.agentApproval(Self.sampleApproval)) }
            if isMac && Self.offersTakeover {
                try? await Task.sleep(for: .milliseconds(600))
                onEvent?(.takeoverOffer(MockTakeoverTab.sampleOffer))
            }
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                tick += 1
                for sid in subscribed { pushFrame(sid) }
            }
        }
    }

    func stop() {
        ticker?.cancel()
        ticker = nil
        takeoverTab?.stop()
        takeoverTab = nil
        onState?(.idle)
    }

    func send(_ req: ClientRequest) {
        switch req {
        case let .subscribe(sid):
            subscribed.insert(sid)
            pushFrame(sid)
        case let .unsubscribe(sid):
            subscribed.remove(sid)
        case let .input(sid, text, _, _, _, _):
            screen(sid).type(text)
            pushFrame(sid)
        case let .key(sid, key, _, _, _, _):
            screen(sid).press(key)
            pushFrame(sid)
        default:
            Task { _ = try? await request(req) }
        }
    }

    func request(_ req: ClientRequest) async throws -> Data {
        // Takeover input answers fast, like the bridge on a tailnet.
        try await Task.sleep(for: .milliseconds(req.takeoverId != nil ? 35 : 120))
        let enc = JSONEncoder()
        switch req {
        case .snapshot:
            return try enc.encode(tree)
        case .replies:
            return try enc.encode(["replies": Self.replies])
        case let .scrollback(sid, _):
            return try enc.encode(["lines": screen(sid).scrollback()])
        case .portsList:
            return try enc.encode(["ports": Self.ports])
        case .usageGet:
            return try enc.encode(UsageReport(accounts: Self.usage(), machine: nil))
        case .healthGet:
            return try enc.encode(Self.health)
        case let .tabAccount(sid):
            let acct = tree.tabs.flatMap(\.sessions).first { $0.id == sid }?.account
            let details: Any = acct.map {
                ["id": $0.id ?? NSNull(), "label": $0.label, "plan": $0.plan ?? NSNull(), "color": $0.color ?? NSNull(),
                 "email": "alex@example.com", "organizationName": NSNull()] as [String: Any]
            } ?? NSNull()
            return try JSONSerialization.data(withJSONObject: ["sessionId": sid, "account": details])
        case let .portsOpen(port):
            return try enc.encode(["url": "\(Self.previewScheme)://\(port)/?t=one-time"])
        case let .tabCreate(groupId, cwd, command, _, claude, _, _):
            nextId += 1
            let id = "t-new\(nextId)"
            var dir = cwd ?? "/Users/alex"
            if dir.hasPrefix("~") { dir = "/Users/alex" + dir.dropFirst() }
            let job = claude ? "claude" : command ?? "zsh"
            let title = job.split(separator: " ").first.map(String.init) ?? "zsh"
            let isClaude = job.hasPrefix("claude")
            var tab = TermTab(id: id, title: title, groupId: groupId, windowId: "w1", index: tree.tabs.count,
                              sessions: [TermSession(id: "s-\(id)", title: title, cwd: dir, job: job,
                                                     claude: isClaude ? ClaudeInfo(status: .idle) : nil,
                                                     kind: Self.kind(job))])
            if isClaude {
                tab.sessions[0].provider = "claude"
                tab.sessions[0].model = "claude-opus-5-5"
            }
            tree.tabs.append(placed(tab))
            if let gid = groupId, let gi = tree.groups.firstIndex(where: { $0.id == gid }) { tree.groups[gi].tabIds.append(id) }
            publish()
            if claude {
                return try JSONSerialization.data(withJSONObject: ["tabId": id, "sessionId": "s-\(id)", "trusted": Self.trusted(dir), "cwd": dir])
            }
            return try enc.encode(["tabId": id, "sessionId": "s-\(id)"])
        case let .tabCreateAgent(groupId, cwd, provider, account, _):
            nextId += 1
            let id = "t-new\(nextId)"
            var dir = cwd ?? "/Users/alex"
            if dir.hasPrefix("~") { dir = "/Users/alex" + dir.dropFirst() }
            var session = TermSession(id: "s-\(id)", title: provider, cwd: dir, job: provider, kind: "other")
            session.provider = provider
            session.model = Self.providers.first { $0.id == provider }?.defaultModel
            if provider == AgentProvider.codex { session.account = Self.codexAccount(account) }
            tree.tabs.append(placed(TermTab(id: id, title: AgentProvider.label(provider).lowercased(), groupId: groupId, windowId: "w1",
                                            index: tree.tabs.count, sessions: [session])))
            if let gid = groupId, let gi = tree.groups.firstIndex(where: { $0.id == gid }) { tree.groups[gi].tabIds.append(id) }
            publish()
            return try JSONSerialization.data(withJSONObject: ["tabId": id, "sessionId": "s-\(id)", "trusted": true, "cwd": dir,
                                                               "account": account ?? "main", "provider": provider])
        case let .agentStart(sid, provider, account, _):
            guard let ti = tree.tabs.firstIndex(where: { $0.sessions.contains { $0.id == sid } }),
                  let si = tree.tabs[ti].sessions.firstIndex(where: { $0.id == sid }) else {
                throw BridgeError.server("unknown session")
            }
            let session = tree.tabs[ti].sessions[si]
            if session.agentProvider != nil { throw BridgeError.serverCode("an agent already runs in this session", code: "E_ALREADY_AGENT") }
            if session.kind != "shell" { throw BridgeError.serverCode("The tab runs another program.", code: "E_NOT_SHELL") }
            tree.tabs[ti].sessions[si].job = provider
            tree.tabs[ti].sessions[si].kind = "other"
            tree.tabs[ti].sessions[si].provider = provider
            tree.tabs[ti].sessions[si].model = Self.providers.first { $0.id == provider }?.defaultModel
            if provider == AgentProvider.codex { tree.tabs[ti].sessions[si].account = Self.codexAccount(account) }
            screens[sid] = nil
            publish()
            let cwd = session.cwd ?? "/Users/alex"
            return try JSONSerialization.data(withJSONObject: ["trusted": true, "cwd": cwd, "account": account ?? "main", "resume": false, "provider": provider])
        case .agentBrainGet:
            return try JSONSerialization.data(withJSONObject: brainReply())
        case let .agentBrainSet(provider, model):
            guard let opt = Self.brainOptions(current: brain).first(where: { $0.provider == provider }) else {
                throw BridgeError.serverCode("unknown brain", code: "E_UNKNOWN_BRAIN")
            }
            if opt.needsKey { throw BridgeError.serverCode("that brain needs an API key", code: "E_NEEDS_KEY") }
            brain = BrainChoice(provider: provider, model: model ?? opt.model)
            onEvent?(.agentStatus(AgentStatus(state: "idle", brain: brain)))
            return try JSONSerialization.data(withJSONObject: brainReply())
        case let .claudeStart(sid, _, _):
            guard let ti = tree.tabs.firstIndex(where: { $0.sessions.contains { $0.id == sid } }),
                  let si = tree.tabs[ti].sessions.firstIndex(where: { $0.id == sid }) else {
                throw BridgeError.server("unknown session")
            }
            let session = tree.tabs[ti].sessions[si]
            if session.isClaude {
                throw BridgeError.serverCode("Claude Code is already running in this tab.", code: "E_ALREADY_CLAUDE")
            }
            if session.kind != "shell" {
                throw BridgeError.serverCode("The tab runs another program.", code: "E_NOT_SHELL")
            }
            tree.tabs[ti].sessions[si].job = "claude"
            tree.tabs[ti].sessions[si].kind = "claude"
            tree.tabs[ti].sessions[si].claude = ClaudeInfo(status: .idle)
            tree.tabs[ti].sessions[si].provider = "claude"
            tree.tabs[ti].sessions[si].model = "claude-opus-5-5"
            screens[sid] = nil
            publish()
            let cwd = session.cwd ?? "/Users/alex"
            return try JSONSerialization.data(withJSONObject: ["trusted": Self.trusted(cwd), "cwd": cwd])
        case let .tabClose(tabId):
            tree.tabs.removeAll { $0.id == tabId }
            for i in tree.groups.indices { tree.groups[i].tabIds.removeAll { $0 == tabId } }
            publish()
        case let .tabMove(tabId, groupId, _):
            // Like the bridge: a tab moves only into a group of its own terminal.
            if let gid = groupId, let g = tree.groups.first(where: { $0.id == gid }),
               let t = tree.tabs.first(where: { $0.id == tabId }), !TerminalSource.same(t.source, g.source) {
                throw BridgeError.serverCode("That tab is in Ghostty and this group is in iTerm2, so it can't move there.",
                                             code: TerminalErrors.sourceMismatch)
            }
            for i in tree.groups.indices { tree.groups[i].tabIds.removeAll { $0 == tabId } }
            if let gid = groupId, let gi = tree.groups.firstIndex(where: { $0.id == gid }) { tree.groups[gi].tabIds.append(tabId) }
            if let ti = tree.tabs.firstIndex(where: { $0.id == tabId }) { tree.tabs[ti].groupId = groupId }
            publish()
        case let .tabRename(tabId, title):
            if let ti = tree.tabs.firstIndex(where: { $0.id == tabId }) { tree.tabs[ti].title = title }
            publish()
        case let .sessionRename(sessionId, name):
            for ti in tree.tabs.indices {
                if let si = tree.tabs[ti].sessions.firstIndex(where: { $0.id == sessionId }) { tree.tabs[ti].sessions[si].name = name.isEmpty ? nil : name }
            }
            publish()
        case let .groupCreate(name, color, tabIds):
            nextId += 1
            let gid = "g-\(nextId)"
            var group = TabGroup(id: gid, name: name, color: color, collapsed: false, tabIds: tabIds ?? [])
            // The group lives in its first tab's terminal (iTerm2 when it starts empty).
            if reportsSources {
                let first = tree.tabs.first { tabIds?.contains($0.id) == true }
                group.source = first?.source ?? TerminalSource.iterm2
                group.windowId = first?.windowId ?? "w1"
                group.canNest = true
            }
            tree.groups.append(group)
            for i in tree.tabs.indices where tabIds?.contains(tree.tabs[i].id) == true {
                for g in tree.groups.indices where tree.groups[g].id != gid { tree.groups[g].tabIds.removeAll { $0 == tree.tabs[i].id } }
                tree.tabs[i].groupId = gid
            }
            publish()
            return try enc.encode(["groupId": gid])
        case let .groupRename(gid, name):
            if let gi = tree.groups.firstIndex(where: { $0.id == gid }) { tree.groups[gi].name = name }
            publish()
        case let .groupColor(gid, color):
            if let gi = tree.groups.firstIndex(where: { $0.id == gid }) { tree.groups[gi].color = color }
            publish()
        case let .macChallenge(action):
            return try enc.encode(["challengeId": "ch_mock_\(action)", "nonce": "bW9jaw"])
        case .macClipboardGet:
            return try enc.encode(["text": "npm run dev -- --port 5173"])
        case .macScreenshot:
            return try enc.encode(["screenshotId": "shot_mock", "path": "/v1/screenshot/shot_mock"])
        case let .macOpen(url):
            return try enc.encode(["url": url])
        case let .agentHistory(before, limit):
            let all = thread.filter { before == nil || $0.seq < before! }
            let page = Array(all.suffix(min(200, max(1, limit ?? 50))))
            return try enc.encode(AgentHistoryReply(threadId: threadId, items: page, more: all.count > page.count))
        case let .agentSay(text, source):
            emitItem(ThreadItem(seq: 0, at: 0, kind: .user, text: text, source: source))
            Task { await mockTurn(text) }
        case .agentReset:
            threadId = UUID().uuidString.lowercased()
            thread = []
            nextSeq = 1
        case .agentActive:
            break
        case .agentBriefGet:
            return try enc.encode(Self.sampleBrief(tree: tree))
        case let .takeoverAccept(id, _, shared):
            guard isMac, id == MockTakeoverTab.offerId, takeoverTab == nil else { throw BridgeError.serverCode("unknown, used or expired takeover", code: "E_TAKEOVER_GONE") }
            if MockTakeoverTab.sampleOffer.otherDebugger && !shared {
                throw BridgeError.serverCode("another tool is controlling this tab, confirm to share control", code: "E_TAKEOVER_OTHER_DEBUGGER")
            }
            let tab = MockTakeoverTab(id: id) { [weak self] ev in
                if case .takeoverEnd = ev { self?.takeoverTab = nil }
                self?.onEvent?(ev)
            }
            takeoverTab = tab
            tab.start()
            let endsAt = (Date().timeIntervalSince1970 + TakeoverWire.hardLimit) * 1000
            return try JSONSerialization.data(withJSONObject: ["id": id, "origin": MockTakeoverTab.origin, "endsAt": endsAt])
        case let .takeoverTap(id, nx, ny):
            try mockTab(id).tap(nx: nx, ny: ny)
        case let .takeoverScroll(id, _, _, dy):
            try mockTab(id).scroll(dy: dy)
        case let .takeoverText(id, s):
            try mockTab(id).text(s)
        case let .takeoverKey(id, name):
            try mockTab(id).key(name)
        case let .takeoverCompose(id, s, _, _):
            try mockTab(id).compose(s)
        case let .takeoverDone(id, ok):
            try mockTab(id).end(ok ? .done : .failed)
        case let .groupParent(gid, parent):
            if let pid = parent, let g = tree.groups.first(where: { $0.id == gid }), let p = tree.groups.first(where: { $0.id == pid }),
               !TerminalSource.same(g.source, p.source) {
                throw BridgeError.serverCode("Groups nest only inside one terminal.", code: TerminalErrors.sourceMismatch)
            }
            if let gi = tree.groups.firstIndex(where: { $0.id == gid }) { tree.groups[gi].parentId = parent }
            publish()
        case let .groupDelete(gid):
            for i in tree.groups.indices where tree.groups[i].parentId == gid { tree.groups[i].parentId = nil }
            tree.groups.removeAll { $0.id == gid }
            for i in tree.tabs.indices where tree.tabs[i].groupId == gid { tree.tabs[i].groupId = nil }
            publish()
        default:
            break
        }
        return Data("{}".utf8)
    }

    /// A fake Mac desktop for the screenshot viewer.
    func fetch(path: String) async throws -> Data {
        try await Task.sleep(for: .milliseconds(600))
        let size = CGSize(width: 1470, height: 956)
        let img = UIGraphicsImageRenderer(size: size).image { ctx in
            UIColor(red: 0.11, green: 0.12, blue: 0.2, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))
            UIColor(red: 0.06, green: 0.07, blue: 0.1, alpha: 1).setFill()
            ctx.cgContext.fill(CGRect(x: 120, y: 90, width: 1230, height: 760))
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.monospacedSystemFont(ofSize: 22, weight: .regular),
                                                        .foregroundColor: UIColor(red: 0.86, green: 0.88, blue: 0.92, alpha: 1)]
            let lines = ["alex@mac ~/code/acme/api % npm test", "", "  ✓ sign in (42 ms)", "  ✓ invoices (17 ms)",
                         "  ✓ webhooks (88 ms)", "", "Tests: 42 passed, 42 total"]
            for (i, l) in lines.enumerated() { (l as NSString).draw(at: CGPoint(x: 160, y: 140 + i * 34), withAttributes: attrs) }
        }
        return img.pngData() ?? Data()
    }

    func upload(fileURL: URL, filename: String) async throws -> UploadResult {
        try await Task.sleep(for: .seconds(1.2))
        let name = filename.removingPercentEncoding ?? filename
        let path = "/Users/alex/.pajama/uploads/2026-11-19/3f9c1e2a-\(name)"
        let isVideo = ["mov", "mp4", "m4v"].contains(fileURL.pathExtension.lowercased())
        return UploadResult(path: path, frames: isVideo ? (1...3).map { "\(path).frames/\(String(format: "%03d", $0)).jpg" } : nil)
    }

    private func publish() { onEvent?(.tree(tree)) }

    /// A new tab lands in its group's terminal (iTerm2 when ungrouped), like the bridge's composite source.
    private func placed(_ tab: TermTab) -> TermTab {
        guard reportsSources else { return tab }
        var t = tab
        let g = tab.groupId.flatMap { gid in tree.groups.first { $0.id == gid } }
        t.source = g?.source ?? TerminalSource.iterm2
        t.windowId = g?.windowId ?? "w1"
        return t
    }

    // MARK: Providers and brains (ROUND8)

    static let providers: [ProviderInfo] = [
        ProviderInfo(id: "claude", label: "Claude", accounts: true),
        ProviderInfo(id: "codex", label: "Codex", accounts: true, defaultModel: "gpt-6.2-sol"),
        ProviderInfo(id: "agy", label: "Gemini", accounts: false, defaultModel: "gemini-3.8-flash-medium"),
    ]

    static let codexWork = TabAccount(id: "codex-work", label: "Codex work", plan: nil, color: "#3fcf9a")

    private static func codexAccount(_ id: String?) -> TabAccount {
        id == codexWork.id ? codexWork : TabAccount(id: "main", label: "Main", plan: nil, color: "#9aa3b5")
    }

    static func brainOptions(current: BrainChoice) -> [BrainOption] {
        func model(_ p: String, _ d: String) -> String { current.provider == p ? current.model : d }
        return [
            BrainOption(provider: "claude", model: model("claude", "claude-haiku-5-5"), needsKey: false),
            BrainOption(provider: "openai", model: model("openai", "gpt-6.1-terra"), needsKey: true,
                        keyFile: "~/.pajama/keys/openai", keyProblem: "missing"),
            BrainOption(provider: "gemini", model: model("gemini", "gemini-3.8-flash"),
                        needsKey: LaunchOptions.value("-brainkeys") != "gemini",
                        keyFile: "~/.pajama/keys/gemini", keyProblem: LaunchOptions.value("-brainkeys") == "gemini" ? nil : "mode 644, must be 600"),
        ]
    }

    private func brainReply() -> [String: Any] {
        ["current": ["provider": brain.provider, "model": brain.model],
         "available": Self.brainOptions(current: brain).map { o -> [String: Any] in
             var d: [String: Any] = ["provider": o.provider, "model": o.model, "needsKey": o.needsKey]
             if let f = o.keyFile { d["keyFile"] = f }
             if let k = o.keyProblem { d["keyProblem"] = k }
             return d
         }]
    }

    private func mockTab(_ id: String) throws -> MockTakeoverTab {
        guard let t = takeoverTab, t.id == id else { throw BridgeError.serverCode("no such running takeover", code: "E_TAKEOVER_GONE") }
        return t
    }

    // MARK: Yap Lord

    private static var nowMs: Double { Date().timeIntervalSince1970 * 1000 }

    /// Appends (seq 0) or updates in place (known seq), then pushes `agent.item`. Returns the stored item.
    @discardableResult
    private func emitItem(_ item: ThreadItem) -> ThreadItem {
        var it = item
        if let i = thread.firstIndex(where: { $0.seq == item.seq }) {
            it.at = thread[i].at
            thread[i] = it
        } else {
            it.seq = nextSeq
            it.at = Self.nowMs
            nextSeq += 1
            thread.append(it)
        }
        onEvent?(.agentItem(AgentItemEvent(threadId: threadId, item: it)))
        return it
    }

    private func agentSays(_ text: String) {
        let it = emitItem(ThreadItem(seq: 0, at: 0, kind: .agent, text: text))
        onEvent?(.agentMsg(AgentMsg(role: "agent", text: text, speak: true, seq: it.seq)))
    }

    /// A fake turn: a reply, a hand-off card that goes sent, working, done, and the fixed spoken line.
    private func mockTurn(_ said: String) async {
        let tid = threadId
        onEvent?(.agentStatus(AgentStatus(state: "thinking", brain: brain)))
        try? await Task.sleep(for: .milliseconds(900))
        guard tid == threadId else { return }
        agentSays("On it. I'll hand that to the ios app tab.")
        let task = String(said.prefix(80))
        var card = emitItem(ThreadItem(seq: 0, at: 0, kind: .handoff, handoffId: "h-\(nextSeq)", task: task,
                                       tabId: Self.featuredTabId, sessionId: "s-\(Self.featuredTabId)", status: "sent",
                                       updatedAt: Self.nowMs))
        onEvent?(.agentStatus(AgentStatus(state: "idle", brain: brain)))
        for status in ["working", "done"] {
            try? await Task.sleep(for: .seconds(status == "working" ? 1.5 : 4))
            guard tid == threadId else { return }
            card.status = status
            card.updatedAt = Self.nowMs
            if status == "done" {
                card.summary = "Claude finished: build succeeded, 0 errors."
                card.terminalDerived = true
            }
            card = emitItem(card)
        }
        agentSays("\(task): done.")
    }

    static let seedThread: [ThreadItem] = {
        let t0 = Date().addingTimeInterval(-3 * 3600).timeIntervalSince1970 * 1000
        func at(_ min: Double) -> Double { t0 + min * 60_000 }
        var items: [ThreadItem] = []
        // Older filler so scrolling up pages through agent.history with `before`.
        for i in 0..<70 {
            items.append(ThreadItem(seq: 0, at: at(Double(i)), kind: i.isMultiple(of: 2) ? .user : .agent,
                                    text: i.isMultiple(of: 2) ? "Earlier question \(i / 2 + 1)" : "Earlier answer \(i / 2 + 1).",
                                    source: i.isMultiple(of: 2) ? "phone" : nil))
        }
        items += [
            ThreadItem(seq: 0, at: at(100), kind: .note, text: "I lost the earlier context of this thread."),
            ThreadItem(seq: 0, at: at(101), kind: .user, text: "what are my terminals doing", source: "watch"),
            ThreadItem(seq: 0, at: at(101.2), kind: .agent, text: "Two agents need you: ios app and web landing. The API tests are running."),
            ThreadItem(seq: 0, at: at(102), kind: .user, text: "have the docs one draft the release notes", source: "phone"),
            ThreadItem(seq: 0, at: at(102.3), kind: .agent, text: "Sent it to release notes. I'll tell you when it's done."),
            ThreadItem(seq: 0, at: at(102.4), kind: .handoff, handoffId: "h-a", task: "Draft the release notes for 2.4",
                       tabId: "t-release", sessionId: "s-t-release", status: "done",
                       summary: "Claude is idle: 3 drafts ready in docs/release-notes.md.", terminalDerived: true, updatedAt: at(110)),
            ThreadItem(seq: 0, at: at(110.1), kind: .agent, text: "Draft the release notes for 2.4: done."),
            ThreadItem(seq: 0, at: at(111), kind: .user, text: "start a worker on the ios build and the web hero", source: "phone"),
            ThreadItem(seq: 0, at: at(111.4), kind: .handoff, handoffId: "h-b", task: "Fix the iOS build warnings",
                       tabId: "t-ios", sessionId: "s-t-ios", status: "waiting",
                       summary: "Claude needs you: permission to run xcodebuild.", terminalDerived: true, updatedAt: at(118)),
            ThreadItem(seq: 0, at: at(111.5), kind: .handoff, handoffId: "h-c", task: "Pick a hero layout for the landing page",
                       tabId: "t-web", sessionId: "s-t-web", status: "working", updatedAt: at(117)),
            ThreadItem(seq: 0, at: at(111.6), kind: .handoff, handoffId: "h-d", task: "Tail the server logs",
                       tabId: "t-gone", sessionId: "s-t-gone", status: "failed", updatedAt: at(115)),
            ThreadItem(seq: 0, at: at(118.1), kind: .agent, text: "Fix the iOS build warnings needs you."),
        ]
        for i in items.indices { items[i].seq = i + 1 }
        return items
    }()

    private func screen(_ sid: String) -> MockScreen {
        if let s = screens[sid] { return s }
        let session = tree.tabs.flatMap(\.sessions).first { $0.id == sid }
        let s = MockScreen(session: session)
        screens[sid] = s
        return s
    }

    private func pushFrame(_ sid: String) {
        let s = screen(sid)
        onEvent?(.frame(s.render(sessionId: sid, tick: tick)))
    }

    // MARK: Fixtures

    static let sampleApproval: AgentApproval = {
        let args = #"{"job":"claude","key":"enter","kind":"claude","sessionId":"s-t-ios","tabId":"t-ios","task":"Run the iOS build","text":"yes, run the build"}"#
        let bytes = "pajama-action-v1\nsend_to_terminal\n" + args
        return AgentApproval(approvalId: "ap_mock_1", tool: "send_to_terminal", summary: "Type into “ios app”",
                             action: AgentAction(tool: "send_to_terminal"),
                             actionBytesB64: Data(bytes.utf8).base64EncodedString(),
                             expiresAt: (Date().timeIntervalSince1970 + 60) * 1000, tier: 2, warnings: [],
                             utterance: "tell the ios one to go ahead with the build", influencedByTerminalOutput: false)
    }()

    /// The briefing (ROUND5) over the mock tree: two need you, two working, one finished, one idle.
    static func sampleBrief(tree: Tree, now: Date = Date()) -> Briefing {
        let ms = { (min: Double) in (now.timeIntervalSince1970 - min * 60) * 1000 }
        func item(_ tabId: String, _ status: String, task: String?, from: String = "yaplord", needs: String? = nil,
                  doing: String? = nil, ago: Double) -> BriefItem {
            let tab = tree.tabs.first { $0.id == tabId }
            return BriefItem(tabId: tabId, sessionId: tab?.primary?.id, title: tab?.title,
                             folder: tab?.primary?.cwd.map { $0.replacingOccurrences(of: "/Users/alex", with: "~") },
                             account: tab?.account?.label, status: status,
                             task: task.map { BriefTask(text: $0, from: from, at: ms(ago + 20)) },
                             needs: needs, doing: doing, updatedAt: ms(ago))
        }
        return Briefing(generatedAt: ms(0.2),
                        headline: "2 agents need you: ios app wants to run xcodebuild, web landing asks which hero layout.",
                        items: [
                            item("t-ios", "waiting", task: "Fix the iOS build warnings in the Briefing screen and keep the wire format unchanged. When done, say DONE plus one line.",
                                 needs: "Permission to run `xcodebuild -scheme Pajama build`", ago: 2),
                            item("t-web", "waiting", task: "Pick a hero layout and wire it into the landing page.",
                                 needs: "Asks which hero layout: 1, 2 or 3", ago: 6),
                            item("t-docs", "working", task: "Write the authentication section of the API guide, with one example per endpoint.",
                                 doing: "Writing the auth section", ago: 1),
                            item("t-bridge", "working", task: nil, from: "unknown", doing: "Running npm test, 42 passing", ago: 3),
                            item("t-release", "done", task: "Draft the release notes for 2.4", doing: "3 drafts ready in docs/release-notes.md", ago: 48),
                            item("t-plan", "idle", task: nil, ago: 180),
                        ])
    }

    static let mainAccount = TabAccount(id: "main", label: "Personal", plan: "Max 5x", color: "#eb5963")
    static let workAccount = TabAccount(id: "work", label: "Work", plan: "Pro", color: "#59ebe1")

    /// Two accounts: main mid-window, work with no data yet (empty state).
    static func usage(now: Date = Date()) -> [AccountUsage] {
        let ms = { (d: Date) in d.timeIntervalSince1970 * 1000 }
        return [
            AccountUsage(id: "main", label: "Personal",
                         fiveHour: UsageWindow(pct: 42, resetsAt: ms(now.addingTimeInterval(72 * 60))),
                         sevenDay: UsageWindow(pct: 18, resetsAt: ms(now.addingTimeInterval(3 * 86400))),
                         updatedAt: ms(now.addingTimeInterval(-90))),
            AccountUsage(id: "work", label: "Work"),
        ]
    }

    static let replies: [ClaudeReply] = [
        ClaudeReply(prompt: "what should the release summary say",
                    text: "Let me check what changed since 2.3 first.\n\nPut this into the **Summary** field:\n\n> Faster sync on large projects, a new CSV export and fixes for two crashes on launch.\n\nDo not publish it yet.",
                    final: "Put this into the **Summary** field:\n\n> Faster sync on large projects, a new CSV export and fixes for two crashes on launch.\n\nDo not publish it yet."),
        ClaudeReply(prompt: "compare the plans",
                    text: "## Plans\n\n| Plan | Price | Seats |\n|---|---|---|\n| Free | 0 | 1 |\n| Pro | 20 | 5 |\n\n1. Install it:\n   ```bash\n   npm i -g tool\n   ```\n2. Run `tool init` in the repo.",
                    final: nil),
    ]

    static let ports: [PortInfo] = [
        PortInfo(port: 3000, pid: 48211, process: "node", cwd: "/Users/alex/code/acme/web", title: "next dev"),
        PortInfo(port: 5173, pid: 51870, process: "node", cwd: "/Users/alex/code/acme/docs", title: "vite"),
        PortInfo(port: 8787, pid: 52004, process: "workerd", cwd: "/Users/alex/code/acme/api", title: "wrangler dev"),
    ]

    private static func tab(_ id: String, _ title: String, _ group: String?, _ index: Int, cwd: String, job: String,
                            _ status: ClaudeStatus?, _ detail: String? = nil, panes: Int = 1) -> TermTab {
        let sessions = (0..<panes).map { p in
            TermSession(id: "s-\(id)\(p == 0 ? "" : "-\(p)")", title: p == 0 ? title : "\(title) (\(p + 1))",
                        cwd: "/Users/alex/" + cwd, job: p == 0 ? job : "zsh",
                        claude: p == 0 ? status.map { ClaudeInfo(status: $0, detail: detail) } : nil,
                        kind: kind(p == 0 ? job : "zsh"),
                        account: p == 0 && kind(job) == "claude" ? (id.utf8.reduce(0) { $0 + Int($1) } % 3 == 0 ? workAccount : mainAccount) : nil)
        }
        var tab = TermTab(id: id, title: title, groupId: group, windowId: "w1", index: index, sessions: sessions)
        // ROUND8 B: the bridge reports provider and model for every verified agent pane.
        if let p = ["codex", "agy"].first(where: { job == $0 }) {
            tab.sessions[0].kind = "other"
            tab.sessions[0].provider = p
            tab.sessions[0].model = p == "codex" ? "gpt-6.2-sol" : "gemini-3.8-flash-medium"
            if p == "codex" { tab.sessions[0].account = codexWork }
        } else if tab.sessions[0].kind == "claude" {
            tab.sessions[0].provider = "claude"
            tab.sessions[0].model = id.utf8.count.isMultiple(of: 2) ? "claude-opus-5-5" : "claude-sonnet-5-5"
        }
        return tab
    }

    /// The bridge auto-trusts only folders strictly inside ~/code.
    private static func trusted(_ cwd: String) -> Bool {
        cwd.hasPrefix("/Users/alex/code/") && cwd.count > "/Users/alex/code/".count
    }

    /// The bridge's verified `kind` for a fake job.
    private static func kind(_ job: String) -> String {
        if job.hasPrefix("claude") { return "claude" }
        return ["zsh", "bash", "fish", "sh"].contains(job) ? "shell" : "other"
    }

    static let initialTree: Tree = {
        let tabs: [TermTab] = [
            tab("t-docs", "api guide", "g-docs", 0, cwd: "code/acme/docs", job: "claude", .working, "Writing the auth section"),
            tab("t-release", "release notes", "g-docs", 1, cwd: "code/acme/release-notes", job: "claude", .done, "3 drafts ready"),
            tab("t-plan", "plan the week", "g-personal", 2, cwd: "notes/planning", job: "claude", .idle),
            tab("t-notes", "notes", "g-personal", 3, cwd: "notes", job: "nvim", nil),
            tab("t-bridge", "api tests", "g-server", 4, cwd: "code/acme/api", job: "claude", .working, "Running npm test, 42 passing", panes: 2),
            tab("t-logs", "server logs", "g-server", 5, cwd: "code/acme/infra", job: "ssh", nil),
            tab("t-ios", "ios app", "g-product", 6, cwd: "code/acme/ios", job: "claude", .waiting, "Allow Bash: xcodebuild -scheme App build?"),
            tab("t-web", "web landing", "g-product", 7, cwd: "code/acme/web", job: "claude", .waiting, "Pick a hero layout: 1, 2 or 3"),
            tab("t-dev", "next dev", "g-product", 8, cwd: "code/acme/web", job: "npm run dev", nil),
            tab("t-codex", "api refactor", "g-product", 9, cwd: "code/acme/api", job: "codex", nil),
            tab("t-agy", "landing copy", "g-docs", 10, cwd: "code/acme/site", job: "agy", nil),
            tab("t-home", "~", nil, 11, cwd: "", job: "zsh", nil),
            tab("t-billing", "billing", "g-billing", 12, cwd: "code/acme/billing", job: "zsh", nil),
        ]
        func ids(_ g: String) -> [String] { tabs.filter { $0.groupId == g }.map(\.id) }
        return Tree(groups: [
            TabGroup(id: "g-docs", name: "DOCS", color: "#FF375F", collapsed: false, tabIds: ids("g-docs")),
            TabGroup(id: "g-personal", name: "PERSONAL", color: "#0A84FF", collapsed: false, tabIds: ids("g-personal")),
            TabGroup(id: "g-server", name: "SERVER", color: "#32D74B", collapsed: false, tabIds: ids("g-server")),
            TabGroup(id: "g-billing", name: "Billing", color: "#0A84FF", collapsed: false, tabIds: ids("g-billing"), parentId: "g-server"),
            TabGroup(id: "g-product", name: "PRODUCT", color: "#FF9F0A", collapsed: false, tabIds: ids("g-product")),
        ], tabs: tabs)
    }()

    /// The devbox in `-machines 2`: only the SERVER group and a home shell.
    static let serverTree: Tree = {
        let t = initialTree
        let tabs = t.tabs.filter { $0.groupId == "g-server" || $0.groupId == nil }
        return Tree(groups: t.groups.filter { $0.id == "g-server" }, tabs: tabs)
    }()

    /// `-tree mixed`: the iTerm2 groups of `initialTree` plus agents that PTY holders run in other terminals
    /// (Ghostty, Terminal, VS Code): a PTY group and an ungrouped PTY tab the bridge can't raise (canFocus false).
    static let mixedTree: Tree = {
        var t = initialTree
        for i in t.tabs.indices { t.tabs[i].source = TerminalSource.iterm2 }
        for i in t.groups.indices {
            t.groups[i].source = TerminalSource.iterm2
            t.groups[i].windowId = "w1"
            t.groups[i].canNest = true
        }
        var pty = [
            tab("t-pty-blog", "blog post", "g-side", 13, cwd: "code/side/blog", job: "claude", .working, "Drafting the intro"),
            tab("t-pty-dots", "dotfiles", "g-side", 14, cwd: "code/side/dotfiles", job: "zsh", nil),
            tab("t-pty-notebook", "notebook", nil, 15, cwd: "code/side/notebook", job: "codex", nil),
        ]
        for i in pty.indices {
            pty[i].source = TerminalSource.pty
            pty[i].terminal = "Ghostty"
            pty[i].windowId = "pty"
        }
        pty[2].canFocus = false
        t.tabs += pty
        t.groups.append(TabGroup(id: "g-side", name: "SIDE PROJECTS", color: "#BF5AF2", collapsed: false,
                                 tabIds: ["t-pty-blog", "t-pty-dots"], windowId: "pty", source: TerminalSource.pty, canNest: true))
        // PTY groups can be empty (iTerm2 ones can't).
        t.groups.append(TabGroup(id: "g-scratch", name: "SCRATCH", color: "#64D2FF", collapsed: false,
                                 tabIds: [], windowId: "pty", source: TerminalSource.pty, canNest: true))
        return t
    }()

    static func previewHTML(port: Int) -> String {
        """
        <!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>body{margin:0;font:16px -apple-system,system-ui;background:#0b0c10;color:#e8e9ee;display:flex;min-height:100vh;align-items:center;justify-content:center}
        .c{padding:32px;max-width:420px}h1{font-size:34px;margin:0 0 12px}p{color:#8f96ad;line-height:1.5}code{color:#8dc3fa;font:14px ui-monospace,monospace}
        .b{display:inline-block;margin-top:18px;padding:12px 20px;border-radius:999px;background:#8dc3fa;color:#111;font-weight:600}</style></head>
        <body><div class="c"><code>localhost:\(port)</code><h1>Acme preview</h1>
        <p>This page is served by a dev server on your computer and proxied over your private network by the Clusty bridge.</p>
        <span class="b">Get started</span></div></body></html>
        """
    }
}

/// One fake terminal. Renders a Claude Code style screen as a full ANSI repaint.
final class MockScreen {
    let cols = 64
    let rows = 34
    private var history: [String] = []
    private var input = ""
    private let title: String
    private let cwd: String
    private let status: ClaudeStatus?
    private let detail: String?
    private let job: String

    // SGR helpers
    private let reset = "\u{1B}[0m"
    private func fg(_ n: Int) -> String { "\u{1B}[38;5;\(n)m" }
    private let bold = "\u{1B}[1m"
    private let dim = "\u{1B}[2m"

    init(session: TermSession?) {
        title = session?.title ?? "zsh"
        cwd = (session?.cwd ?? "/Users/alex").abbreviatedPath
        status = session?.claude?.status
        detail = session?.claude?.detail
        job = session?.job ?? "zsh"
        history = job.hasPrefix("claude") ? claudeIntro() : shellIntro()
    }

    func type(_ text: String) { input += text }

    func press(_ key: TermKey) {
        switch key {
        case .enter:
            let line = input
            input = ""
            guard !line.isEmpty else { return }
            if job.hasPrefix("claude") {
                history += ["", "\(fg(245))>\(reset) \(line)", "", "\(fg(255))⏺\(reset) On it. Reading the files I need first."]
            } else {
                history += ["\(fg(114))alex@mac\(reset) \(fg(75))\(cwd)\(reset) % \(line)", "zsh: command queued from Clusty"]
            }
        case .backspace: if !input.isEmpty { input.removeLast() }
        case .ctrlC:
            input = ""
            history += ["\(fg(203))^C\(reset)"]
        default: break
        }
    }

    func scrollback() -> [String] {
        (1...40).map { "\(fg(240))\(String(format: "%4d", $0))\(reset)  \(fg(250))npm test: suite \($0 % 7 + 1) \(fg(114))✓ passed\(reset)" } + history
    }

    private func box(_ lines: [String], color: Int) -> [String] {
        let w = cols - 2
        let top = "\(fg(color))╭" + String(repeating: "─", count: w) + "╮\(reset)"
        let bot = "\(fg(color))╰" + String(repeating: "─", count: w) + "╯\(reset)"
        let mid = lines.map { l -> String in
            let visible = Self.visibleLength(l)
            return "\(fg(color))│\(reset) " + l + String(repeating: " ", count: max(0, w - 1 - visible)) + "\(fg(color))│\(reset)"
        }
        return [top] + mid + [bot]
    }

    static func visibleLength(_ s: String) -> Int {
        var n = 0
        var inEsc = false
        for ch in s.unicodeScalars {
            if inEsc { if (0x40...0x7E).contains(ch.value) && ch != "[" { inEsc = false }; continue }
            if ch == "\u{1B}" { inEsc = true; continue }
            n += 1
        }
        return n
    }

    private func claudeIntro() -> [String] {
        var l = box(["\(fg(216))✻\(reset) \(bold)Welcome to Claude Code\(reset)", "", "\(dim)  cwd: \(cwd)\(reset)"], color: 216)
        l += ["", "\(fg(245))>\(reset) add a settings screen with a dark mode toggle", ""]
        l += ["\(fg(255))⏺\(reset) I'll add a SettingsView with the toggle and keep",
              "  the choice in the app's preferences.", ""]
        l += ["\(fg(114))⏺\(reset) \(bold)Update\(reset)(App/Settings/SettingsView.swift)",
              "  \(dim)⎿\(reset)  Updated with \(fg(114))142 additions\(reset) and \(fg(203))3 removals\(reset)", ""]
        l += ["\(fg(114))⏺\(reset) \(bold)Read\(reset)(App/Core/Preferences.swift)",
              "  \(dim)⎿\(reset)  Read 312 lines", ""]
        return l
    }

    private func shellIntro() -> [String] {
        [
            "\(dim)Last login: Wed Nov 19 23:41:07 on ttys004\(reset)",
            "\(fg(114))alex@mac\(reset) \(fg(75))\(cwd)\(reset) % \(job)",
            job.contains("dev") ? "\(fg(81))  ▲ Next.js 16.0\(reset)" : "",
            job.contains("dev") ? "  - Local:   http://localhost:3000" : "",
            job.contains("dev") ? "\(fg(114)) ✓ Ready in 812ms\(reset)" : "",
        ].filter { !$0.isEmpty }
    }

    func render(sessionId: String, tick: Int) -> ScreenFrame {
        var lines = history
        var cursorLine = 0
        var cursorX = 0
        if job.hasPrefix("claude") {
            switch status {
            case .working:
                let spin = ["✻", "✶", "✳", "✢", "·", "✢", "✳", "✶"][tick % 8]
                lines += ["\(fg(216))\(spin)\(reset) \(fg(216))\(detail ?? "Thinking")…\(reset) \(dim)(\(12 + tick / 4)s · esc to interrupt)\(reset)", ""]
            case .waiting:
                let ask = detail ?? "Do you want to proceed?"
                let short = ask.count > cols - 6 ? String(ask.prefix(cols - 7)) + "…" : ask
                lines += box(["\(bold)\(short)\(reset)", "",
                              "\(fg(75))❯ 1. Yes\(reset)", "  2. Yes, and don't ask again this session",
                              "  3. No, and tell Claude what to do \(dim)(esc)\(reset)"], color: 75)
            case .done:
                lines += ["\(fg(114))⏺\(reset) Done. All checks pass.", ""]
            default: break
            }
            lines += box(["\(fg(245))>\(reset) \(input)"], color: 240)
            lines += ["\(dim)  ? for shortcuts\(reset)"]
            cursorLine = lines.count - 3
            cursorX = 4 + input.count
        } else {
            lines += ["\(fg(114))alex@mac\(reset) \(fg(75))\(cwd)\(reset) % \(input)"]
            cursorLine = lines.count - 1
            cursorX = Self.visibleLength(lines[cursorLine])
        }
        let drop = max(0, lines.count - rows)
        lines = Array(lines.suffix(rows))
        return ScreenFrame(sessionId: sessionId, cols: cols, rows: rows,
                           cursor: CursorPos(x: cursorX, y: max(0, cursorLine - drop)),
                           ansi: "\u{1B}[H\u{1B}[2J" + lines.joined(separator: "\r\n"))
    }
}


extension MockBridge {
    /// Server tab sample: the devbox with one failing worker job.
    nonisolated static let health: HealthReport = {
        func c(_ s: String, _ k: String, _ ok: Bool, _ d: String) -> HealthCheck { HealthCheck(service: s, check: k, ok: ok, detail: d) }
        let now = ISO8601DateFormatter().string(from: .now)
        func t(_ offset: TimeInterval) -> String { ISO8601DateFormatter().string(from: .now.addingTimeInterval(offset)) }
        return HealthReport(time: now, ok: false, checks: [
            c("files", "storage", true, "ok"), c("files", "public_gate", true, "login in front"), c("files", "backup", true, "last backup 14 h ago"),
            c("worker", "server", true, "running"), c("worker", "public", true, "HTTP 200"), c("worker", "nightly_job", false, "last run failed (exit-code)"),
            c("web", "containers", true, "2 running"), c("web", "public", true, "HTTP 200"),
            c("api", "containers", true, "5 running"), c("api", "public", true, "HTTP 200"),
            c("devbox", "disk", true, "49 GB free"), c("devbox", "memory", true, "11.7 GB available"),
        ], events: [
            HealthEvent(time: t(-26 * 3600), service: "web", check: "public", level: "problem", text: "no answer", kind: "down"),
            HealthEvent(time: t(-26 * 3600 + 240), service: "web", check: "public", level: "ok", text: "HTTP 200", kind: "up"),
            HealthEvent(time: t(-5 * 3600), service: "files", check: "signin", level: "info", text: "sam signed in (2026-12-03 18:02 UTC)", kind: "signin"),
            HealthEvent(time: t(-3 * 3600), service: "worker", check: "nightly_job", level: "problem", text: "last run failed (exit-code)", kind: "down"),
            HealthEvent(time: t(-2 * 3600), service: "files", check: "signin_new", level: "info", text: "sam signed in from a new device: Safari on iPhone", kind: "signin_new"),
            HealthEvent(time: t(-1800), service: "files", check: "signin", level: "info", text: "sam signed in (2026-12-04 08:41 UTC)", kind: "signin"),
        ], machine: nil)
    }()
}
