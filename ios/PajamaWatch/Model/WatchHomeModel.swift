import Foundation

// Pure logic behind the watch screens (no SwiftUI), so PajamaWatch/Tests/run.sh can check it on macOS.

/// One Home section: a top-level group with its own tabs first, then the tabs of its sub-groups.
nonisolated struct WatchHomeSection: Equatable, Sendable, Identifiable {
    /// A sub-group a row belongs to, shown as a small first line inside the row.
    struct Sub: Equatable, Sendable {
        let id: String
        let name: String
        /// `#rrggbb`
        let color: String
    }

    struct Row: Equatable, Sendable, Identifiable {
        let tab: WatchTab
        /// nil = the section's own group.
        let sub: Sub?
        var id: String { tab.id }
    }

    let id: String
    let name: String
    /// `#rrggbb`, nil for the loose tabs section.
    let color: String?
    let rows: [Row]

    static let looseId = "_ungrouped"
}

nonisolated enum WatchHome {
    /// One section per top-level group, in bridge order, loose tabs last ("Tabs").
    /// Sub-groups (any depth) fold into their top-level ancestor: the parent's own tabs first, then
    /// each sub-group's tabs in bridge order. Inside each block tabs sort by urgency (stable).
    /// A group whose parent is missing counts as top-level. A section shows when any of its tabs do,
    /// so a parent without tabs of its own still carries its sub-groups.
    /// `hideWaiting`: the "Needs you" section already lists the waiting tabs.
    static func sections(groups: [WatchGroup], tabs: [WatchTab], hideWaiting: Bool) -> [WatchHomeSection] {
        let byId = Dictionary(groups.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let shown = hideWaiting ? tabs.filter { $0.status != "waiting" } : tabs

        /// The top-level ancestor. A parent loop makes the group its own top, so no tab is lost.
        func top(of g: WatchGroup) -> String {
            var cur = g
            var seen: Set<String> = [g.id]
            while let p = cur.parentId, let parent = byId[p] {
                if !seen.insert(parent.id).inserted { return g.id }
                cur = parent
            }
            return cur.id
        }

        func sorted(_ list: [WatchTab]) -> [WatchTab] {
            list.enumerated()
                .sorted { (WatchCopy.rank($0.element.status), $0.offset) < (WatchCopy.rank($1.element.status), $1.offset) }
                .map(\.element)
        }

        var seenGroup: Set<String> = []
        let unique = groups.filter { seenGroup.insert($0.id).inserted }
        let topOf = Dictionary(unique.map { ($0.id, top(of: $0)) }, uniquingKeysWith: { first, _ in first })

        var out: [WatchHomeSection] = []
        for g in unique where topOf[g.id] == g.id {
            var rows = sorted(shown.filter { $0.groupId == g.id }).map { WatchHomeSection.Row(tab: $0, sub: nil) }
            for child in unique where child.id != g.id && topOf[child.id] == g.id {
                let sub = WatchHomeSection.Sub(id: child.id, name: child.name, color: child.color)
                rows += sorted(shown.filter { $0.groupId == child.id }).map { WatchHomeSection.Row(tab: $0, sub: sub) }
            }
            if !rows.isEmpty {
                out.append(WatchHomeSection(id: g.id, name: g.name, color: g.color, rows: rows))
            }
        }
        let loose = shown.filter { $0.groupId.map { byId[$0] == nil } ?? true }
        if !loose.isEmpty {
            out.append(WatchHomeSection(id: WatchHomeSection.looseId, name: "Tabs", color: nil,
                                        rows: sorted(loose).map { WatchHomeSection.Row(tab: $0, sub: nil) }))
        }
        return out
    }
}

/// Words the watch shows for raw values from the bridge.
nonisolated enum WatchCopy {
    /// Lower sorts first: what needs Lukáš goes on top.
    static func rank(_ s: String?) -> Int {
        switch s {
        case "waiting": 0
        case "error": 1
        case "done": 2
        case "working": 3
        case "idle": 4
        default: 5
        }
    }

    /// `working|idle|done|waiting|error` in plain words. nil = no agent runs there.
    static func status(_ s: String?) -> String? {
        switch s {
        case nil: nil
        case "waiting": "Needs you"
        case "working": "Working"
        case "idle": "Idle"
        case "done": "Done"
        case "error": "Error"
        case let other?: other.prefix(1).uppercased() + other.dropFirst()
        }
    }

    /// "Codex · gpt-6.2-sol" -> "Codex". nil or blank = "Claude" (older phones send no badge).
    static func agentName(_ agent: String?) -> String {
        let name = agent?.components(separatedBy: "·").first?.trimmingCharacters(in: .whitespaces) ?? ""
        return name.isEmpty ? "Claude" : name
    }

    /// Plain words for an approval's tool id. Unknown tools show their id, never a guess.
    static func tool(_ id: String) -> String {
        switch id {
        case "send_to_terminal": "Type into a terminal"
        case "spawn_worker": "Start a new agent"
        case "close_tab": "Close a tab"
        default: id
        }
    }

    /// Plain words for an approval tier (1 key-only, 2 plain text or a normal spawn, 3 risky).
    static func risk(_ tier: Int) -> String {
        switch tier {
        case ...1: "Low risk"
        case 2: "Medium risk"
        default: "High risk"
        }
    }

    enum Choice: Equatable { case approve, deny, other }

    /// A permission prompt option by its first word: "Yes..." approves, "No..." denies.
    static func choice(_ text: String) -> Choice {
        let first = text.trimmingCharacters(in: .whitespaces)
            .prefix { $0.isLetter }
            .lowercased()
        switch first {
        case "yes": return .approve
        case "no": return .deny
        default: return .other
        }
    }

    /// The Home summary line: "2 need you · 1 working", or "5 tabs, all quiet".
    static func counts(waiting: Int, working: Int, total: Int) -> String? {
        guard total > 0 else { return nil }
        var parts: [String] = []
        if waiting > 0 { parts.append(waiting == 1 ? "1 needs you" : "\(waiting) need you") }
        if working > 0 { parts.append("\(working) working") }
        if parts.isEmpty { parts.append(total == 1 ? "1 tab, all quiet" : "\(total) tabs, all quiet") }
        return parts.joined(separator: " · ")
    }
}
