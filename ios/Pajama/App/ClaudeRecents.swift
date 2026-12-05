import Foundation

/// One folder Claude ran in on a machine (ROUND4 decision 2): the Home "New Claude in…" menu, the Home
/// Screen quick action, App Shortcuts and the watch's "New Claude" row. Kept on this iPhone only.
nonisolated struct ClaudeRecent: Codable, Hashable, Sendable, Identifiable {
    /// Stable for the same folder and account (FNV-1a 64 of both). The watch and App Shortcuts name a
    /// recent by this id, never by a path: the phone resolves it against its own list.
    var id: String
    /// Absolute path on that machine, as the bridge reported it.
    var cwd: String
    /// Registry account id ("main", "work", …), nil on a bridge without accounts.
    var account: String?
    var accountLabel: String?
    /// The group the tab was in, so a new Claude lands next to its siblings (dropped if the group is gone).
    var groupId: String?
    /// Seconds since 1970.
    var at: Double
    /// ROUND8 B: the agent CLI that ran there ("codex", "agy", "gemini"). Nil is Claude, so every
    /// stored recent and every id from before Round 8 stays the same.
    var provider: String? = nil

    init(cwd: String, account: String?, accountLabel: String? = nil, groupId: String? = nil, at: Double, provider: String? = nil) {
        self.cwd = ClaudeRecents.normalize(cwd) ?? cwd
        self.account = account
        self.accountLabel = accountLabel
        self.groupId = groupId
        self.at = at
        let p = AgentProvider.clean(provider)
        self.provider = p == AgentProvider.claude ? nil : p
        id = ClaudeRecents.id(cwd: self.cwd, account: account, provider: self.provider)
    }

    /// "claude" for nil.
    var providerId: String { provider ?? AgentProvider.claude }
    var isClaude: Bool { provider == nil }

    /// "phone-agent", or "~" for the home folder.
    var folderName: String {
        let short = ClaudeRecents.abbreviate(cwd)
        if short == "~" || short == "/" { return short }
        return short.split(separator: "/").last.map(String.init) ?? short
    }
}

/// The recents of every machine on this phone, keyed by machine id (the bridge's cert fingerprint
/// prefix, so a re-pair of the same Mac keeps them). The machine name rides along for App Shortcuts.
nonisolated struct ClaudeRecentsBook: Codable, Equatable, Sendable {
    struct Machine: Codable, Equatable, Sendable {
        var name: String
        var items: [ClaudeRecent]
    }
    var machines: [String: Machine] = [:]
}

nonisolated enum ClaudeRecents {
    static let limit = 6
    static let defaultsKey = "claude.recents.v1"

    /// FNV-1a 64 over "cwd \n account", plus "\n provider" for a provider other than Claude. Hex, 16 chars.
    static func id(cwd: String, account: String?, provider: String? = nil) -> String {
        var h: UInt64 = 0xcbf2_9ce4_8422_2325
        let p = provider.flatMap { $0 == AgentProvider.claude ? nil : $0 }
        for b in (cwd + "\n" + (account ?? "") + (p.map { "\n" + $0 } ?? "")).utf8 {
            h ^= UInt64(b)
            h = h &* 0x0000_0100_0000_01b3
        }
        let hex = String(h, radix: 16)
        return String(repeating: "0", count: 16 - hex.count) + hex
    }

    /// Absolute path without a trailing slash. Nil for anything that can't be a folder on the Mac
    /// (empty, relative, control characters, absurdly long).
    static func normalize(_ raw: String) -> String? {
        var p = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard p.hasPrefix("/"), p.count <= 1024, !p.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7f }) else { return nil }
        while p.count > 1 && p.hasSuffix("/") { p.removeLast() }
        return p
    }

    /// Stored and freshly seen entries, one per folder, account and provider, newest first, at most
    /// `limit` per provider (so Codex runs never push Claude folders off the watch's list).
    /// A duplicate keeps the newer time and fills a missing label or group from the other copy.
    static func merge(_ stored: [ClaudeRecent], _ seen: [ClaudeRecent], limit: Int = limit) -> [ClaudeRecent] {
        var byId: [String: ClaudeRecent] = [:]
        for r in stored + seen {
            guard normalize(r.cwd) != nil else { continue }
            guard let old = byId[r.id] else { byId[r.id] = r; continue }
            var newer = r.at >= old.at ? r : old
            let other = r.at >= old.at ? old : r
            if newer.accountLabel?.isEmpty ?? true { newer.accountLabel = other.accountLabel }
            if newer.groupId == nil { newer.groupId = other.groupId }
            byId[r.id] = newer
        }
        var perProvider: [String: Int] = [:]
        return byId.values.sorted { ($0.at, $1.cwd) > ($1.at, $0.cwd) }.filter { r in
            let n = perProvider[r.providerId, default: 0]
            perProvider[r.providerId] = n + 1
            return n < max(0, limit)
        }
    }

    /// Claude's recents only: the watch's "New Claude" row, App Shortcuts and the Home Screen action.
    static func claudeOnly(_ list: [ClaudeRecent]) -> [ClaudeRecent] { list.filter(\.isClaude) }

    /// The + menu's folders for one provider: its own recents first, then the other providers' folders
    /// (one per folder, newest first), at most `limit`. A folder from another provider keeps no account.
    static func folders(for provider: String, in list: [ClaudeRecent], limit: Int = limit) -> [ClaudeRecent] {
        let own = list.filter { $0.providerId == provider }
        var seen = Set(own.map(\.cwd))
        let others = list.filter { $0.providerId != provider && seen.insert($0.cwd).inserted }.map {
            ClaudeRecent(cwd: $0.cwd, account: nil, groupId: $0.groupId, at: $0.at, provider: provider)
        }
        return Array((own + others).prefix(max(0, limit)))
    }

    /// Every verified agent pane in a tree (Claude, and since ROUND8 Codex and Gemini), dated by its
    /// tab's last activity (or `now`).
    static func seen(in tree: Tree, activity: [String: Date], now: Date = Date()) -> [ClaudeRecent] {
        tree.tabs.flatMap { tab in
            tab.sessions.compactMap { s -> ClaudeRecent? in
                guard let provider = s.agentProvider, let cwd = s.cwd.flatMap(normalize) else { return nil }
                let label = s.account?.label
                return ClaudeRecent(cwd: cwd, account: s.account?.id, accountLabel: label?.isEmpty == false ? label : nil,
                                    groupId: tab.groupId, at: (activity[tab.id] ?? now).timeIntervalSince1970, provider: provider)
            }
        }
    }

    /// Same as `String.abbreviatedPath` (Theme.swift), kept here so the checks compile without SwiftUI.
    static func abbreviate(_ p: String) -> String {
        let parts = p.split(separator: "/", omittingEmptySubsequences: false)
        if parts.count >= 3, parts[1] == "Users" {
            return "~" + (parts.count > 3 ? "/" + parts[3...].joined(separator: "/") : "")
        }
        return p
    }

    static func load(_ defaults: UserDefaults = .standard) -> ClaudeRecentsBook {
        guard let d = defaults.data(forKey: defaultsKey), let b = try? JSONDecoder().decode(ClaudeRecentsBook.self, from: d) else { return .init() }
        return b
    }

    static func save(_ book: ClaudeRecentsBook, _ defaults: UserDefaults = .standard) {
        if let d = try? JSONEncoder().encode(book) { defaults.set(d, forKey: defaultsKey) }
    }
}
