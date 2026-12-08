import Foundation

// Protocol v1, see PLAN.md. JSON frames `{ "t": "<type>", "id"?: "<req id>", ...payload }`.

// MARK: - Tree

nonisolated struct TabGroup: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var name: String
    /// sRGB `#rrggbb`. Never empty: see `init(from:)`.
    var color: String
    var collapsed: Bool?
    var tabIds: [String]
    var windowId: String?
    /// The group this one is nested in (one level deep, iTerm2 3.7.9+). nil = top-level.
    var parentId: String? = nil
    /// The terminal source that holds the group: "iterm2", "tmux" or "pty". Nil from older bridges.
    var source: String? = nil
    /// This group's source nests one level. Nil from older bridges: the machine's `groups.nest` decides.
    var canNest: Bool? = nil

    /// The bridge's DEFAULT_GROUP_COLOR (bridge/src/server/kinds.ts), the palette's Gray.
    static let defaultColor = "#8e8e93"
}

nonisolated extension TabGroup {
    /// A null, missing or malformed color reads as `defaultColor`. A tmux session without
    /// @pajama_color once sent null, which failed the whole tree and the socket with it.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        let raw = (try? c.decodeIfPresent(String.self, forKey: .color)) ?? nil
        color = raw.flatMap { $0.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil ? $0 : nil } ?? Self.defaultColor
        collapsed = (try? c.decodeIfPresent(Bool.self, forKey: .collapsed)) ?? nil
        tabIds = try c.decode([String].self, forKey: .tabIds)
        windowId = (try? c.decodeIfPresent(String.self, forKey: .windowId)) ?? nil
        parentId = (try? c.decodeIfPresent(String.self, forKey: .parentId)) ?? nil
        source = TerminalSource.clean((try? c.decodeIfPresent(String.self, forKey: .source)) ?? nil)
        canNest = (try? c.decodeIfPresent(Bool.self, forKey: .canNest)) ?? nil
    }
}

/// `source` on tabs and groups: which terminal holds them. Tabs move only between groups of one source.
nonisolated enum TerminalSource {
    static let iterm2 = "iterm2", tmux = "tmux", pty = "pty"

    /// A short printable id, else nil. An unknown newer source is kept: comparing two of them still works.
    static func clean(_ raw: String?) -> String? {
        guard let s = raw, !s.isEmpty, s.count <= 32,
              s.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f }) else { return nil }
        return s
    }

    /// A terminal's display name: printable, at most 40 characters, else nil.
    static func cleanName(_ raw: String?) -> String? {
        guard let s = raw?.trimmingCharacters(in: .whitespaces), !s.isEmpty, s.count <= 40,
              s.unicodeScalars.allSatisfy({ $0.value >= 0x20 && $0.value != 0x7f && !CharacterSet.controlCharacters.contains($0) }) else { return nil }
        return s
    }

    /// Missing on either side reads as a match: an older bridge decides, and refuses with a sentence.
    static func same(_ a: String?, _ b: String?) -> Bool { a == nil || b == nil || a == b }

    /// A quiet label for a tab's terminal, only when the machine has tabs from more than one source.
    /// Then a user sees why a move into another terminal's group is refused. Nil on a one-source machine.
    static func label(for tab: TermTab, in tabs: [TermTab]) -> String? {
        guard let s = clean(tab.source), Set(tabs.compactMap { clean($0.source) }).count > 1 else { return nil }
        if let name = tab.terminal { return name }
        switch s {
        case iterm2: return "iTerm2"
        case tmux: return "tmux"
        case pty: return "Other terminal"
        default: return nil
        }
    }
}

/// What the group pickers offer, kept pure so ios/Tests/Protocol checks it.
nonisolated enum GroupRules {
    /// The groups a tab can move into: only those of its own terminal source.
    static func moveTargets(for tab: TermTab, in groups: [TabGroup]) -> [TabGroup] {
        groups.filter { TerminalSource.same(tab.source, $0.source) }
    }

    /// The group's source nests one level: its own `canNest`, else the machine's `groups.nest` (older bridges).
    static func canNest(_ group: TabGroup, features: Set<String>) -> Bool {
        group.canNest ?? features.contains(BridgeFeature.groupsNest)
    }

    /// Where a group can be nested: top-level groups of its window and source, never itself, and only
    /// when it has no sub-groups of its own (one level deep). Empty when its source cannot nest.
    static func nestTargets(for g: TabGroup, in groups: [TabGroup], features: Set<String>) -> [TabGroup] {
        guard canNest(g, features: features), !groups.contains(where: { $0.parentId == g.id }) else { return [] }
        return groups.filter {
            $0.id != g.id && $0.id != g.parentId && $0.parentId == nil && $0.windowId == g.windowId
                && TerminalSource.same(g.source, $0.source) && canNest($0, features: features)
        }
    }
}

nonisolated enum ClaudeStatus: String, Codable, Hashable, Sendable, CaseIterable {
    case working, idle, done, waiting
    /// Passed through from iTerm2, not in the original protocol list.
    case error

    /// Higher wins when a tab has several sessions (splits).
    var priority: Int {
        switch self {
        case .waiting: 5
        case .error: 4
        case .working: 3
        case .done: 2
        case .idle: 1
        }
    }
}

nonisolated struct ClaudeInfo: Codable, Hashable, Sendable {
    var status: ClaudeStatus?
    var detail: String?

    init(status: ClaudeStatus?, detail: String? = nil) {
        self.status = status
        self.detail = detail
    }

    /// Unknown status strings decode as nil instead of failing the whole tree.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        status = (try? c.decodeIfPresent(String.self, forKey: .status)).flatMap { $0.flatMap(ClaudeStatus.init(rawValue:)) }
        detail = try? c.decodeIfPresent(String.self, forKey: .detail)
    }
}

nonisolated struct TermSession: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var cwd: String?
    var job: String?
    var claude: ClaudeInfo?
    /// Verified by the bridge: "claude" | "shell" | "other". `claude` is null for non-Claude panes.
    var kind: String?
    var cols: Int?
    var rows: Int?
    /// Mac only: the foreground job is ssh to a machine the bridge knows (e.g. "Devbox"). A label
    /// from the bridge's own config, never text from the remote side.
    var remoteMachine: String?
    /// The Claude account of a verified Claude session (ROUND3), detected by the bridge. Nil from
    /// bridges before that and for non-Claude panes.
    var account: TabAccount?
    /// ROUND8 B: the agent CLI the bridge verified in this pane ("claude", "codex", "agy", "gemini") and
    /// its model (nil when the bridge could not tell). Nil from bridges before that and for plain panes.
    var provider: String? = nil
    var model: String? = nil
    /// The name the user gave this pane on the phone (session.rename). Nil when unnamed or from older bridges.
    var name: String? = nil

    /// What the pane is called: his name, else its own title, else the folder or the job.
    var displayName: String {
        if let name, !name.isEmpty { return name }
        let t = title.trimmingCharacters(in: .whitespaces)
        if !t.isEmpty { return t }
        if let cwd, !cwd.isEmpty { return (cwd as NSString).lastPathComponent }
        return job ?? "Pane"
    }

    /// Verified Claude Code in the foreground. Claude UI keys on this, never on the job title.
    var isClaude: Bool { kind == "claude" }

    /// The verified agent CLI here: the bridge's `provider`, or "claude" for a verified Claude pane of a
    /// bridge without providers. Nil for shells and other programs.
    var agentProvider: String? {
        if let p = provider.flatMap(AgentProvider.clean) { return p }
        return isClaude ? AgentProvider.claude : nil
    }
}

nonisolated extension TermSession {
    /// The fields that existed before ROUND8 decode exactly as before. `provider` and `model` are
    /// tolerant: a wrong type reads as absent and never fails the tree.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
        job = try c.decodeIfPresent(String.self, forKey: .job)
        claude = try c.decodeIfPresent(ClaudeInfo.self, forKey: .claude)
        kind = try c.decodeIfPresent(String.self, forKey: .kind)
        cols = try c.decodeIfPresent(Int.self, forKey: .cols)
        rows = try c.decodeIfPresent(Int.self, forKey: .rows)
        remoteMachine = try c.decodeIfPresent(String.self, forKey: .remoteMachine)
        account = try c.decodeIfPresent(TabAccount.self, forKey: .account)
        provider = ((try? c.decodeIfPresent(String.self, forKey: .provider)) ?? nil).flatMap(AgentProvider.clean)
        model = ((try? c.decodeIfPresent(String.self, forKey: .model)) ?? nil).flatMap(AgentProvider.cleanModel)
        name = ((try? c.decodeIfPresent(String.self, forKey: .name)) ?? nil).flatMap { $0.isEmpty ? nil : String($0.prefix(60)) }
    }
}

nonisolated struct TermTab: Codable, Identifiable, Hashable, Sendable {
    var id: String
    var title: String
    var groupId: String?
    var windowId: String?
    var index: Int
    var sessions: [TermSession]
    /// The terminal source that holds the tab: "iterm2", "tmux" or "pty". Nil from older bridges.
    var source: String? = nil
    /// False: the bridge cannot raise this tab on the computer, so "Show on" is hidden. Nil (older bridges) = true.
    var canFocus: Bool? = nil
    /// The terminal app the tab is shown in ("Ghostty", "Windows Terminal"), from newer bridges.
    var terminal: String? = nil

    var primary: TermSession? { sessions.first }

    /// The Claude account of the tab (its first session that has one).
    var account: TabAccount? { sessions.compactMap(\.account).first { !$0.label.isEmpty } }

    /// The first pane that runs a verified agent CLI (ROUND8 B), for the tab's provider badge.
    var agentSession: TermSession? { sessions.first { $0.agentProvider != nil } }

    /// The most urgent Claude status across this tab's sessions.
    var claude: ClaudeInfo? {
        sessions.compactMap(\.claude).filter { $0.status != nil }
            .max { ($0.status?.priority ?? 0) < ($1.status?.priority ?? 0) }
    }
}

nonisolated extension TermTab {
    /// The fields before `source` and `canFocus` decode exactly as before. The new ones are tolerant:
    /// a wrong type reads as absent and never fails the tree.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        groupId = try c.decodeIfPresent(String.self, forKey: .groupId)
        windowId = try c.decodeIfPresent(String.self, forKey: .windowId)
        index = try c.decode(Int.self, forKey: .index)
        sessions = try c.decode([TermSession].self, forKey: .sessions)
        source = TerminalSource.clean((try? c.decodeIfPresent(String.self, forKey: .source)) ?? nil)
        canFocus = (try? c.decodeIfPresent(Bool.self, forKey: .canFocus)) ?? nil
        terminal = TerminalSource.cleanName((try? c.decodeIfPresent(String.self, forKey: .terminal)) ?? nil)
    }

    /// The bridge can raise this tab on the computer ("Show on <machine>").
    var focusable: Bool { canFocus ?? true }
}

nonisolated struct Tree: Codable, Hashable, Sendable {
    var groups: [TabGroup]
    var tabs: [TermTab]
    /// The bridge this tree belongs to (ROUND2 item 7). Nil from bridges before that.
    var machine: MachineRef?

    static let empty = Tree(groups: [], tabs: [])
}

/// `{id, name}`: id = first 16 hex of the bridge's cert fingerprint, name from the bridge's config.
nonisolated struct MachineRef: Codable, Hashable, Sendable {
    var id: String
    var name: String
}

/// The `pajama` object of a bridge push: which machine and tab an alert is about (ROUND2 item 7).
/// Ids only, validated like the bridge's isSafeId. Titles never travel in pushes.
nonisolated struct PushRef: Equatable, Sendable {
    var machineId: String?
    var tabId: String?
    var sessionId: String?
    /// A takeover offer alert (ROUND7 Part B): opening it shows the offer sheet on that machine.
    var takeover = false
    /// The offer's id when the bridge names it (`pajama.takeoverId`). Without it the machine's newest offer opens.
    var takeoverId: String? = nil
    /// A server health alert (`pajama.open == "server"`): opening it shows the Server tab.
    var server = false
    /// A prompt alert's read-only tool and the hash of the prompt it was sent for. The Notification
    /// Service Extension writes both from the sealed push only when Yes may be offered (PromptPush).
    var tool: String? = nil
    var promptHash: String? = nil

    /// The offer alert's fixed title on the bridge (takeover/manager.ts). Used only while the bridge's
    /// payload carries no `pajama.kind`/`takeoverId`, and only together with a valid machineId.
    static let takeoverAlertTitle = "Claude needs you"

    static func from(userInfo: [AnyHashable: Any]) -> PushRef? {
        guard let p = userInfo["pajama"] as? [String: Any] else { return nil }
        func safe(_ k: String, _ re: String) -> String? {
            guard let v = p[k] as? String, v.range(of: re, options: .regularExpression) != nil else { return nil }
            return v
        }
        var r = PushRef(machineId: safe("machineId", "^[0-9a-f]{16}$"),
                        tabId: safe("tabId", "^[A-Za-z0-9_.:-]{1,128}$"),
                        sessionId: safe("sessionId", "^[A-Za-z0-9_.:-]{1,128}$"))
        r.takeoverId = (p["takeoverId"] as? String).flatMap { TakeoverWire.isId($0) ? $0 : nil }
        let title = ((userInfo["aps"] as? [String: Any])?["alert"] as? [String: Any])?["title"] as? String
        r.takeover = r.takeoverId != nil || p["kind"] as? String == "takeover"
            || (r.machineId != nil && r.tabId == nil && title == takeoverAlertTitle)
        r.server = p["open"] as? String == "server"
        r.tool = PromptPush.cleanTool(p["tool"] as? String)
        r.promptHash = (p["promptHash"] as? String).flatMap { PromptPush.isHash($0) ? $0 : nil }
        return r.machineId == nil && r.tabId == nil && r.sessionId == nil && r.takeoverId == nil && !r.server ? nil : r
    }
}

/// `hello.machine`.
nonisolated struct MachineInfo: Codable, Hashable, Sendable {
    var id: String?
    var name: String?
    var os: String?
    var backend: String?
    var features: [String]?
    /// The tailnet host for full-desktop takeover (`screens://`, `vnc://`), only with `takeover.desktop`.
    /// Optional on the wire: nil means the phone uses the host it paired with.
    var desktopHost: String? = nil
    /// ROUND8 B: the agent CLIs installed on this machine. Nil from a bridge without "providers".
    var providers: [ProviderInfo]? = nil

    /// The bridge types `claude --continue` for `resume: true` (ROUND4). An older bridge ignores the
    /// field and would start a fresh Claude, so the phone offers Resume only when this is set.
    var supportsResume: Bool { features?.contains(BridgeFeature.resume) ?? false }
}

/// Names in `hello.machine.features`.
nonisolated enum BridgeFeature {
    static let resume = "resume"
    /// `agent.brief.get` and `agent.brief` pushes (ROUND5).
    static let brief = "brief"
    /// Taking over one Chrome tab (ROUND7 Part B): `takeover.*` messages and binary frames.
    static let takeover = "takeover"
    /// The Mac allows Screen Sharing over the tailnet: the phone may open screens:// or vnc://.
    static let takeoverDesktop = "takeover.desktop"
    /// Yap Lord's OpenAI voice (ROUND8 D): `voice.subscribe`, `voice.stop` and binary tts frames.
    static let voice = "voice"
    /// ROUND8 B: `hello.machine.providers`, `provider` on `tab.create`, `agent.start`, provider and model in the tree.
    static let providers = "providers"
    /// Server health from the machine's checker (the Server tab): `health.get` and `health` pushes.
    static let health = "health"
    /// `group.parent` and `parentId` on groups: one level of nested tab groups (iTerm2 3.7.9+).
    static let groupsNest = "groups.nest"
    /// `stt`: the Mac transcribes a clip with OpenAI (it has the key).
    static let stt = "stt"
    /// `prompts.list`: saved prompts from the machine's prompts folder, for the composer.
    static let prompts = "prompts"
    /// `replies`: Claude's answers in a tab as source text, for the copy view.
    static let replies = "replies"
    /// Every connected terminal source has tab groups, the PTY holders included (Ghostty, Terminal …).
    static let groupsAny = "groups.any"
    /// Prompt alerts carry the tool, the command preview and the prompt hash, and a notification Yes is
    /// bound to that hash (`via: "push"`). Security audit finding 2.
    static let pushPrompt = "push.prompt"
    /// `watch.policy.set`: the bridge enforces the watch's quick replies and recent folders (finding 1).
    static let watchPolicy = "watch.policy"
}

nonisolated extension MachineInfo {
    /// Tolerant: a field of the wrong type reads as absent and never fails `hello` (and with it the socket).
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func s(_ k: CodingKeys) -> String? { (try? c.decodeIfPresent(String.self, forKey: k)) ?? nil }
        self.init(id: s(.id), name: s(.name), os: s(.os), backend: s(.backend),
                  features: (try? c.decodeIfPresent([String].self, forKey: .features)) ?? nil)
        desktopHost = TakeoverWire.hostName(s(.desktopHost))
        // One malformed entry is skipped, not the list. Unknown provider ids are dropped.
        providers = ((try? c.decodeIfPresent([Lossy<ProviderInfo>].self, forKey: .providers)) ?? nil)?.compactMap(\.value)
    }
}

/// Decodes one element of a list, nil when it is malformed (the list survives).
nonisolated struct Lossy<T: Decodable>: Decodable {
    var value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

// MARK: - Agent providers (ROUND8 B)

/// One entry of `hello.machine.providers`: `{id, label, accounts, defaultModel}`.
nonisolated struct ProviderInfo: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var label: String
    /// The CLI has accounts (Claude, Codex): the picker may offer one.
    var accounts: Bool
    var defaultModel: String?

    init(id: String, label: String, accounts: Bool = false, defaultModel: String? = nil) {
        self.id = id; self.label = label; self.accounts = accounts; self.defaultModel = defaultModel
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let id = AgentProvider.clean(try c.decode(String.self, forKey: .id)) else {
            throw DecodingError.dataCorruptedError(forKey: .id, in: c, debugDescription: "unknown provider")
        }
        let raw = ((try? c.decodeIfPresent(String.self, forKey: .label)) ?? nil).map { String($0.prefix(24)) }
        self.init(id: id, label: raw.flatMap { $0.isEmpty ? nil : $0 } ?? AgentProvider.label(id),
                  accounts: ((try? c.decodeIfPresent(Bool.self, forKey: .accounts)) ?? nil) ?? false,
                  defaultModel: ((try? c.decodeIfPresent(String.self, forKey: .defaultModel)) ?? nil).flatMap(AgentProvider.cleanModel))
    }
}

/// Provider ids, labels, colors and the badge text. Pure, so the protocol checks run it.
nonisolated enum AgentProvider {
    static let claude = "claude", codex = "codex", agy = "agy", gemini = "gemini"
    static let all = [claude, codex, agy, gemini]

    /// A known provider id, else nil (a newer bridge's provider is not shown as something it is not).
    static func clean(_ raw: String?) -> String? { raw.flatMap { all.contains($0) ? $0 : nil } }

    /// A model id the badge can show: printable ASCII without spaces, at most 80 characters.
    static func cleanModel(_ raw: String?) -> String? {
        guard let m = raw?.trimmingCharacters(in: .whitespaces), !m.isEmpty, m.count <= 80,
              m.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f }) else { return nil }
        return m
    }

    /// What the badge and the menus call it. agy is the Antigravity CLI, sold as Gemini.
    static func label(_ id: String) -> String {
        switch id {
        case claude: "Claude"
        case codex: "Codex"
        case agy: "Gemini"
        case gemini: "Gemini CLI"
        default: id
        }
    }

    /// sRGB `#rrggbb`, one distinct color per provider (Claude clay, Codex green, Gemini blue, Gemini CLI violet).
    static func colorHex(_ id: String) -> String {
        switch id {
        case claude: "#e0875f"
        case codex: "#3fcf9a"
        case agy: "#5b9cf5"
        case gemini: "#b08cf2"
        default: "#8e8e93"
        }
    }

    /// The short model on a tab badge: "opus" for claude-opus-5-5, "3.8 flash" for gemini-3.8-flash-medium,
    /// a Codex model as it is ("gpt-6.2-sol"). Nil when there is none.
    static func shortModel(_ id: String, _ model: String?) -> String? {
        guard var m = cleanModel(model) else { return nil }
        if let i = m.firstIndex(of: "[") { m = String(m[..<i]) }
        switch id {
        case claude:
            let parts = m.lowercased().split(separator: "-").map(String.init)
            let words = (parts.first == "claude" ? Array(parts.dropFirst()) : parts).filter { !$0.allSatisfy(\.isNumber) }
            return words.first ?? m
        case agy, gemini:
            var parts = m.lowercased().split(separator: "-").map(String.init)
            if parts.first == "gemini" { parts.removeFirst() }
            if parts.count > 2, ["low", "medium", "high", "minimal"].contains(parts.last!) { parts.removeLast() }
            return parts.isEmpty ? m : parts.joined(separator: " ")
        default:
            return m
        }
    }

    /// "Codex · gpt-6.2-sol", "Claude · opus", "Gemini · 3.8 flash", or the label alone.
    static func badgeText(_ id: String, model: String?) -> String {
        shortModel(id, model).map { "\(label(id)) · \($0)" } ?? label(id)
    }

    /// What the terminal says when the bridge refuses a start.
    static func startError(code: String?, provider: String) -> String? {
        let name = label(provider)
        return switch code {
        case "E_ALREADY_CLAUDE": "Claude is already running in this tab."
        case "E_ALREADY_AGENT": "An agent is already running in this tab."
        case "E_NOT_SHELL": "Close the running program first."
        case "E_TARGET_CHANGED": "The tab changed. Try again."
        case "E_UNKNOWN_PROVIDER": "This computer's Clusty bridge does not know \(name). Update the bridge."
        case "E_PROVIDER_MISSING": "\(name) is not installed on this machine."
        case "E_UNKNOWN_ACCOUNT": "That \(name) account is gone. Pick another."
        default: nil
        }
    }
}

// MARK: - Yap Lord brain (ROUND8 C)

/// `{provider, model}`: the brain Yap Lord thinks with. In `hello.brain`, `agent.status.brain` and `agent.brain.*`.
nonisolated struct BrainChoice: Codable, Hashable, Sendable {
    var provider: String
    var model: String

    init(provider: String, model: String) { self.provider = provider; self.model = model }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let p = try c.decode(String.self, forKey: .provider)
        guard BrainName.providers.contains(p), let m = AgentProvider.cleanModel(try c.decode(String.self, forKey: .model)) else {
            throw DecodingError.dataCorruptedError(forKey: .provider, in: c, debugDescription: "unknown brain")
        }
        self.init(provider: p, model: m)
    }

    /// "Claude Haiku 5.5".
    var displayName: String { BrainName.pretty(provider: provider, model: model) }
}

/// One entry of `agent.brain.get` `available`. A brain with `needsKey` cannot be picked.
nonisolated struct BrainOption: Codable, Hashable, Sendable, Identifiable {
    var provider: String
    var model: String
    var needsKey: Bool
    /// Home-relative path where the user puts the key ("~/.pajama/keys/openai").
    var keyFile: String?
    /// Why the key file was refused ("missing", "mode 644, must be 600"). Never the key.
    var keyProblem: String?

    var id: String { provider }
    var displayName: String { BrainName.pretty(provider: provider, model: model) }

    init(provider: String, model: String, needsKey: Bool = false, keyFile: String? = nil, keyProblem: String? = nil) {
        self.provider = provider; self.model = model; self.needsKey = needsKey; self.keyFile = keyFile; self.keyProblem = keyProblem
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let base = try BrainChoice(from: decoder)
        func text(_ k: CodingKeys) -> String? {
            ((try? c.decodeIfPresent(String.self, forKey: k)) ?? nil).map { String(HiddenText.strip($0).prefix(120)) }.flatMap { $0.isEmpty ? nil : $0 }
        }
        // A missing or malformed needsKey reads as true: never offer a brain the Mac did not clear.
        self.init(provider: base.provider, model: base.model,
                  needsKey: ((try? c.decodeIfPresent(Bool.self, forKey: .needsKey)) ?? nil) ?? true,
                  keyFile: text(.keyFile), keyProblem: text(.keyProblem))
    }

    /// "Add key: ~/.pajama/keys/openai (missing)". Nil when the brain is usable.
    var keyHelp: String? {
        guard needsKey else { return nil }
        let file = keyFile.map { "Add key: \($0)" } ?? "Add an API key on your computer"
        return keyProblem.map { "\(file) (\($0))" } ?? file
    }
}

/// `agent.brain.get` and `agent.brain.set` reply. One malformed brain is skipped, not the list.
nonisolated struct BrainReply: Decodable, Sendable {
    var current: BrainChoice
    var available: [BrainOption]

    enum CodingKeys: String, CodingKey { case current, available }

    init(current: BrainChoice, available: [BrainOption]) { self.current = current; self.available = available }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        current = try c.decode(BrainChoice.self, forKey: .current)
        available = ((try? c.decodeIfPresent([Lossy<BrainOption>].self, forKey: .available)) ?? nil)?.compactMap(\.value) ?? []
    }
}

nonisolated enum BrainName {
    static let providers = ["claude", "openai", "gemini"]

    static func providerLabel(_ p: String) -> String {
        switch p {
        case "claude": "Claude"
        case "openai": "OpenAI"
        case "gemini": "Gemini"
        default: p
        }
    }

    /// "claude-haiku-5-5" -> "Claude Haiku 5.5", "gpt-6.1-terra" -> "OpenAI GPT 6.1 Terra",
    /// "gemini-3.8-flash" -> "Gemini 3.8 Flash". Version pairs ("5-5") become "5.5", a date suffix is dropped.
    static func pretty(provider: String, model: String) -> String {
        var parts = model.split(separator: "-").map(String.init)
        if let last = parts.last, last.count == 8, last.allSatisfy(\.isNumber) { parts.removeLast() }
        var words: [String] = []
        var i = 0
        while i < parts.count {
            let p = parts[i]
            if p.allSatisfy(\.isNumber), i + 1 < parts.count, parts[i + 1].allSatisfy(\.isNumber), parts[i + 1].count <= 2 {
                words.append("\(p).\(parts[i + 1])")
                i += 2
                continue
            }
            switch p.lowercased() {
            case "gpt": words.append("GPT")
            case "claude": words.append("Claude")
            case "gemini": words.append("Gemini")
            default: words.append(p.first.map { String($0).uppercased() + p.dropFirst() } ?? p)
            }
            i += 1
        }
        let name = words.joined(separator: " ")
        let label = providerLabel(provider)
        return name.lowercased().hasPrefix(label.lowercased()) ? name : "\(label) \(name)"
    }

    /// What the Yap Lord screen says when the bridge refuses a switch.
    static func errorText(code: String?) -> String? {
        switch code {
        case "E_NEEDS_KEY": "That brain needs an API key on your computer first."
        case "E_UNKNOWN_BRAIN": "This computer does not offer that brain."
        case "E_BAD_MODEL": "The Mac refused that model name."
        case "E_NO_BRAIN": "This computer's assistant has one fixed brain. Update Clusty on it to switch."
        default: nil
        }
    }
}

/// Control and format characters out of a short label from the bridge.
nonisolated enum HiddenText {
    static func strip(_ s: String) -> String {
        String(String.UnicodeScalarView(s.unicodeScalars.filter { u in
            switch u.properties.generalCategory {
            case .control, .format, .lineSeparator, .paragraphSeparator: false
            default: !u.properties.isDefaultIgnorableCodePoint
            }
        }))
    }
}

// MARK: - Claude accounts and usage (ROUND3)

/// `session.account`: `{id|null, label, plan|null, color|null}`. No email (that is `tab.account`).
/// A malformed value decodes with an empty label, which `TermTab.account` ignores, never failing the tree.
nonisolated struct TabAccount: Codable, Hashable, Sendable {
    /// Registry id, "main" for the default ~/.claude, nil for a folder not in the registry.
    var id: String?
    var label: String
    /// "Max 5x", "Pro", …
    var plan: String?
    /// sRGB `#rrggbb`, the same color the Mac island shows.
    var color: String?

    init(id: String?, label: String, plan: String? = nil, color: String? = nil) {
        self.id = id; self.label = label; self.plan = plan; self.color = color
    }

    init(from decoder: Decoder) throws {
        guard let c = try? decoder.container(keyedBy: CodingKeys.self) else { self.init(id: nil, label: ""); return }
        let raw = (try? c.decodeIfPresent(String.self, forKey: .color)) ?? nil
        self.init(
            id: (try? c.decodeIfPresent(String.self, forKey: .id)) ?? nil,
            label: String(((try? c.decodeIfPresent(String.self, forKey: .label)) ?? nil)?.prefix(40) ?? ""),
            plan: (try? c.decodeIfPresent(String.self, forKey: .plan)) ?? nil,
            color: raw.flatMap { $0.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil ? $0 : nil }
        )
    }
}

/// `tab.account` reply: the tab's account with the email, fetched only when the phone shows tab details.
nonisolated struct TabAccountReply: Decodable, Sendable {
    struct Details: Decodable, Sendable {
        var id: String?
        var label: String
        var plan: String?
        var color: String?
        var email: String?
        var organizationName: String?
    }
    var sessionId: String?
    var account: Details?
}

/// One usage window. `pct` is percent used (can pass 100), `resetsAt` ms since epoch.
nonisolated struct UsageWindow: Codable, Hashable, Sendable {
    var pct: Double
    var resetsAt: Double?

    var resetDate: Date? { resetsAt.map { Date(timeIntervalSince1970: $0 / 1000) } }

    /// "1 h 12 min", "3 d 4 h", "8 min" (rounded up, never negative).
    static func countdown(_ s: TimeInterval) -> String {
        let m = max(0, Int((s / 60).rounded(.up)))
        if m >= 24 * 60 { return "\(m / 1440) d \(m % 1440 / 60) h" }
        if m >= 60 { return "\(m / 60) h \(m % 60) min" }
        return "\(m) min"
    }
}

/// Usage of one Claude account, as fresh as the last status update of a session on it.
nonisolated struct AccountUsage: Codable, Hashable, Sendable, Identifiable {
    var id: String
    var label: String
    var fiveHour: UsageWindow?
    var sevenDay: UsageWindow?
    /// ms since epoch. Nil: no data yet (no session on that account since the status line was set).
    var updatedAt: Double?

    var updatedDate: Date? { updatedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var hasData: Bool { fiveHour != nil || sevenDay != nil }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = (try? c.decode(String.self, forKey: .label)) ?? id
        // A window or time of a wrong shape reads as absent, never failing the list.
        fiveHour = (try? c.decodeIfPresent(UsageWindow.self, forKey: .fiveHour)) ?? nil
        sevenDay = (try? c.decodeIfPresent(UsageWindow.self, forKey: .sevenDay)) ?? nil
        updatedAt = (try? c.decodeIfPresent(Double.self, forKey: .updatedAt)) ?? nil
    }

    init(id: String, label: String, fiveHour: UsageWindow? = nil, sevenDay: UsageWindow? = nil, updatedAt: Double? = nil) {
        self.id = id; self.label = label; self.fiveHour = fiveHour; self.sevenDay = sevenDay; self.updatedAt = updatedAt
    }
}

/// `usage.get` reply and the `usage` push: every account of one machine.
nonisolated struct UsageReport: Codable, Sendable {
    var accounts: [AccountUsage]
    var machine: MachineRef?
}

// MARK: - Server health (the Server tab)

/// One check of one service on the machine, e.g. web / public.
nonisolated struct HealthCheck: Codable, Hashable, Sendable, Identifiable {
    var service: String
    var check: String
    var ok: Bool
    var detail: String
    var id: String { service + "." + check }
}

/// One change the checker logged: a check broke ("problem"), recovered ("ok") or news ("info", sign-ins).
nonisolated struct HealthEvent: Codable, Hashable, Sendable {
    var time: String
    var service: String
    var check: String
    var level: String
    var text: String
    /// "down", "up", "update", "signin", "signin_new". Nil from an older checker.
    var kind: String? = nil
    var isProblem: Bool { level == "problem" }
    var isSignIn: Bool { check == "signin" || check == "signin_new" }
    var date: Date? { ISO8601DateFormatter().date(from: time) }
}

/// `health.get` reply and `health` push: every check and the newest events, oldest first.
nonisolated struct HealthReport: Codable, Sendable {
    var time: String?
    var ok: Bool
    var checks: [HealthCheck]
    var events: [HealthEvent]
    var machine: MachineRef?
}

// MARK: - Frames and other server pushes

nonisolated struct CursorPos: Codable, Hashable, Sendable {
    var x: Int
    var y: Int
}

nonisolated struct ScreenFrame: Codable, Sendable {
    var sessionId: String
    var cols: Int
    var rows: Int
    var cursor: CursorPos?
    var ansi: String
}

nonisolated extension ScreenFrame {
    /// The visible screen rows as plain text, exactly as the bridge renders them: one entry per row,
    /// blank rows kept, nothing trimmed or reflowed. `ansi` is `ESC[H ESC[2J` + rows joined by CRLF
    /// + a cursor move, and the bridge replaces control characters in cells, so every ESC starts a CSI.
    /// Matches the bridge's `freshScreenText` rows, so a dialog hash computed on these rows matches.
    var plainRows: [String] {
        var text = ""
        var it = ansi.unicodeScalars.makeIterator()
        while let u = it.next() {
            guard u == "\u{1b}" else { text.unicodeScalars.append(u); continue }
            guard let next = it.next() else { break }
            guard next == "[" else { continue }
            // Skip parameters up to and including the final byte (@ to ~).
            while let c = it.next(), !(0x40...0x7E).contains(c.value) {}
        }
        return text.components(separatedBy: "\r\n")
    }
}

nonisolated struct Notice: Codable, Sendable, Identifiable {
    var level: String
    var text: String
    var id: String { level + text }
}

nonisolated struct AgentMsg: Codable, Sendable {
    var role: String
    var text: String
    var speak: Bool?
    /// The thread item this sentence belongs to (its `agent` item grows in place as sentences arrive).
    var seq: Int?
    /// Only to a phone that sent `voice.subscribe`: this sentence arrives as tts frames with this id (ROUND8 D).
    var tts: String? = nil
}

// MARK: - Yap Lord thread (PLAN "Yap Lord thread and lieutenants")

nonisolated enum HandoffStatus: String, Codable, Sendable, CaseIterable {
    case sent, working, waiting, done, failed
}

/// One thread item `{seq, at, kind, ...}`. Kind `user {text, source}`, `agent {text}`,
/// `handoff {handoffId, task, tabId, sessionId, status, summary?, terminalDerived?, updatedAt}`, `note {text}`.
/// An unknown kind still decodes (as `.other`), so one new item type never breaks the whole history.
nonisolated struct ThreadItem: Codable, Sendable, Identifiable, Hashable {
    enum Kind: Hashable, Sendable {
        case user, agent, handoff, note
        case other(String)

        init(_ raw: String) {
            switch raw {
            case "user": self = .user
            case "agent": self = .agent
            case "handoff": self = .handoff
            case "note": self = .note
            default: self = .other(raw)
            }
        }

        var raw: String {
            switch self {
            case .user: "user"
            case .agent: "agent"
            case .handoff: "handoff"
            case .note: "note"
            case let .other(r): r
            }
        }
    }

    var seq: Int
    /// ms since epoch
    var at: Double
    var kind: Kind
    /// user, agent, note
    var text: String?
    /// user: "phone" | "watch"
    var source: String?
    // handoff
    var handoffId: String?
    var task: String?
    var tabId: String?
    var sessionId: String?
    /// The raw status string. `handoffStatus` is nil for a value this build does not know.
    var status: String?
    /// Built by code from the quarantined terminal reader: terminal-derived, untrusted.
    var summary: String?
    var terminalDerived: Bool?
    /// ms since epoch
    var updatedAt: Double?

    var id: Int { seq }
    var handoffStatus: HandoffStatus? { status.flatMap(HandoffStatus.init(rawValue:)) }

    init(seq: Int, at: Double, kind: Kind, text: String? = nil, source: String? = nil, handoffId: String? = nil,
         task: String? = nil, tabId: String? = nil, sessionId: String? = nil, status: String? = nil,
         summary: String? = nil, terminalDerived: Bool? = nil, updatedAt: Double? = nil) {
        self.seq = seq; self.at = at; self.kind = kind; self.text = text; self.source = source
        self.handoffId = handoffId; self.task = task; self.tabId = tabId; self.sessionId = sessionId
        self.status = status; self.summary = summary; self.terminalDerived = terminalDerived; self.updatedAt = updatedAt
    }

    enum CodingKeys: String, CodingKey {
        case seq, at, kind, text, source, handoffId, task, tabId, sessionId, status, summary, terminalDerived, updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        seq = try c.decode(Int.self, forKey: .seq)
        at = (try? c.decodeIfPresent(Double.self, forKey: .at)) ?? 0
        kind = Kind(try c.decode(String.self, forKey: .kind))
        // Optional fields never fail the item: a wrong type reads as absent.
        text = try? c.decodeIfPresent(String.self, forKey: .text)
        source = try? c.decodeIfPresent(String.self, forKey: .source)
        handoffId = try? c.decodeIfPresent(String.self, forKey: .handoffId)
        task = try? c.decodeIfPresent(String.self, forKey: .task)
        tabId = try? c.decodeIfPresent(String.self, forKey: .tabId)
        sessionId = try? c.decodeIfPresent(String.self, forKey: .sessionId)
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        terminalDerived = try? c.decodeIfPresent(Bool.self, forKey: .terminalDerived)
        updatedAt = try? c.decodeIfPresent(Double.self, forKey: .updatedAt)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(seq, forKey: .seq)
        try c.encode(at, forKey: .at)
        try c.encode(kind.raw, forKey: .kind)
        try c.encodeIfPresent(text, forKey: .text)
        try c.encodeIfPresent(source, forKey: .source)
        try c.encodeIfPresent(handoffId, forKey: .handoffId)
        try c.encodeIfPresent(task, forKey: .task)
        try c.encodeIfPresent(tabId, forKey: .tabId)
        try c.encodeIfPresent(sessionId, forKey: .sessionId)
        try c.encodeIfPresent(status, forKey: .status)
        try c.encodeIfPresent(summary, forKey: .summary)
        try c.encodeIfPresent(terminalDerived, forKey: .terminalDerived)
        try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
    }
}

/// `agent.item {threadId, item}`: a new or updated item (a handoff or a growing agent reply keeps its seq).
nonisolated struct AgentItemEvent: Codable, Sendable {
    var threadId: String
    var item: ThreadItem
}

/// `agent.history` reply `{threadId, items (oldest first), more}`. `threadId` is null when the bridge runs an
/// agent without a thread.
nonisolated struct AgentHistoryReply: Codable, Sendable {
    var threadId: String?
    var items: [ThreadItem]
    var more: Bool
}

nonisolated struct AgentStatus: Codable, Sendable {
    var state: String
    var detail: String?
    /// ROUND8 C: the brain on every frame. A malformed one reads as absent, never failing the status.
    var brain: BrainChoice? = nil

    init(state: String, detail: String? = nil, brain: BrainChoice? = nil) {
        self.state = state; self.detail = detail; self.brain = brain
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try c.decode(String.self, forKey: .state)
        detail = try c.decodeIfPresent(String.self, forKey: .detail)
        brain = (try? c.decodeIfPresent(BrainChoice.self, forKey: .brain)) ?? nil
    }
}

nonisolated struct AgentAction: Codable, Sendable, Hashable {
    var tool: String?
}

/// Approvals v1 (PLAN.md). The phone renders args from `actionBytes`, never from `summary`.
nonisolated struct AgentApproval: Codable, Sendable, Identifiable, Hashable {
    var approvalId: String
    var tool: String?
    var summary: String
    var action: AgentAction?
    /// The exact bytes the signature covers: `"pajama-action-v1\n" + tool + "\n" + stableStringify(args)`.
    var actionBytesB64: String?
    /// ms since epoch
    var expiresAt: Double?
    /// 1 key-only to Claude, 2 plain text to Claude or a normal spawn, 3 anything risky.
    var tier: Int?
    var warnings: [String]?
    var utterance: String?
    var influencedByTerminalOutput: Bool?

    var id: String { approvalId }
    var actionBytes: Data? { actionBytesB64.flatMap { Data(base64Encoded: $0) ?? Data(base64URL: $0) } }
    var effectiveTier: Int { tier ?? 3 }

    /// Tool and args parsed from the signed bytes. Nil when the bytes are not in v1 format.
    var signedAction: (tool: String, args: [String: Any])? {
        guard let bytes = actionBytes else { return nil }
        let text = String(decoding: bytes, as: UTF8.self)
        let parts = text.split(separator: "\n", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 3, parts[0] == "pajama-action-v1",
              let obj = try? JSONSerialization.jsonObject(with: Data(parts[2].utf8)) as? [String: Any] else { return nil }
        return (String(parts[1]), obj)
    }
    var expiry: Date? { expiresAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var isExpired: Bool { expiry.map { $0 < Date() } ?? false }
}

/// Fields of the signed args that the approval sheet must always show.
nonisolated enum SignedArgs {
    /// The hand-off label (`task`) of `send_to_terminal` and `spawn_worker`. It is part of the signed bytes
    /// and becomes the card title, so the user must see it before signing. Nil when absent or another tool.
    static func task(tool: String, args: [String: Any]) -> String? {
        guard tool == "send_to_terminal" || tool == "spawn_worker", let t = args["task"] else { return nil }
        // A non-string task is still shown, never hidden, so a bad value can't slip past the reader.
        return (t as? String) ?? "\(t)"
    }

    private enum Kind { case string, bool, strings }

    /// Every key the sheet renders (or checks, like send_to_terminal's tabId) per tool, with the only
    /// value type it can show. Keep in sync with ActionArgs in ApprovalSheet.swift.
    private static let shown: [String: [String: Kind]] = [
        "send_to_terminal": ["sessionId": .string, "tabId": .string, "text": .string, "key": .string, "job": .string,
                             "kind": .string, "waiting": .bool, "statusOk": .bool, "task": .string].merging(brief) { a, _ in a },
        "spawn_worker": ["group": .string, "title": .string, "cwd": .string, "prompt": .string, "task": .string].merging(brief) { a, _ in a },
        "close_tab": ["tabId": .string, "jobs": .strings],
    ]

    /// The brief template fields (ROUND7 item 4) the gate signs next to a task. Shown in this order.
    static let briefKeys: [(key: String, label: String)] = [
        ("objective", "Objective"), ("context", "Context"), ("output", "Output"),
        ("boundaries", "Boundaries"), ("done", "Done when"), ("budget", "Budget"),
    ]
    private static let brief: [String: Kind] = Dictionary(uniqueKeysWithValues: briefKeys.map { ($0.key, Kind.string) })

    /// Signed keys that may hold real line breaks: a spawn_worker brief is multi-line by design
    /// (agent template.ts specFrom multiline). Every other string shows U+000A as hidden.
    static func allowsNewlines(tool: String, key: String) -> Bool {
        tool == "spawn_worker" && (key == "prompt" || (key != "budget" && brief[key] != nil))
    }

    /// Signed keys the sheet would NOT show faithfully: unknown keys, or values of a type it cannot
    /// render (an object, a number where text goes). Non-empty blocks Allow (Y3): nothing may be signed
    /// unseen. Unknown tools are shown as raw JSON, so they return [].
    static func unshown(tool: String, args: [String: Any]) -> [String] {
        guard let kinds = shown[tool] else { return [] }
        return args.keys.sorted().filter { k in
            guard let kind = kinds[k], let v = args[k] else { return true }
            if v is NSNull { return false }
            switch kind {
            case .string: return !(v is String)
            case .bool:
                guard let n = v as? NSNumber else { return true }
                return CFGetTypeID(n) != CFBooleanGetTypeID()
            case .strings: return !((v as? [Any])?.allSatisfy { $0 is String } ?? false)
            }
        }
    }
}

nonisolated struct ApprovalCancel: Codable, Sendable {
    var approvalId: String
    var reason: String?
}

nonisolated struct Hello: Codable, Sendable {
    var nonce: String
    var serverVersion: String?
    var machine: MachineInfo?
    /// ROUND8 C: Yap Lord's current brain. Nil from older bridges (one fixed Claude brain).
    var brain: BrainChoice? = nil

    init(nonce: String, serverVersion: String?, machine: MachineInfo?, brain: BrainChoice? = nil) {
        self.nonce = nonce; self.serverVersion = serverVersion; self.machine = machine; self.brain = brain
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        nonce = try c.decode(String.self, forKey: .nonce)
        serverVersion = try c.decodeIfPresent(String.self, forKey: .serverVersion)
        machine = try c.decodeIfPresent(MachineInfo.self, forKey: .machine)
        brain = (try? c.decodeIfPresent(BrainChoice.self, forKey: .brain)) ?? nil
    }
}

nonisolated struct PortInfo: Codable, Identifiable, Hashable, Sendable {
    var port: Int
    var pid: Int?
    var process: String?
    var cwd: String?
    var title: String?
    var id: Int { port }
}

nonisolated struct UploadResult: Codable, Sendable {
    var path: String
    var frames: [String]?
}

// MARK: - Briefing (ROUND5)

nonisolated enum BriefStatus: String, Codable, Sendable, CaseIterable {
    case waiting, working, idle, done, gone
}

/// The task a Claude was given: from Yap Lord's hand-off ledger (`from: "yaplord"`) or unknown.
nonisolated struct BriefTask: Codable, Hashable, Sendable {
    var text: String
    var from: String?
    /// ms since epoch
    var at: Double?

    init(text: String, from: String? = nil, at: Double? = nil) {
        self.text = text; self.from = from; self.at = at
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        text = try c.decode(String.self, forKey: .text)
        from = (try? c.decodeIfPresent(String.self, forKey: .from)) ?? nil
        at = (try? c.decodeIfPresent(Double.self, forKey: .at)) ?? nil
    }

    var fromYapLord: Bool { from == "yaplord" }
}

/// One Claude pane in the briefing. Every field is optional: a wrong type reads as absent, never failing the
/// briefing. `needs` and `doing` are read from the terminal screen (untrusted, shown verbatim).
nonisolated struct BriefItem: Codable, Hashable, Sendable, Identifiable {
    var tabId: String?
    var sessionId: String?
    var title: String?
    var folder: String?
    /// The account label ("personal"). An object `{label}` from a newer bridge reads as its label.
    var account: String?
    /// Raw status. `state` is nil for a value this build does not know.
    var status: String?
    var task: BriefTask?
    var needs: String?
    var doing: String?
    /// ms since epoch
    var updatedAt: Double?
    /// Position in the bridge's list, the id fallback when a pane has no ids.
    var order = 0

    var id: String { sessionId ?? tabId.map { "tab:\($0)" } ?? "item:\(order)" }
    var state: BriefStatus? { status.flatMap(BriefStatus.init(rawValue:)) }

    enum CodingKeys: String, CodingKey {
        case tabId, sessionId, title, folder, account, status, task, needs, doing, updatedAt
    }

    private struct LabelOnly: Decodable { var label: String }

    init(tabId: String? = nil, sessionId: String? = nil, title: String? = nil, folder: String? = nil, account: String? = nil,
         status: String? = nil, task: BriefTask? = nil, needs: String? = nil, doing: String? = nil, updatedAt: Double? = nil) {
        self.tabId = tabId; self.sessionId = sessionId; self.title = title; self.folder = folder; self.account = account
        self.status = status; self.task = task; self.needs = needs; self.doing = doing; self.updatedAt = updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func text(_ k: CodingKeys) -> String? {
            ((try? c.decodeIfPresent(String.self, forKey: k)) ?? nil).flatMap { $0.isEmpty ? nil : $0 }
        }
        tabId = text(.tabId)
        sessionId = text(.sessionId)
        title = text(.title)
        folder = text(.folder)
        account = text(.account) ?? ((try? c.decodeIfPresent(LabelOnly.self, forKey: .account)) ?? nil).map(\.label)
        status = text(.status)
        task = ((try? c.decodeIfPresent(BriefTask.self, forKey: .task)) ?? nil).flatMap { $0.text.isEmpty ? nil : $0 }
        needs = text(.needs)
        doing = text(.doing)
        updatedAt = (try? c.decodeIfPresent(Double.self, forKey: .updatedAt)) ?? nil
    }
}

/// `agent.brief.get` reply and `agent.brief` push: `{generatedAt, headline, items, machine?}`.
/// Items come ordered waiting, working, done (last 12 h), idle. One malformed item is skipped, not the list.
nonisolated struct Briefing: Codable, Hashable, Sendable {
    var generatedAt: Double?
    var headline: String?
    var items: [BriefItem]
    var machine: MachineRef?

    static let empty = Briefing(generatedAt: nil, headline: nil, items: [], machine: nil)

    init(generatedAt: Double?, headline: String?, items: [BriefItem], machine: MachineRef? = nil) {
        self.generatedAt = generatedAt; self.headline = headline; self.machine = machine
        self.items = items.enumerated().map { var i = $1; i.order = $0; return i }
    }

    enum CodingKeys: String, CodingKey { case generatedAt, headline, items, machine }

    private struct Lossy: Decodable {
        var item: BriefItem?
        init(from decoder: Decoder) throws { item = try? BriefItem(from: decoder) }
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let raw = ((try? c.decodeIfPresent([Lossy].self, forKey: .items)) ?? nil)?.compactMap(\.item) ?? []
        self.init(generatedAt: (try? c.decodeIfPresent(Double.self, forKey: .generatedAt)) ?? nil,
                  headline: ((try? c.decodeIfPresent(String.self, forKey: .headline)) ?? nil).flatMap { $0.isEmpty ? nil : $0 },
                  items: raw,
                  machine: (try? c.decodeIfPresent(MachineRef.self, forKey: .machine)) ?? nil)
    }

    var needsYou: [BriefItem] { items.filter { $0.state == .waiting } }
    var working: [BriefItem] { items.filter { $0.state == .working } }
    /// Done, and closed tabs that had a task (so a dropped hand-off is not silently lost).
    var finished: [BriefItem] { items.filter { $0.state == .done || ($0.state == .gone && $0.task != nil) } }
    var idle: [BriefItem] { items.filter { $0.state == .idle } }

    /// The bridge's headline, or one made here from the counts when it sent none.
    var line: String? {
        if let headline { return headline }
        var parts: [String] = []
        let n = needsYou.count, w = working.count, d = finished.count
        if n > 0 { parts.append(n == 1 ? "1 Claude needs you" : "\(n) Claudes need you") }
        if w > 0 { parts.append("\(w) working") }
        if d > 0 { parts.append("\(d) finished") }
        return parts.isEmpty ? nil : parts.joined(separator: ", ") + "."
    }
}

// MARK: - Takeover (ROUND7 Part B wire contract)
// Taking over one Chrome tab from the phone. Every field is optional and tolerant on the way in: a
// malformed offer, focus or end is dropped (never a reason to close the socket). Frames and typed
// text are never logged or stored anywhere by the app.

nonisolated enum TakeoverWire {
    /// Phone to bridge `takeover.text`: at most this many code points (bridge MAX_TEXT).
    static let maxText = 256
    /// The bridge's hard limit for one takeover (3 min).
    static let hardLimit: TimeInterval = 180
    /// Longest binary header the phone accepts (the bridge's decodeFrame uses the same bound).
    static let maxHeader = 4096

    /// A takeover id as the bridge makes it (16 random bytes, base64url), bounded like its 64-char check.
    static func isId(_ s: String?) -> Bool {
        guard let s else { return false }
        return s.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil
    }

    /// `https://host[:port]`, lowercase, nothing else. Plain http only for loopback, like the bridge's
    /// originOf. Nil for any other scheme, a path, credentials or junk, so the sheet only shows a real origin.
    static func origin(_ raw: String?) -> String? {
        guard let raw, raw.count <= 300, let u = URLComponents(string: raw), let scheme = u.scheme?.lowercased(),
              let host = u.host?.lowercased(), !host.isEmpty, u.user == nil, u.password == nil,
              u.path.isEmpty || u.path == "/", u.query == nil, u.fragment == nil,
              host.range(of: "^[a-z0-9.-]+$", options: .regularExpression) != nil else { return nil }
        guard scheme == "https" || (scheme == "http" && (host == "localhost" || host == "127.0.0.1")) else { return nil }
        let port = u.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    /// The site to show: the bridge's registrable domain when it really is the origin's host or a parent
    /// domain of it, else the origin's host. A bridge can never make the card name a site the tab is not on.
    static func site(_ raw: String?, origin: String) -> String {
        let host = host(ofOrigin: origin)
        guard let site = raw?.lowercased(), site.count <= 253,
              site.range(of: "^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$", options: .regularExpression) != nil else { return host }
        let bare = site.split(separator: ":").first.map(String.init) ?? site
        let hostBare = host.split(separator: ":").first.map(String.init) ?? host
        return hostBare == bare || hostBare.hasSuffix("." + bare) ? bare : host
    }

    /// Plain words for the bridge's takeover error codes. Nil for a code without its own text.
    /// What the phone shows when it refuses to sign an offer (expiry missing, past or too far ahead).
    static let invalidRequest = "This request is not valid"

    static func errorText(code: String?) -> String? {
        switch code {
        case "E_TAKEOVER_OTHER_DEBUGGER": "Another tool (Claude in Chrome) is controlling this tab. Confirm that you want to share it before typing."
        case "E_TAKEOVER_RATE": "Too many takeover requests in a minute. Wait a moment and try again."
        case "E_TAKEOVER_NOT_DRIVEN": "That tab is not one Claude is driving, so it can't be offered from here."
        case "E_TAKEOVER_GONE": "That takeover is no longer offered. It was used, cancelled or expired."
        case "E_TAKEOVER_BUSY": "Another takeover is already running."
        case "E_TAKEOVER_NO_EXTENSION": "Clusty Takeover is not connected in Chrome on the Mac."
        case "E_TAKEOVER_SIG": "The Mac did not accept this iPhone's signature."
        case "E_TAKEOVER_FAILED": "Chrome could not start the takeover."
        case "E_TAKEOVER_NAVIGATED": "The tab left the site you were signing in to, so input stopped."
        case "E_TAKEOVER_INPUT": "Chrome refused that input."
        case "E_TAKEOVER_DEVICE": "This iPhone can't take over tabs on that Mac. Pair it again."
        case "E_TAKEOVER_NOT_VIEWER": "Another iPhone is viewing this takeover."
        default: nil
        }
    }

    /// The host part of a valid origin (`accounts.google.com`). Punycode stays punycode, so a lookalike
    /// IDN shows as `xn--…` instead of passing as the real name.
    static func host(ofOrigin o: String) -> String {
        URLComponents(string: o)?.host ?? o
    }

    /// A DNS name or IP the phone may put after screens:// or vnc://. Nil for anything else.
    static func hostName(_ raw: String?) -> String? {
        guard let raw, raw.count <= 253, raw.range(of: "^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$", options: .regularExpression) != nil
        else { return nil }
        return raw
    }

    /// Printable text the bridge accepts: control characters out (U+0000 to U+001F, U+007F).
    static func printable(_ s: String) -> String {
        String(String.UnicodeScalarView(s.unicodeScalars.filter { !($0.value < 0x20 || $0.value == 0x7F) }))
    }

    /// `takeover.text` chunks of at most `maxText` code points, cut only between characters.
    static func chunks(_ s: String, max: Int = maxText) -> [String] {
        var out: [String] = []
        var cur = ""
        var n = 0
        for ch in printable(s) {
            let k = ch.unicodeScalars.count
            if n + k > max, !cur.isEmpty { out.append(cur); cur = ""; n = 0 }
            if k > max { continue } // one giant grapheme cluster: never splittable into a valid chunk
            cur.append(ch)
            n += k
        }
        if !cur.isEmpty { out.append(cur) }
        return out
    }
}

/// Why Claude asks (`takeover.offer.reason`). Fixed Clusty text only: no words from the bridge or the page.
nonisolated enum TakeoverReason: String, Sendable, CaseIterable {
    case signIn = "sign_in", captcha, twoFactor = "two_factor", other

    /// The words before the site on the card and the banner ("Sign in to" google.com).
    var lead: String {
        switch self {
        case .signIn: "Sign in to"
        case .captcha: "Solve a check on"
        case .twoFactor: "Enter a code for"
        case .other: "Take over"
        }
    }

    var why: String {
        switch self {
        case .signIn: "Claude reached a sign-in page."
        case .captcha: "Claude hit a robot check it can't solve."
        case .twoFactor: "Claude needs a sign-in code."
        case .other: "Claude needs you to finish something on this page."
        }
    }
}

/// `takeover.offer {id, origin, site, tabId, title, reason, allow, otherDebugger, expiresAt}`. Also pushed as an
/// APNs alert. `id`, `origin` and `tabId` are required (the signature covers them), everything else is tolerant.
nonisolated struct TakeoverOffer: Decodable, Sendable, Identifiable, Hashable {
    var id: String
    /// Always a validated `https://host[:port]` (see TakeoverWire.origin).
    var origin: String
    /// The registrable domain ("google.com"), the main thing the card shows. Always the origin's host or a
    /// parent domain of it: a site that does not match the origin is replaced by the origin's host.
    var site: String
    var tabId: Int
    /// Page title, from the page: untrusted, shown as such.
    var title: String?
    var reason: TakeoverReason
    /// Same-site origins the sign-in may redirect through, validated like `origin`.
    var allow: [String]
    /// Another debugger (Claude in Chrome) is attached to the tab and could read what is typed.
    var otherDebugger: Bool
    /// ms since epoch
    var expiresAt: Double?

    init(id: String, origin: String, site: String? = nil, tabId: Int, title: String? = nil, reason: TakeoverReason = .signIn,
         allow: [String] = [], otherDebugger: Bool = false, expiresAt: Double? = nil) {
        self.id = id; self.origin = origin; self.tabId = tabId; self.title = title; self.reason = reason
        self.site = TakeoverWire.site(site, origin: origin)
        self.allow = allow.compactMap(TakeoverWire.origin).filter { $0 != origin }
        self.otherDebugger = otherDebugger; self.expiresAt = expiresAt
    }

    enum CodingKeys: String, CodingKey { case id, origin, site, tabId, title, reason, allow, otherDebugger, expiresAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func s(_ k: CodingKeys) -> String? { ((try? c.decodeIfPresent(String.self, forKey: k)) ?? nil).flatMap { $0.isEmpty ? nil : $0 } }
        guard let id = s(.id), TakeoverWire.isId(id), let origin = TakeoverWire.origin(s(.origin)),
              let tabId = (try? c.decodeIfPresent(Int.self, forKey: .tabId)) ?? nil, tabId >= 0 else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "takeover.offer without a valid id, origin or tabId"))
        }
        let allow = ((try? c.decodeIfPresent([String?].self, forKey: .allow)) ?? nil)?.compactMap { $0 } ?? []
        self.init(id: id, origin: origin, site: s(.site), tabId: tabId, title: s(.title).map { String($0.prefix(120)) },
                  reason: s(.reason).flatMap(TakeoverReason.init(rawValue:)) ?? .other, allow: Array(allow.prefix(8)),
                  otherDebugger: ((try? c.decodeIfPresent(Bool.self, forKey: .otherDebugger)) ?? nil) ?? false,
                  expiresAt: (try? c.decodeIfPresent(Double.self, forKey: .expiresAt)) ?? nil)
    }

    var host: String { TakeoverWire.host(ofOrigin: origin) }
    /// https (a loopback http dev server is the only other origin that gets through).
    var isSecure: Bool { origin.hasPrefix("https://") }
    var expiry: Date? { expiresAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var isExpired: Bool { expiry.map { $0 < Date() } ?? false }

    /// The longest an offer may still have to live when the phone signs it: 10 min plus 1 min of clock slack.
    static let maxSignAhead: TimeInterval = 11 * 60

    /// `expiresAt` as the exact integer the signature covers, only while it is in the future and at most
    /// 11 minutes ahead. Nil means the phone refuses to sign ("This request is not valid").
    func signableExpiresAt(now: Date = Date()) -> Int64? {
        guard let e = expiresAt, e.isFinite, let ms = Int64(exactly: e) else { return nil }
        let nowMs = now.timeIntervalSince1970 * 1000
        guard Double(ms) > nowMs, Double(ms) <= nowMs + Self.maxSignAhead * 1000 else { return nil }
        return ms
    }

    /// "Sign in to google.com", fixed words plus the site.
    var headline: String { "\(reason.lead) \(site)" }
}

/// `takeover.origin {id, origin}`: right after accept and on every navigation inside the allowed origins.
nonisolated struct TakeoverOriginEvent: Decodable, Sendable, Hashable {
    var id: String
    var origin: String

    enum CodingKeys: String, CodingKey { case id, origin }

    init(id: String, origin: String) { self.id = id; self.origin = origin }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        guard let o = TakeoverWire.origin((try? c.decodeIfPresent(String.self, forKey: .origin)) ?? nil) else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "takeover.origin without a valid origin"))
        }
        id = try c.decode(String.self, forKey: .id)
        origin = o
    }
}

nonisolated enum TakeoverFocusKind: String, Sendable, CaseIterable {
    case none, text, password, otp
    /// Wants the native text field at the bottom.
    var wantsKeyboard: Bool { self != .none }
}

/// `takeover.focus {id, kind}`. An unknown kind reads as `none` (no keyboard), never as a text field.
nonisolated struct TakeoverFocus: Decodable, Sendable, Hashable {
    var id: String
    var kind: TakeoverFocusKind

    enum CodingKeys: String, CodingKey { case id, kind }

    init(id: String, kind: TakeoverFocusKind) { self.id = id; self.kind = kind }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        kind = ((try? c.decodeIfPresent(String.self, forKey: .kind)) ?? nil).flatMap(TakeoverFocusKind.init(rawValue:)) ?? .none
    }
}

nonisolated enum TakeoverEndReason: String, Sendable, CaseIterable {
    case done, failed, timeout, navigated, cancelled, disconnected

    /// What the end card says. Fixed text, nothing from the page.
    var message: String {
        switch self {
        case .done: "Done. Claude takes it from here."
        case .failed: "The takeover did not work. Claude was told."
        case .timeout: "Time is up. The takeover ended."
        case .navigated: "The tab left the site you were signing in to, so input stopped."
        case .cancelled: "The takeover was cancelled."
        case .disconnected: "The connection to Chrome dropped."
        }
    }
}

/// `takeover.end {id, reason}`. An unknown reason reads as `cancelled`.
nonisolated struct TakeoverEnd: Decodable, Sendable, Hashable {
    var id: String
    var reason: TakeoverEndReason

    enum CodingKeys: String, CodingKey { case id, reason }

    init(id: String, reason: TakeoverEndReason) { self.id = id; self.reason = reason }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        reason = ((try? c.decodeIfPresent(String.self, forKey: .reason)) ?? nil).flatMap(TakeoverEndReason.init(rawValue:)) ?? .cancelled
    }
}

/// `takeover.accept` reply `{id, origin, endsAt}`. All optional: the phone falls back to 3 min from now.
nonisolated struct TakeoverAcceptReply: Decodable, Sendable {
    var id: String?
    var origin: String?
    /// ms since epoch
    var endsAt: Double?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? nil
        origin = (try? c.decodeIfPresent(String.self, forKey: .origin)) ?? nil
        endsAt = (try? c.decodeIfPresent(Double.self, forKey: .endsAt)) ?? nil
    }

    enum CodingKeys: String, CodingKey { case id, origin, endsAt }
}

/// One binary WebSocket message: uint32 big-endian header length, the header JSON
/// `{t:"frame", id, seq, w, h, deviceW, deviceH, offsetTop}` (UTF-8), then the JPEG.
nonisolated struct TakeoverFrame: Sendable {
    var id: String
    var seq: Int
    /// JPEG size in pixels.
    var w: Int
    var h: Int
    /// The page viewport in CSS pixels (screencast metadata).
    var deviceW: Double
    var deviceH: Double
    var offsetTop: Double
    var jpeg: Data

    private struct Header: Decodable {
        var t: String
        var id: String
        var seq: Int?
        var w: Int?
        var h: Int?
        var deviceW: Double?
        var deviceH: Double?
        var offsetTop: Double?
    }

    /// Nil for anything that is not a well-formed takeover frame (a JSON text sent as binary included).
    static func decode(_ data: Data) -> TakeoverFrame? {
        guard data.count > 4 else { return nil }
        let b = [UInt8](data.prefix(4))
        let n = Int(b[0]) << 24 | Int(b[1]) << 16 | Int(b[2]) << 8 | Int(b[3])
        guard n > 1, n <= TakeoverWire.maxHeader, data.count > 4 + n else { return nil }
        let start = data.startIndex
        guard let hdr = try? JSONDecoder().decode(Header.self, from: data.subdata(in: start + 4 ..< start + 4 + n)),
              hdr.t == "frame", TakeoverWire.isId(hdr.id) else { return nil }
        let jpeg = data.subdata(in: start + 4 + n ..< data.endIndex)
        guard jpeg.count >= 2, jpeg[jpeg.startIndex] == 0xFF, jpeg[jpeg.startIndex + 1] == 0xD8 else { return nil }
        return TakeoverFrame(id: hdr.id, seq: hdr.seq ?? 0, w: max(0, hdr.w ?? 0), h: max(0, hdr.h ?? 0),
                             deviceW: max(0, hdr.deviceW ?? 0), deviceH: max(0, hdr.deviceH ?? 0), offsetTop: hdr.offsetTop ?? 0, jpeg: jpeg)
    }

    /// The same layout the bridge writes (mock bridge and tests).
    static func encode(id: String, seq: Int, w: Int, h: Int, deviceW: Double, deviceH: Double, offsetTop: Double, jpeg: Data) -> Data {
        let header: [String: Any] = ["t": "frame", "id": id, "seq": seq, "w": w, "h": h, "deviceW": deviceW, "deviceH": deviceH, "offsetTop": offsetTop]
        let hj = (try? JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])) ?? Data()
        let n = UInt32(hj.count)
        return Data([UInt8(n >> 24 & 0xFF), UInt8(n >> 16 & 0xFF), UInt8(n >> 8 & 0xFF), UInt8(n & 0xFF)]) + hj + jpeg
    }
}

/// Yap Lord's voice (ROUND8 D), one binary WebSocket message: uint32 big-endian header length, the
/// header JSON `{t:"tts", id, seq, last, error?}` (UTF-8), then PCM16 little-endian, 24 kHz, mono.
/// A last frame may carry no PCM. `error` ("failed", "stopped") on a last frame: the bridge could not
/// voice the rest, and the phone speaks the text itself when nothing played.
nonisolated struct TtsFrame: Sendable, Equatable {
    static let sampleRate = 24_000.0
    var id: String
    var seq: Int
    var last: Bool
    var error: String?
    var pcm: Data

    private struct Header: Decodable {
        var t: String
        var id: String
        var seq: Int?
        var last: Bool?
        var error: String?
    }

    /// Nil for anything that is not a well-formed tts frame.
    static func decode(_ data: Data) -> TtsFrame? {
        guard data.count > 4 else { return nil }
        let b = [UInt8](data.prefix(4))
        let n = Int(b[0]) << 24 | Int(b[1]) << 16 | Int(b[2]) << 8 | Int(b[3])
        guard n > 1, n <= TakeoverWire.maxHeader, data.count >= 4 + n else { return nil }
        let start = data.startIndex
        guard let hdr = try? JSONDecoder().decode(Header.self, from: data.subdata(in: start + 4 ..< start + 4 + n)),
              hdr.t == "tts", TakeoverWire.isId(hdr.id) else { return nil }
        let pcm = data.subdata(in: start + 4 + n ..< data.endIndex)
        let err = hdr.error.map { String($0.prefix(32)) }
        return TtsFrame(id: hdr.id, seq: max(0, hdr.seq ?? 0), last: hdr.last ?? false, error: err, pcm: pcm)
    }

    /// The same layout the bridge writes (tests, mock bridge).
    static func encode(id: String, seq: Int, last: Bool, error: String? = nil, pcm: Data) -> Data {
        var header: [String: Any] = ["t": "tts", "id": id, "seq": seq, "last": last]
        if let error { header["error"] = error }
        let hj = (try? JSONSerialization.data(withJSONObject: header, options: [.sortedKeys])) ?? Data()
        let n = UInt32(hj.count)
        return Data([UInt8(n >> 24 & 0xFF), UInt8(n >> 16 & 0xFF), UInt8(n >> 8 & 0xFF), UInt8(n & 0xFF)]) + hj + pcm
    }
}

/// `takeover.key` names (the bridge's KEY_NAMES).
nonisolated enum TakeoverKey: String, Sendable, CaseIterable {
    case backspace = "Backspace", enter = "Enter", tab = "Tab", escape = "Escape"
    case arrowUp = "ArrowUp", arrowDown = "ArrowDown", arrowLeft = "ArrowLeft", arrowRight = "ArrowRight"
}

// MARK: - Replies

/// Reply payloads arrive as `{t:"ok", id, ...}`. The keys below are the ones PLAN.md names.
nonisolated struct PairReply: Decodable, Sendable { var deviceId: String }
nonisolated struct AuthReply: Decodable, Sendable {
    var sessionToken: String?
    /// ms since epoch
    var expiresAt: Double?
}
nonisolated struct TabCreateReply: Decodable, Sendable {
    var tabId: String?
    var sessionId: String?
    /// Only with `claude: true`: false means Claude shows its own folder trust prompt in the terminal.
    var trusted: Bool?
    /// Only with `claude: true`: the folder the bridge resolved.
    var cwd: String?
    /// Only with `claude: true`: the account id Claude was started with.
    var account: String?
    /// ROUND8 B: the provider the bridge started. Nil from older bridges (Claude).
    var provider: String?
}
/// `claude.start` / `agent.start` reply. `trusted: false` means Claude's own trust prompt is waiting in the terminal.
nonisolated struct ClaudeStartReply: Decodable, Sendable { var trusted: Bool?; var cwd: String?; var account: String?; var provider: String? }
nonisolated struct ScrollbackReply: Decodable, Sendable { var lines: [String] }
nonisolated struct ClaudeReply: Codable, Sendable, Hashable {
    var prompt: String
    var text: String
    /// The answer without Claude's narration before it (absent from an older bridge).
    var final: String? = nil
}
nonisolated struct RepliesReply: Decodable, Sendable { var replies: [ClaudeReply] }
nonisolated struct OpenPortReply: Decodable, Sendable { var url: String; var machine: MachineRef? }

/// `ports.list` "returns [{port,...}]". Accept `ports`, `items` or `result` as the array key.
nonisolated struct PortsReply: Decodable, Sendable {
    var ports: [PortInfo]
    var machine: MachineRef?
    enum CodingKeys: String, CodingKey { case ports, items, result, machine }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        machine = try? c.decodeIfPresent(MachineRef.self, forKey: .machine)
        ports = try c.decodeIfPresent([PortInfo].self, forKey: .ports)
            ?? c.decodeIfPresent([PortInfo].self, forKey: .items)
            ?? c.decodeIfPresent([PortInfo].self, forKey: .result)
            ?? []
    }
}

nonisolated struct MacChallenge: Decodable, Sendable { var challengeId: String; var nonce: String; var expiresAt: Double? }
nonisolated struct ClipboardReply: Decodable, Sendable { var text: String; var truncated: Bool? }
nonisolated struct ScreenshotReply: Decodable, Sendable { var screenshotId: String; var path: String?; var expiresAt: Double? }
nonisolated struct MacOpenReply: Decodable, Sendable { var url: String? }

nonisolated struct ErrReply: Decodable, Sendable {
    var error: String?
    var message: String?
    var code: String?
    /// The bridge's sentence. A bare code (no sentence, or the code sent as the sentence) reads as a plain one.
    var text: String {
        let sentence = [message, error].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty }
        if let sentence, TerminalErrors.sentence(code: sentence) == nil { return sentence }
        return TerminalErrors.sentence(code: sentence ?? code) ?? sentence ?? code ?? "Unknown error"
    }
}

/// Terminal capability errors (`err.code`): the bridge sends a sentence, these name the alert and
/// cover a reply without one. Never shown as a raw code.
nonisolated enum TerminalErrors {
    static let unsupported = "E_UNSUPPORTED", sourceMismatch = "E_SOURCE_MISMATCH", notFound = "E_NOT_FOUND"

    /// The alert's title for a failed request: nil keeps the general one.
    static func title(code: String?) -> String? {
        switch code {
        case unsupported, sourceMismatch: "Can't do that here"
        case notFound: "Already gone"
        default: nil
        }
    }

    /// A plain sentence for a capability code, nil for anything else.
    static func sentence(code: String?) -> String? {
        switch code {
        case unsupported: "This terminal can't do that."
        case sourceMismatch: "That tab and that group are in different terminals, so it can't move there."
        case notFound: "That tab or group is not there anymore."
        default: nil
        }
    }
}

nonisolated struct Empty: Decodable, Sendable {}

// MARK: - Client -> server

nonisolated enum TermKey: String, Codable, Sendable, CaseIterable {
    case enter, esc, tab, shiftTab = "shift-tab"
    case ctrlC = "ctrl-c", ctrlD = "ctrl-d", ctrlZ = "ctrl-z", ctrlL = "ctrl-l"
    case up, down, left, right, backspace, pgup, pgdn
}

/// Every request the phone can send. Encoded flat: `{t, id, ...fields}`.
/// The push key pair a direct (v1) phone sends with `push.register`: b64url without padding of the
/// 32-byte pushEncKey and the 16-byte room. The bridge seals that machine's alerts with it.
nonisolated struct PushSeal: Sendable, Equatable {
    var key: String
    var room: String
}

nonisolated enum ClientRequest: Sendable {
    case pair(name: String, keys: PairKeys, mac: String)
    /// `scope` "watch": signed with the watch key, the bridge limits the connection to watch actions.
    case auth(deviceId: String, sig: String, scope: String? = nil)
    case snapshot
    case subscribe(sessionId: String)
    case unsubscribe(sessionId: String)
    /// `requireClaude`: the bridge re-checks right before writing that the pane is verified Claude Code
    /// and otherwise writes nothing and answers `err` with `code: "E_TARGET_CHANGED"` (watch quick replies).
    /// `expect` ("idle" | "waiting", with `requireClaude`): the Claude status the watch saw when the user tapped.
    /// `dialogHash` (lowercase hex SHA-256, only with `expect: "waiting"`): the permission dialog the watch
    /// rendered. The bridge re-hashes the live dialog and refuses on a mismatch.
    /// `via` "push": the answer comes from a notification's Yes or No, and `dialogHash` is the hash the
    /// push carried (only with the "push.prompt" feature). The bridge then also checks it against the
    /// hash it pushed for that pane, and allows Yes only for a read-only prompt.
    case input(sessionId: String, text: String, requireClaude: Bool = false, expect: String? = nil, dialogHash: String? = nil, via: String? = nil)
    case key(sessionId: String, key: TermKey, requireClaude: Bool = false, expect: String? = nil, dialogHash: String? = nil, via: String? = nil)
    case scrollback(sessionId: String, lines: Int)
    /// Claude's recent answers in the tab as source markdown (feature `replies`), for clean copying.
    case replies(sessionId: String)
    /// `claude: true` makes the bridge start Claude Code in the new tab (auto-trusted only under ~/code).
    /// `account` (only with `claude`): a registry id from `usage.get`, never a path. Nil means main.
    /// `resume` (only with `claude`, ROUND4): the bridge types `claude --continue` instead of `claude`.
    /// Sent only when true, so the frame is unchanged otherwise. An older bridge ignores the field.
    case tabCreate(groupId: String?, cwd: String?, command: String?, profile: String?, claude: Bool = false, account: String? = nil, resume: Bool = false)
    case tabClose(tabId: String)
    case tabMove(tabId: String, groupId: String?, index: Int?)
    case tabRename(tabId: String, title: String)
    /// Names one pane. An empty name clears it.
    case sessionRename(sessionId: String, name: String)
    case tabFocus(tabId: String)
    /// Types `claude` and Enter into a tab that is not running Claude. `err` code `E_ALREADY_CLAUDE` when it is.
    /// `resume` (ROUND4): `claude --continue`, the folder's last conversation. Sent only when true.
    case claudeStart(sessionId: String, account: String? = nil, resume: Bool = false)
    /// ROUND8 B: a new tab running another agent CLI (`tab.create {provider, account?, resume?}`). Claude
    /// keeps `tabCreate` with `claude: true`, which every bridge understands.
    case tabCreateAgent(groupId: String?, cwd: String?, provider: String, account: String? = nil, resume: Bool = false)
    /// ROUND8 B: `agent.start {sessionId, provider, account?, resume?}`, for a provider other than Claude
    /// (Claude keeps `claude.start`, which older bridges know).
    case agentStart(sessionId: String, provider: String, account: String? = nil, resume: Bool = false)
    /// ROUND8 C: Yap Lord's brain and the brains this Mac offers.
    case agentBrainGet
    /// ROUND8 C: switch the brain. No model: the provider's default.
    case agentBrainSet(provider: String, model: String?)
    /// The tab's Claude account with its email (tab details only).
    case tabAccount(sessionId: String)
    /// Every Claude account of the machine with its 5-hour and weekly usage.
    case usageGet
    /// Server health: every check and the latest events (feature `health`).
    case healthGet
    /// iTerm2 cannot hold an empty group: without `tabIds` the bridge opens a background tab for it.
    case groupCreate(name: String, color: String, tabIds: [String]?)
    case groupRename(groupId: String, name: String)
    case groupColor(groupId: String, color: String)
    case groupDelete(groupId: String)
    /// Nest in a top-level group, or nil = make top-level. Needs `BridgeFeature.groupsNest`.
    case groupParent(groupId: String, parentId: String?)
    case portsList
    case promptsList
    case portsOpen(port: Int)
    case agentSay(text: String, source: String)
    /// "watch.policy" feature, full-scope connection only: the quick replies the watch may send and the
    /// "Answer Claude prompts from watch" setting. The bridge enforces them on watch-scope connections.
    case watchPolicySet(presets: [String], promptAnswers: Bool)
    /// `key` is "approval" (phone, Face ID) or "watch" (watch-delegated key, tier <= 2).
    case agentApprove(approvalId: String, allow: Bool, sig: String, key: String)
    case agentReset
    /// ROUND8 D: the Yap Lord screen wants the bridge's OpenAI voice (per socket, sent again after every hello).
    case voiceSubscribe(enabled: Bool)
    /// Barge-in: the bridge stops voicing the current reply and drops what waits.
    case voiceStop
    /// Speech to text on the Mac (OpenAI, key stays there). `audio` base64, `format` "m4a" or "wav".
    case stt(audio: String, format: String)
    /// `before`: only items with a smaller seq (older page). `limit` 1..200, the bridge defaults to 50.
    case agentHistory(before: Int?, limit: Int?)
    /// The Yap Lord screen is open: the agent keeps background screen summaries warm for 15 min.
    case agentActive
    /// The briefing (ROUND5): what every Claude pane needs, is doing and was asked to do.
    case agentBriefGet
    case tokenRefresh
    case ping
    /// `seal`: a direct machine's push key pair (docs/attention.md section 3). Sent only with kind "alert".
    case pushRegister(token: String, kind: String, seal: PushSeal? = nil)
    case pushUnregister(kind: String?)
    /// `action` is "clipboard.get" or "screenshot".
    case macChallenge(action: String)
    case macClipboardSet(text: String)
    case macClipboardGet(challengeId: String, sig: String)
    case macOpen(url: String)
    case macScreenshot(challengeId: String, sig: String)
    /// Takeover (ROUND7 Part B). `sig`: approval-key signature over `WireMessage.takeoverAccept(id)`, Face ID first.
    /// `shared`: the user confirmed sharing the tab with another debugger (offer `otherDebugger`). Sent only when true.
    case takeoverAccept(id: String, sig: String, shared: Bool = false)
    /// `nx`, `ny`: 0...1 in the frame image (after zoom and pan). Clamped when encoded.
    case takeoverTap(id: String, nx: Double, ny: Double)
    /// `dy` in CSS pixels, positive scrolls down.
    case takeoverScroll(id: String, nx: Double, ny: Double, dy: Double)
    /// At most 256 code points, no control characters (use `TakeoverWire.chunks`).
    case takeoverText(id: String, s: String)
    case takeoverKey(id: String, name: TakeoverKey)
    /// IME marked text. `selStart`/`selEnd` are UTF-16 offsets into `s`.
    case takeoverCompose(id: String, s: String, selStart: Int, selEnd: Int)
    case takeoverDone(id: String, ok: Bool)

    var type: String {
        switch self {
        case .pair: "pair"
        case .auth: "auth"
        case .snapshot: "snapshot"
        case .subscribe: "subscribe"
        case .unsubscribe: "unsubscribe"
        case .input: "input"
        case .key: "key"
        case .scrollback: "scrollback"
        case .replies: "replies"
        case .tabCreate: "tab.create"
        case .tabClose: "tab.close"
        case .tabMove: "tab.move"
        case .tabRename: "tab.rename"
        case .sessionRename: "session.rename"
        case .tabFocus: "tab.focus"
        case .claudeStart: "claude.start"
        case .tabCreateAgent: "tab.create"
        case .agentStart: "agent.start"
        case .agentBrainGet: "agent.brain.get"
        case .agentBrainSet: "agent.brain.set"
        case .tabAccount: "tab.account"
        case .usageGet: "usage.get"
        case .healthGet: "health.get"
        case .groupCreate: "group.create"
        case .groupRename: "group.rename"
        case .groupColor: "group.color"
        case .groupDelete: "group.delete"
        case .groupParent: "group.parent"
        case .portsList: "ports.list"
        case .promptsList: "prompts.list"
        case .portsOpen: "ports.open"
        case .agentSay: "agent.say"
        case .watchPolicySet: "watch.policy.set"
        case .agentApprove: "agent.approve"
        case .agentReset: "agent.reset"
        case .voiceSubscribe: "voice.subscribe"
        case .voiceStop: "voice.stop"
        case .stt: "stt"
        case .agentHistory: "agent.history"
        case .agentActive: "agent.active"
        case .agentBriefGet: "agent.brief.get"
        case .tokenRefresh: "token.refresh"
        case .ping: "ping"
        case .pushRegister: "push.register"
        case .pushUnregister: "push.unregister"
        case .macChallenge: "mac.challenge"
        case .macClipboardSet: "mac.clipboard.set"
        case .macClipboardGet: "mac.clipboard.get"
        case .macOpen: "mac.open"
        case .macScreenshot: "mac.screenshot"
        case .takeoverAccept: "takeover.accept"
        case .takeoverTap: "takeover.tap"
        case .takeoverScroll: "takeover.scroll"
        case .takeoverText: "takeover.text"
        case .takeoverKey: "takeover.key"
        case .takeoverCompose: "takeover.compose"
        case .takeoverDone: "takeover.done"
        }
    }

    /// Seconds to wait for the reply. tab.create with claude waits 3 to 20 s on the bridge for the new
    /// shell to settle, plus the tab's startup and a possible trust-file lock wait (Y7).
    var timeout: Double {
        switch self {
        case .claudeStart, .agentStart: 30
        case let .tabCreate(_, _, _, _, claude, _, _): claude ? 60 : 15
        case .tabCreateAgent: 60
        case .stt: 40
        default: 15
        }
    }

    /// Payload fields besides `t` and `id`. `NSNull` encodes an explicit JSON null.
    var fields: [String: Any] {
        switch self {
        case let .pair(name, keys, mac):
            ["name": name, "pubkey": keys.pubkey.base64EncodedString(), "approvalPubkey": keys.approval.base64EncodedString(),
             "watchApprovalPubkey": keys.watch.base64EncodedString(), "mac": mac]
        case let .auth(deviceId, sig, scope): scope.map { ["deviceId": deviceId, "sig": sig, "scope": $0] } ?? ["deviceId": deviceId, "sig": sig]
        case .snapshot, .portsList, .promptsList, .agentReset, .agentActive, .agentBriefGet, .tokenRefresh, .ping, .usageGet, .healthGet, .voiceStop, .agentBrainGet: [:]
        case let .agentBrainSet(provider, model): model.map { ["provider": provider, "model": $0] } ?? ["provider": provider]
        case let .agentStart(s, provider, account, resume):
            (["sessionId": s, "provider": provider, "account": account, "resume": resume ? true : nil] as [String: Any?]).compactMapValues { $0 }
        case let .tabCreateAgent(groupId, cwd, provider, account, resume):
            (["groupId": groupId, "cwd": cwd, "provider": provider, "account": account, "resume": resume ? true : nil] as [String: Any?])
                .compactMapValues { $0 }
        case let .voiceSubscribe(enabled): ["enabled": enabled]
        case let .stt(audio, format): ["audio": audio, "format": format]
        case let .agentHistory(before, limit):
            (["before": before, "limit": limit.map { min(200, max(1, $0)) }] as [String: Any?]).compactMapValues { $0 }
        case let .pushRegister(token, kind, seal):
            if kind == "alert", let seal { ["token": token, "kind": kind, "seal": ["key": seal.key, "room": seal.room]] } else { ["token": token, "kind": kind] }
        case let .pushUnregister(kind): kind.map { ["kind": $0] } ?? [:]
        case let .macChallenge(action): ["action": action]
        case let .macClipboardSet(text): ["text": text]
        case let .macClipboardGet(challengeId, sig), let .macScreenshot(challengeId, sig): ["challengeId": challengeId, "sig": sig]
        case let .macOpen(url): ["url": url]
        case let .subscribe(s), let .unsubscribe(s), let .tabAccount(s): ["sessionId": s]
        case let .claudeStart(s, account, resume):
            (["sessionId": s, "account": account, "resume": resume ? true : nil] as [String: Any?]).compactMapValues { $0 }
        case let .input(s, text, requireClaude, expect, dialogHash, via):
            Self.checked(["sessionId": s, "text": text], requireClaude: requireClaude, expect: expect, dialogHash: dialogHash, via: via)
        case let .key(s, key, requireClaude, expect, dialogHash, via):
            Self.checked(["sessionId": s, "key": key.rawValue], requireClaude: requireClaude, expect: expect, dialogHash: dialogHash, via: via)
        case let .scrollback(s, lines): ["sessionId": s, "lines": lines]
        case let .replies(s): ["sessionId": s]
        case let .tabCreate(groupId, cwd, command, profile, claude, account, resume):
            (["groupId": groupId, "cwd": cwd, "command": command, "profile": profile, "claude": claude ? true : nil,
              "account": claude ? account : nil, "resume": claude && resume ? true : nil] as [String: Any?])
                .compactMapValues { $0 }
        case let .tabClose(tabId), let .tabFocus(tabId): ["tabId": tabId]
        case let .tabMove(tabId, groupId, index):
            index.map { ["tabId": tabId, "groupId": groupId ?? NSNull(), "index": $0] } ?? ["tabId": tabId, "groupId": groupId ?? NSNull()]
        case let .tabRename(tabId, title): ["tabId": tabId, "title": title]
        case let .sessionRename(sessionId, name): ["sessionId": sessionId, "name": name]
        case let .groupCreate(name, color, tabIds):
            tabIds.map { ["name": name, "color": color, "tabIds": $0] } ?? ["name": name, "color": color]
        case let .groupRename(groupId, name): ["groupId": groupId, "name": name]
        case let .groupColor(groupId, color): ["groupId": groupId, "color": color]
        case let .groupDelete(groupId): ["groupId": groupId]
        case let .groupParent(groupId, parentId): ["groupId": groupId, "parentId": parentId ?? NSNull()]
        case let .portsOpen(port): ["port": port]
        case let .agentSay(text, source): ["text": text, "source": source]
        case let .watchPolicySet(presets, promptAnswers): ["presets": presets, "promptAnswers": promptAnswers]
        case let .agentApprove(approvalId, allow, sig, key): ["approvalId": approvalId, "allow": allow, "sig": sig, "key": key]
        case let .takeoverAccept(id, sig, shared): shared ? ["id": id, "sig": sig, "shared": true] : ["id": id, "sig": sig]
        case let .takeoverTap(id, nx, ny): ["id": id, "nx": Self.unit(nx), "ny": Self.unit(ny)]
        case let .takeoverScroll(id, nx, ny, dy):
            ["id": id, "nx": Self.unit(nx), "ny": Self.unit(ny), "dy": dy.isFinite ? max(-5000, min(5000, dy.rounded())) : 0]
        case let .takeoverText(id, s): ["id": id, "s": s]
        case let .takeoverKey(id, name): ["id": id, "name": name.rawValue]
        case let .takeoverCompose(id, s, selStart, selEnd):
            ["id": id, "s": s, "selStart": max(0, selStart), "selEnd": max(max(0, selStart), selEnd)]
        case let .takeoverDone(id, ok): ["id": id, "ok": ok]
        }
    }

    /// 0...1, four decimals (sub-pixel on any viewport). NaN reads as the middle.
    private static func unit(_ v: Double) -> Double {
        guard v.isFinite else { return 0.5 }
        return (max(0, min(1, v)) * 10_000).rounded() / 10_000
    }

    /// The takeover id of a `takeover.*` request (the request id must never collide with it).
    var takeoverId: String? {
        switch self {
        case let .takeoverAccept(id, _, _), let .takeoverTap(id, _, _), let .takeoverScroll(id, _, _, _), let .takeoverText(id, _),
             let .takeoverKey(id, _), let .takeoverCompose(id, _, _, _), let .takeoverDone(id, _): id
        default: nil
        }
    }

    /// Adds `requireClaude: true`, `expect` and `dialogHash` only when set, so plain input stays as before.
    private static func checked(_ base: [String: Any], requireClaude: Bool, expect: String?, dialogHash: String?, via: String?) -> [String: Any] {
        var f = base
        if requireClaude { f["requireClaude"] = true }
        if let expect { f["expect"] = expect }
        if let dialogHash { f["dialogHash"] = dialogHash }
        if let via { f["via"] = via }
        return f
    }

    func encoded(id: String?) throws -> Data {
        var obj = fields
        obj["t"] = type
        if let id { obj["id"] = id }
        return try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    }
}

// MARK: - Server -> client

nonisolated enum ServerEvent: Sendable {
    case hello(Hello)
    case tree(Tree)
    case frame(ScreenFrame)
    case notice(Notice)
    case agentMsg(AgentMsg)
    case agentStatus(AgentStatus)
    case agentApproval(AgentApproval)
    case agentApprovalCancel(ApprovalCancel)
    case agentItem(AgentItemEvent)
    /// Usage of every Claude account of the machine changed (ROUND3).
    case usage(UsageReport)
    /// Server health changed (a check broke or recovered, a new event).
    case health(HealthReport)
    /// The briefing changed (ROUND5, debounced 2 s on the bridge).
    case agentBrief(Briefing)
    /// Takeover (ROUND7 Part B), only acted on when the machine has the `takeover` feature.
    case takeoverOffer(TakeoverOffer)
    case takeoverFocus(TakeoverFocus)
    case takeoverEnd(TakeoverEnd)
    case takeoverOrigin(TakeoverOriginEvent)
    /// A binary message: one JPEG of the tab being taken over.
    case takeoverFrame(TakeoverFrame)
    /// A binary message: speech for one Yap Lord sentence (ROUND8 D).
    case ttsFrame(TtsFrame)
    /// Reply to a request: raw JSON so the caller decodes the type it expects.
    case ok(id: String?, data: Data)
    /// `code` is the bridge's machine-readable reason when it sends one (e.g. `E_TARGET_CHANGED`).
    case err(id: String?, message: String, code: String?)
    case unknown(type: String)

    private struct Envelope: Decodable { var t: String; var id: String? }

    static func decode(_ data: Data) throws -> ServerEvent {
        let d = JSONDecoder()
        let env = try d.decode(Envelope.self, from: data)
        func push<T: Decodable>(_ type: T.Type, _ wrap: (T) -> ServerEvent) -> ServerEvent {
            (try? d.decode(T.self, from: data)).map(wrap) ?? .unknown(type: env.t + " (malformed)")
        }
        switch env.t {
        case "hello": return .hello(try d.decode(Hello.self, from: data))
        // A malformed push is dropped, never a reason to close the socket: closing only reconnects
        // into the same frame (the tmux reconnect loop, a null group color). An unsignable approval is
        // dropped too, so nothing is approved by accident.
        case "tree": return push(Tree.self, ServerEvent.tree)
        case "frame": return push(ScreenFrame.self, ServerEvent.frame)
        case "notice": return push(Notice.self, ServerEvent.notice)
        case "agent.msg": return push(AgentMsg.self, ServerEvent.agentMsg)
        case "agent.status": return push(AgentStatus.self, ServerEvent.agentStatus)
        case "agent.approval": return push(AgentApproval.self, ServerEvent.agentApproval)
        case "agent.approval.cancel": return push(ApprovalCancel.self, ServerEvent.agentApprovalCancel)
        case "agent.item": return push(AgentItemEvent.self, ServerEvent.agentItem)
        case "usage": return push(UsageReport.self, ServerEvent.usage)
        case "health": return push(HealthReport.self, ServerEvent.health)
        case "agent.brief": return push(Briefing.self, ServerEvent.agentBrief)
        case "takeover.offer": return push(TakeoverOffer.self, ServerEvent.takeoverOffer)
        case "takeover.focus": return push(TakeoverFocus.self, ServerEvent.takeoverFocus)
        case "takeover.end": return push(TakeoverEnd.self, ServerEvent.takeoverEnd)
        case "takeover.origin": return push(TakeoverOriginEvent.self, ServerEvent.takeoverOrigin)
        case "ok": return .ok(id: env.id, data: data)
        case "err":
            let e = try? d.decode(ErrReply.self, from: data)
            return .err(id: env.id, message: e?.text ?? "Error", code: e?.code)
        default: return .unknown(type: env.t)
        }
    }

    /// A binary WebSocket message: takeover frames and tts frames. Anything else is tried as a
    /// JSON frame (what binary messages meant before), and an undecodable one is dropped, never thrown.
    static func decodeBinary(_ data: Data) -> ServerEvent {
        if let f = TakeoverFrame.decode(data) { return .takeoverFrame(f) }
        if let f = TtsFrame.decode(data) { return .ttsFrame(f) }
        return (try? decode(data)) ?? .unknown(type: "binary (malformed)")
    }
}

// MARK: - Reconnect

/// Retry timing for one bridge connection, kept pure so ios/Tests/Protocol can check it.
nonisolated enum Reconnect {
    /// A connection counts as good once it stayed online this long. Only then the backoff starts over.
    static let stableAfter: TimeInterval = 10

    /// Exponential backoff with jitter: 0.5, 1, 2, 4, 8, 15, 15 … seconds.
    static func backoff(attempt: Int, jitter: Double = Double.random(in: 0.8...1.2)) -> TimeInterval {
        min(15, 0.5 * pow(2, Double(max(0, attempt - 1)))) * jitter
    }

    /// The attempt number after a connection ended (the loop adds 1 before the next try, so 0 after a
    /// stable connection means a first retry in about 0.5 s). One that dropped right after auth (`onlineFor`
    /// below `stableAfter`) keeps climbing, so a bridge or frame that keeps closing the socket is
    /// retried at 0.5, 1, 2 … 15 s instead of in a tight loop. A connect that failed has nil.
    static func attempt(after attempt: Int, onlineFor: TimeInterval?) -> Int {
        if let t = onlineFor, t >= stableAfter { return 0 }
        return attempt
    }
}

/// One saved prompt from the machine (`prompts.list`).
nonisolated struct SavedPrompt: Decodable, Sendable, Identifiable, Hashable {
    var name: String
    var label: String
    var text: String
    var id: String { name }
}

nonisolated struct PromptsReply: Decodable, Sendable {
    var prompts: [SavedPrompt]
}
