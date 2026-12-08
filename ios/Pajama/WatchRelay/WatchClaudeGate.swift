import CryptoKit
import Foundation

// ROUND4 Claude shortcuts from the watch (Stop, Exit Claude, Start Claude, New Claude in a recent
// folder), phone side. Pure and Foundation only, so PajamaWatch/Tests checks every rule on macOS.
// The relay turns a `WatchClaudeOp` into a `WatchClaudeShortcut` here, against its own tree, before
// the app sends anything to a bridge. The bridge then re-checks each pane write fresh
// (requireClaude + expect, dialogHash for a permission dialog).

/// One step of a shortcut, run in order on the watch's machine (`WatchClaudeRunner` sends them).
nonisolated enum WatchClaudeStep: Sendable, Hashable {
    /// A Protocol v1 key into the shortcut's session, with requireClaude and `expect`.
    case key(String, expect: String, dialogHash: String? = nil)
    /// Text into the shortcut's session, with requireClaude and `expect`. `retries`: tried again
    /// (700 ms apart) only after E_TARGET_CHANGED, and the bridge re-checks the pane every time.
    case text(String, expect: String, retries: Int = 0)
    case pause(milliseconds: Int)
    /// `claude.start` in the shortcut's session, with the phone's last used account on that machine.
    case claudeStart
    /// `tab.create {claude: true}` in a folder the phone resolved itself.
    case tabCreate(cwd: String, groupId: String?, account: String?)
}

/// A gated shortcut the app runs on `machineId`'s bridge, only while that is still the primary.
nonisolated struct WatchClaudeShortcut: Sendable, Hashable {
    var requestId: String
    var op: WatchClaudeOp.Op
    var machineId: String
    /// exit/start: the pane every key and text step goes to.
    var sessionId: String?
    /// new: the recent the folder came from (it becomes the newest on success).
    var recentId: String?
    var steps: [WatchClaudeStep]
}

nonisolated enum ClaudeShortcutRefusal: Error, Equatable, Sendable {
    case machine(WatchMachineGate.Verdict)
    case badRequest
    case unknownOp
    case offline
    case tabGone
    /// The watch showed another state than the phone has now.
    case stale
    case notClaude
    case alreadyClaude
    /// The tab runs ssh to another machine: Start Claude there from the iPhone.
    case remote
    /// Exit on a waiting pane needs "Answer Claude prompts from watch" and the dialog the watch showed.
    case promptNeedsPhone
    case unknownRecent
    /// Another shortcut for this pane (or another New Claude) is still running.
    case busy
    case duplicate

    /// Watch text.
    var text: String {
        switch self {
        case .machine(let v): WatchMachineGate.text(v)
        case .badRequest: "Update Clusty on your watch. Nothing was sent."
        case .unknownOp: "Update Clusty on your iPhone. Nothing was sent."
        case .offline: "Your computer is offline. Nothing was sent."
        case .tabGone: "That tab is gone. Nothing was sent."
        case .stale: "That tab changed. Look again. Nothing was sent."
        case .notClaude: "Claude isn't running there. Nothing was sent."
        case .alreadyClaude: "Claude is already running there."
        case .remote: "That tab is on another machine. Start Claude there from your iPhone."
        case .promptNeedsPhone: "Claude is asking for permission. Answer on your iPhone first."
        case .unknownRecent: "That folder isn't in the recent list anymore. Nothing was sent."
        case .busy: "Still working on the last one."
        case .duplicate: "Already sent."
        }
    }
}

nonisolated enum ClaudeShortcutGate {
    static let exitCommand = "/exit"
    /// After Esc on a working Claude, before typing `/exit` (Claude needs a moment to stop).
    static let afterStopMs = 800
    /// After Esc on a permission dialog.
    static let afterDeclineMs = 1200
    /// Between `/exit` and Enter, so Claude Code's slash menu has the command highlighted.
    static let beforeEnterMs = 300
    /// After clearing a draft, before `/exit`.
    static let afterClearMs = 250
    /// Clears an unsent draft before `/exit`, the same bytes as the iPhone (AppModel.clearClaudeDraft):
    /// Ctrl+E (end of line), then Ctrl+U three times (delete to line start, crossing lines when repeated).
    /// Without it `/exit` lands at the end of the draft and Enter sends both. Nothing happens on an
    /// empty prompt, and the draft stays recoverable with Ctrl+Y.
    static let draftClearBytes = ["\u{05}", "\u{15}", "\u{15}", "\u{15}"]

    /// 8 to 64 of `[A-Za-z0-9-]` (the watch sends UUIDs).
    static func isRequestId(_ s: String) -> Bool {
        (8...64).contains(s.count) && s.allSatisfy { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "-" }
    }

    /// The Stop button (a `key` with `op: "stop"`): Esc with expect idle, only while the pane's Claude
    /// is working now on the phone. The bridge re-checks that it is Claude and shows no dialog.
    static func allowsStop(key: String, expect: String, tabStatus: String?) -> Bool {
        key == "esc" && expect == WatchExpect.idle && tabStatus == "working"
    }

    /// The steps for a `claude.op`, or why nothing is sent. `current` is the machine the watch follows,
    /// `tabs`, `groups` and `bridgeOnline` the phone's latest tree for it, `recents` its recent folders.
    static func plan(_ x: WatchClaudeOp, current: WatchMachine?, bridgeOnline: Bool, tabs: [WatchTab], groups: [WatchGroup],
                     promptAnswers: Bool, recents: [WatchRecentFolder]) -> Result<WatchClaudeShortcut, ClaudeShortcutRefusal> {
        let verdict = WatchMachineGate.check(x.machineId, current: current)
        guard verdict == .ok, let machineId = x.machineId else { return .failure(.machine(verdict)) }
        guard isRequestId(x.requestId) else { return .failure(.badRequest) }
        guard let op = WatchClaudeOp.Op(rawValue: x.op) else { return .failure(.unknownOp) }
        guard bridgeOnline else { return .failure(.offline) }

        switch op {
        case .exit, .start:
            guard let tabId = x.tabId, let sid = x.sessionId, !sid.isEmpty else { return .failure(.badRequest) }
            guard let tab = tabs.first(where: { $0.id == tabId }) else { return .failure(.tabGone) }
            // The pane the watch showed must still be this tab's target pane (a split tab can change it).
            guard tab.sessionId == sid else { return .failure(.stale) }
            let shortcut = { (steps: [WatchClaudeStep]) in
                WatchClaudeShortcut(requestId: x.requestId, op: op, machineId: machineId, sessionId: sid, recentId: nil, steps: steps)
            }
            if op == .start {
                guard x.shown == nil else { return .failure(.stale) }
                guard tab.status == nil else { return .failure(.alreadyClaude) }
                guard tab.remoteMachine == nil else { return .failure(.remote) }
                return .success(shortcut([.claudeStart]))
            }
            guard let status = tab.status else { return .failure(.notClaude) }
            guard x.shown == status else { return .failure(.stale) }
            // The first write after an Esc may still see the old state (E_TARGET_CHANGED), so only it retries.
            let clear: [WatchClaudeStep] = draftClearBytes.enumerated().map { i, b in
                .text(b, expect: WatchExpect.idle, retries: i == 0 ? 2 : 0)
            }
            let exit: [WatchClaudeStep] = clear + [
                .pause(milliseconds: afterClearMs),
                .text(exitCommand, expect: WatchExpect.idle),
                .pause(milliseconds: beforeEnterMs),
                .key("enter", expect: WatchExpect.idle),
            ]
            switch status {
            case "working":
                return .success(shortcut([.key("esc", expect: WatchExpect.idle), .pause(milliseconds: afterStopMs)] + exit))
            case "waiting":
                // Declining the prompt is answering it: same rules as the watch's Esc on a dialog.
                guard promptAnswers, QuickReplyGate.isHash(x.dialogHash) else { return .failure(.promptNeedsPhone) }
                return .success(shortcut([.key("esc", expect: WatchExpect.waiting, dialogHash: x.dialogHash),
                                          .pause(milliseconds: afterDeclineMs)] + exit))
            default:
                return .success(shortcut(exit))
            }
        case .new:
            guard let rid = x.recentId, let folder = recents.first(where: { $0.id == rid }) else { return .failure(.unknownRecent) }
            // A group that is gone would make the bridge refuse the whole tab: open it ungrouped then.
            let group = folder.groupId.flatMap { g in groups.contains { $0.id == g } ? g : nil }
            return .success(WatchClaudeShortcut(requestId: x.requestId, op: .new, machineId: machineId, sessionId: nil, recentId: rid,
                                                steps: [.tabCreate(cwd: folder.path, groupId: group, account: folder.accountId)]))
        }
    }
}

// MARK: - Recent Claude folders

/// A recent Claude folder on the phone, with its path. Only `watchRecent` (no path) goes to the watch.
nonisolated struct WatchRecentFolder: Sendable, Hashable {
    var path: String
    /// Account registry id (never a path), nil = the bridge's default.
    var accountId: String?
    var accountLabel: String?
    var groupId: String?
    var usedAt: Date

    var id: String { Self.id(path: path, accountId: accountId) }

    /// Stable, opaque: "r" + 16 hex of SHA-256 over the folder and account. Not reversible to the path.
    static func id(path: String, accountId: String?) -> String {
        let h = SHA256.hash(data: Data("pajama-recent-v1|\(path)|\(accountId ?? "")".utf8))
        return "r" + h.prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// The last path component, control characters removed, clipped for the watch.
    var name: String {
        let trimmed = path.hasSuffix("/") && path.count > 1 ? String(path.dropLast()) : path
        let last = trimmed.split(separator: "/").last.map(String.init) ?? "/"
        return WatchText.clip(WatchText.stripANSI(last), 40)
    }

    var watchRecent: WatchRecent {
        WatchRecent(id: id, name: name, accountLabel: accountLabel.map { WatchText.clip(WatchText.stripANSI($0), 30) })
    }

    /// Only absolute paths without control characters are offered.
    static func isUsablePath(_ p: String) -> Bool {
        p.hasPrefix("/") && p.count <= 1024 && !p.unicodeScalars.contains { $0.value < 0x20 || $0.value == 0x7F }
    }
}

/// The recent Claude folders of the machine the watch follows. Derived from the tree (the folder of
/// every Claude pane, newest = most recently seen starting) until the app hands in its own list
/// (`appList`, the iPhone's recents store), which then wins.
nonisolated struct WatchRecentsBook: Sendable {
    /// One Claude pane in the tree.
    struct Pane: Sendable, Hashable {
        var sessionId: String
        var cwd: String
        var accountId: String?
        var accountLabel: String?
        var groupId: String?
    }

    static let keep = 12
    private(set) var derived: [WatchRecentFolder] = []
    private var seenSessions: Set<String> = []
    /// The app's own recents for this machine. nil = derive from the tree.
    var appList: [WatchRecentFolder]?

    /// A new machine: nothing of the old one stays.
    mutating func reset() {
        derived = []
        seenSessions = []
        appList = nil
    }

    /// The Claude panes of the latest tree, in tab order. A pane seen for the first time (Claude just
    /// started there) makes its folder the newest. Later tabs count as newer within one tree.
    mutating func observe(_ panes: [Pane], now: Date) {
        var current = Set<String>()
        for (i, p) in panes.enumerated() {
            current.insert(p.sessionId)
            guard !seenSessions.contains(p.sessionId), WatchRecentFolder.isUsablePath(p.cwd) else { continue }
            upsert(WatchRecentFolder(path: p.cwd, accountId: p.accountId, accountLabel: p.accountLabel, groupId: p.groupId,
                                     usedAt: now.addingTimeInterval(Double(i) / 1000)))
        }
        // A pane that stops running Claude and starts again later counts as new again.
        seenSessions = current
    }

    /// A New Claude from the watch succeeded in this folder.
    mutating func used(_ id: String, now: Date) {
        guard let i = derived.firstIndex(where: { $0.id == id }) else { return }
        derived[i].usedAt = now
    }

    private mutating func upsert(_ f: WatchRecentFolder) {
        derived.removeAll { $0.id == f.id }
        derived.append(f)
        derived.sort { $0.usedAt > $1.usedAt }
        if derived.count > Self.keep { derived.removeLast(derived.count - Self.keep) }
    }

    /// Newest first, unique, usable paths only, at most `WatchWire.Limits.recents`. The ids the relay resolves.
    var current: [WatchRecentFolder] {
        var seen = Set<String>()
        return (appList ?? derived)
            .filter { WatchRecentFolder.isUsablePath($0.path) }
            .sorted { $0.usedAt > $1.usedAt }
            .filter { seen.insert($0.id).inserted }
            .prefix(WatchWire.Limits.recents)
            .map { $0 }
    }

    var forWatch: [WatchRecent] { current.map(\.watchRecent) }
}
