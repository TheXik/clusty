import CryptoKit
import Foundation

// Wire format between the iPhone (WatchRelay) and the watch app, over WatchConnectivity.
// This one file is compiled into both the Pajama and the PajamaWatch targets, so both
// sides always agree. Foundation only, no UI and no phone protocol types.
//
// Every WatchConnectivity payload is a property-list dictionary:
//   ["k": <WatchKind raw value>, "d": <JSON Data of the payload struct>, "at": <unix seconds>]
// Audio from the watch is the exception: a file transfer (metadata ["k": "audio", "id": ...])
// or, for short clips while reachable, ["k": "audio", "id": ..., "data": <m4a Data>].

nonisolated enum WatchWire {
    /// App Group shared by the watch app and its widget extension (not with the phone,
    /// App Groups never cross devices).
    static let appGroup = "group.com.lukashellesch.pajama"
    /// WidgetKit kind of the usage complication.
    static let usageWidgetKind = "pajama.usage"
    static let healthWidgetKind = "pajama.health"
    /// Version of this wire format. Bump on breaking changes.
    static let version = 1

    /// Largest audio clip the watch sends inline with `sendMessage`. Bigger clips go by `transferFile`.
    static let inlineAudioLimit = 48 * 1024

    /// Hard limits the phone enforces on everything that comes from the watch.
    enum Limits {
        /// Largest inline clip the phone accepts (the watch sends at most `inlineAudioLimit`).
        static let inlineAudioBytes = 64 * 1024
        /// Largest clip file, inline or transferred.
        static let clipBytes = 2 * 1024 * 1024
        /// Longest clip (the watch stops recording at 60 s).
        static let clipSeconds: Double = 70
        /// Longest `say` text, in UTF-8 bytes.
        static let textBytes = 2 * 1024
        /// `say` and `approve` messages older than this are dropped (queued deliveries can be late).
        static let maxAge: TimeInterval = 60
        /// The relay clips screen rows to this many characters (the last one then being "…").
        static let rowChars = 400
        /// Most rows the watch asks for. linesProvider returns the BOTTOM rows, so this must be at
        /// least the screen height for a permission dialog's header border to be included.
        static let maxRows = 200
        /// A `claude.op` (Exit, Start, New Claude) older than this is dropped: it changes the Mac, so a
        /// late delivery must never act on a screen the user no longer sees.
        static let opMaxAge: TimeInterval = 30
        /// Most recent Claude folders the phone sends the watch (ROUND4).
        static let recents = 6
        /// Byte budget for one `lines` reply. Over it, the relay drops rows from the TOP. That never
        /// changes a dialog hash: the header border is full width, so the width stays the same.
        static let linesBytes = 48 * 1024
        /// Longest rendered action (all args) the watch may approve. Longer ones need the iPhone,
        /// so nothing the signature covers is ever hidden by truncation.
        static let previewChars = 800
    }
    /// Quick replies offered on a tab.
    static let quickReplies: [WatchQuickReply] = [.yes, .no, .continue, .esc, .ctrlC]

    enum Key {
        static let kind = "k"
        static let data = "d"
        static let at = "at"
        static let id = "id"
        static let audio = "data"
        static let ok = "ok"
        static let error = "err"
        /// Audio clip metadata: the machine id the watch showed when the user spoke.
        static let machine = "m"
    }

    /// Keys of the watch-side App Group defaults that the widget reads.
    enum Shared {
        static let waiting = "pajama.waiting"
        static let working = "pajama.working"
        static let total = "pajama.total"
        static let updatedAt = "pajama.updatedAt"
        static let snapshot = "pajama.snapshot"
        /// Encoded `WatchUsage` for the usage complication (ROUND3).
        static let usage = "pajama.usage"
        /// Encoded `WatchHealth` (without check details) for the server complication.
        static let health = "pajama.health"
    }

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.dateEncodingStrategy = .secondsSince1970
        return e
    }()

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.dateDecodingStrategy = .secondsSince1970
        return d
    }()

    /// Builds a payload dictionary. Returns nil only if encoding fails (it never should).
    static func pack<T: Encodable>(_ kind: WatchKind, _ value: T) -> [String: Any]? {
        guard let data = try? encoder.encode(value) else { return nil }
        return [Key.kind: kind.rawValue, Key.data: data, Key.at: Date().timeIntervalSince1970]
    }

    static func pack(_ kind: WatchKind) -> [String: Any] {
        [Key.kind: kind.rawValue, Key.at: Date().timeIntervalSince1970]
    }

    static func kind(of dict: [String: Any]) -> WatchKind? {
        (dict[Key.kind] as? String).flatMap(WatchKind.init(rawValue:))
    }

    static func unpack<T: Decodable>(_ type: T.Type, from dict: [String: Any]) -> T? {
        guard let data = dict[Key.data] as? Data else { return nil }
        return try? decoder.decode(type, from: data)
    }

    static func sentAt(_ dict: [String: Any]) -> Date? {
        (dict[Key.at] as? Double).map(Date.init(timeIntervalSince1970:))
    }

    /// Sent within `maxAge` and not in the future (5 s of clock skew between the paired devices).
    static func isFresh(_ dict: [String: Any], maxAge: TimeInterval = Limits.maxAge, now: Date = Date()) -> Bool {
        guard let at = sentAt(dict) else { return false }
        return at > now.addingTimeInterval(-maxAge) && at <= now.addingTimeInterval(5)
    }
}

/// Message kinds. Direction in the comment.
nonisolated enum WatchKind: String, Sendable {
    // phone -> watch
    /// Application context: `WatchContext` (tree summary, agent state, pending approvals).
    case context
    /// `WatchAgentMsg`, the agent's spoken reply.
    case agentMsg = "agent.msg"
    /// `WatchAgentStatus`.
    case agentStatus = "agent.status"
    /// `WatchApproval`, show the full-screen card.
    case approval = "agent.approval"
    /// `WatchApprovalDone`, hide the card (decided elsewhere or expired).
    case approvalDone = "agent.approval.done"
    /// `WatchHeard`, what the phone transcribed from a clip.
    case heard
    /// `WatchApprovalResult`, the phone could not deliver a watch decision.
    case approvalResult = "agent.approval.result"
    /// `WatchNotice`, a short message for the watch (e.g. a quick reply the bridge refused).
    case notice
    /// `WatchCounts` via `transferCurrentComplicationUserInfo`, refreshes the widget.
    case counts
    /// `WatchClaudeDone`, the outcome of a `claude.op` (ROUND4).
    case claudeDone = "claude.done"

    // watch -> phone
    /// No payload. Asks the phone to resend the context. Reply: `WatchContext`.
    case hello
    /// `WatchInput`.
    case input
    /// `WatchKeyPress`.
    case key
    /// `WatchLinesRequest`. Reply: `WatchLines`.
    case lines
    /// `WatchDecision`.
    case approve
    /// `WatchApprovalDone` payload: the user wants to decide this approval on the iPhone.
    case needsPhone = "agent.approval.needsPhone"
    /// `WatchSay`, typed or system-dictated text.
    case say
    /// Audio clip, see the header comment.
    case audio
    /// `WatchClaudeOp` (ROUND4): Exit Claude, Start Claude, New Claude in a recent folder. Sent only with
    /// `sendMessage` and a reply handler, never queued. An older phone answers "unknown message".
    case claudeOp = "claude.op"
}

// MARK: - Payloads

nonisolated struct WatchGroup: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var name: String
    /// `#rrggbb`
    var color: String
    /// The group this one is nested in, nil = top-level or an older phone.
    var parentId: String? = nil
}

nonisolated struct WatchTab: Codable, Sendable, Hashable, Identifiable {
    var id: String
    var title: String
    var groupId: String?
    /// The session that quick replies and "last lines" target (the tab's primary session).
    var sessionId: String?
    /// `working|idle|done|waiting|error` or nil when no Claude runs there.
    var status: String?
    var detail: String?
    /// The ssh badge: the tab runs ssh to this machine (a label from the bridge config). nil = local.
    var remoteMachine: String? = nil
    /// ROUND8 B: the agent badge ("Codex · gpt-6.2-sol"), nil when no agent CLI runs or from an older phone.
    var agent: String? = nil
}

/// The one machine the watch follows (the phone's primary). `name` is the phone's label for it,
/// host-suffixed when two machines share a name.
nonisolated struct WatchMachine: Codable, Sendable, Hashable {
    var id: String
    var name: String
}

nonisolated struct WatchSnapshot: Codable, Sendable, Hashable {
    var groups: [WatchGroup]
    var tabs: [WatchTab]
    /// The phone has a live, authenticated socket to the Mac bridge.
    var bridgeOnline: Bool
    /// iPhone setting "Answer Claude prompts from watch" (default off). nil = off.
    var allowPromptAnswers: Bool?
    var updatedAt: Date
    /// The machine these tabs are on. nil = the phone has no machine for the watch (or never synced).
    var machine: WatchMachine? = nil
    /// The 5-hour window of this machine's last used Claude account (ROUND3). nil = no data or an older phone.
    var usage: WatchUsage? = nil
    /// Recent Claude folders on this machine, newest first, at most `Limits.recents` (ROUND4).
    /// nil = an older phone (the watch says so), empty = none yet.
    var recents: [WatchRecent]? = nil
    /// His own quick replies (`CustomReplies`), typed with Enter into an idle or working Claude. nil = older phone.
    var replies: [String]? = nil
    /// Server health of the machine that reports it (Devbox), whatever machine the tabs are on. nil = none.
    var health: WatchHealth? = nil

    static let empty = WatchSnapshot(groups: [], tabs: [], bridgeOnline: false, allowPromptAnswers: false, updatedAt: .distantPast)

    var counts: WatchCounts {
        WatchCounts(
            waiting: tabs.filter { $0.status == "waiting" }.count,
            working: tabs.filter { $0.status == "working" }.count,
            total: tabs.count,
            updatedAt: updatedAt,
            usage: usage,
            health: health.map { var h = $0; h.problems = h.problems.map { WatchHealthProblem(service: $0.service, check: $0.check, detail: nil) }; return h }
        )
    }
}

nonisolated struct WatchCounts: Codable, Sendable, Hashable {
    var waiting: Int
    var working: Int
    var total: Int
    var updatedAt: Date
    /// Rides along so a complication wake also refreshes the usage complication. nil from older phones.
    var usage: WatchUsage? = nil
    /// Rides along for the server complication (no check details). nil = no server or an older phone.
    var health: WatchHealth? = nil
}

/// Server health for the watch: green, or which apps need care. Read only.
nonisolated struct WatchHealth: Codable, Sendable, Hashable {
    var ok: Bool
    /// Apps that need care, in the phone's order ("trezor", "twitter").
    var broken: [String]
    /// Failing checks, at most `WatchHealth.maxProblems`.
    var problems: [WatchHealthProblem]
    /// When the server last checked itself. Older than 5 minutes = the checker may be down.
    var checkedAt: Date?
    /// The machine's name ("Devbox").
    var machine: String

    static let maxProblems = 8
    static let staleAfter: TimeInterval = 5 * 60

    func isStale(now: Date = Date()) -> Bool { checkedAt.map { now.timeIntervalSince($0) > Self.staleAfter } ?? true }

    /// "trezor" -> "Trezor", the phone's names.
    static func title(_ service: String) -> String {
        switch service {
        case "pepcheck": "PEPcheck"
        case "opengym": "openGym"
        default: service.prefix(1).uppercased() + service.dropFirst()
        }
    }
}

nonisolated struct WatchHealthProblem: Codable, Sendable, Hashable {
    var service: String
    var check: String
    /// Shown on the watch screen only, never stored for the complication.
    var detail: String?
}

/// What the usage complication shows: one account's 5-hour window on the primary machine. Only the
/// account's label, never an email.
nonisolated struct WatchUsage: Codable, Sendable, Hashable {
    var accountLabel: String
    /// Percent of the 5-hour limit used (can pass 100).
    var pct: Double
    var resetsAt: Date?
    /// When Claude Code last reported it: the numbers are only that fresh.
    var updatedAt: Date?

    /// Complication timeline: now, every 15 min up to the reset (at most 24), and the reset itself.
    func entryDates(now: Date) -> [Date] {
        guard let reset = resetsAt, reset > now else { return [now] }
        var out = [now]
        var t = now.addingTimeInterval(15 * 60)
        while t < reset && out.count < 24 {
            out.append(t)
            t = t.addingTimeInterval(15 * 60)
        }
        out.append(reset)
        return out
    }

    /// Worth a complication wake (the daily budget is small): another account or window, or a 10 % step.
    func differsNotably(from o: WatchUsage?) -> Bool {
        guard let o else { return true }
        return o.accountLabel != accountLabel || o.resetsAt != resetsAt || Int(o.pct / 10) != Int(pct / 10)
    }
}

nonisolated struct WatchAgentStatus: Codable, Sendable, Hashable {
    /// `listening|thinking|acting|idle`
    var state: String
    var detail: String?
    var machineId: String? = nil
}

nonisolated struct WatchAgentMsg: Codable, Sendable, Hashable {
    var id: String
    var text: String
    var speak: Bool
    var machineId: String? = nil
}

/// One argument of the action, rendered by the phone from the decoded action bytes.
nonisolated struct WatchArg: Codable, Sendable, Hashable {
    var key: String
    /// Control characters made visible (`⏎`, `⇥`, `␛`, `^C`), bidi overrides removed.
    var value: String
}

nonisolated struct WatchApproval: Codable, Sendable, Hashable, Identifiable {
    var approvalId: String
    /// Agent-written, so never trust it alone. The card shows `args` too.
    var summary: String
    /// Tool name from the action bytes, e.g. `send_to_terminal`.
    var tool: String
    /// Every argument, decoded from the exact bytes the signature covers (sorted keys).
    var args: [WatchArg]
    /// 1 key-only to Claude, 2 plain text to Claude or a normal spawn, 3 risky.
    var tier: Int
    var warnings: [String]
    /// False for tier 3, or when the action could not be decoded or rendered in full.
    /// The card then says "Approve on iPhone" and offers no buttons.
    var watchApprovable: Bool
    /// Lowercase hex SHA-256 of the exact action bytes the phone will sign.
    var actionSha256: String
    var expiresAt: Date?
    /// The tab the action targets (from `sessionId`/`tabId` in the args), looked up in the tree.
    var targetTitle: String?
    /// That tab's Claude status. "waiting" means Claude shows its own permission prompt there,
    /// so even a key press can approve a tool use.
    var targetStatus: String?
    /// Random challenge for this armed attempt. A decision must echo it. Re-arming after a failed
    /// delivery picks a new one, so a stale decision still in a WatchConnectivity queue is dropped.
    var attempt: String
    /// The machine that asked (always the primary). The watch echoes it in its decision.
    var machineId: String? = nil
    /// The phone's label for that machine, shown as "On <name>".
    var machineName: String? = nil
    var id: String { approvalId }
}

nonisolated struct WatchApprovalDone: Codable, Sendable, Hashable {
    var approvalId: String
    /// True only when the bridge acknowledged the watch's decision (`approvalDelivered`).
    /// False or nil for a cancel, timeout or a decision made on the phone. Only true buzzes success.
    var delivered: Bool?
    /// watch -> phone (`needsPhone`): the machine of the card.
    var machineId: String? = nil
}

nonisolated struct WatchNotice: Codable, Sendable, Hashable {
    var text: String
    var sessionId: String?
    /// "yap": a refused `say` or clip, Yap Lord stops waiting. nil: shown only.
    var about: String? = nil
}

nonisolated struct WatchApprovalResult: Codable, Sendable, Hashable {
    var approvalId: String
    var error: String
}

/// Everything the watch needs on launch. Sent as the WatchConnectivity application context,
/// so the latest one is waiting for the watch even if it was asleep.
nonisolated struct WatchContext: Codable, Sendable, Hashable {
    var v: Int = WatchWire.version
    var snapshot: WatchSnapshot
    var agent: WatchAgentStatus
    var approvals: [WatchApproval]
}

nonisolated struct WatchHeard: Codable, Sendable, Hashable {
    var clipId: String
    /// Empty when nothing intelligible was heard.
    var text: String
    var error: String?
    /// The machine the clip was for. The watch drops it once it follows another machine.
    var machineId: String? = nil
}

nonisolated struct WatchInput: Codable, Sendable, Hashable {
    var sessionId: String
    var text: String
    /// The state the watch showed when the user tapped: `idle` or `waiting` (`WatchExpect`).
    /// The bridge refuses the write if the pane's fresh state differs.
    var expect: String
    /// `PromptMenu` hash of the dialog the watch showed. Required for a menu digit.
    var dialogHash: String?
    /// The machine of the snapshot the watch showed. Required, see `WatchMachineGate`.
    var machineId: String? = nil
}

nonisolated struct WatchKeyPress: Codable, Sendable, Hashable {
    var sessionId: String
    /// A Protocol v1 key name: `enter|esc|tab|ctrl-c|...`
    var key: String
    /// See `WatchInput.expect`.
    var expect: String
    /// See `WatchInput.dialogHash`. Required with `expect: waiting`.
    var dialogHash: String?
    /// See `WatchInput.machineId`.
    var machineId: String? = nil
    /// ROUND4: "stop" = the Stop button. The phone then also requires the tab to be `working`.
    /// nil = a plain quick reply. An older phone ignores it (Esc is a quick reply there anyway).
    var op: String? = nil
}

/// One recent Claude folder as the watch sees it: a name and an account label, never a path.
nonisolated struct WatchRecent: Codable, Sendable, Hashable, Identifiable {
    /// Opaque id the phone resolves to a folder. The watch sends only this back.
    var id: String
    /// The folder's last path component.
    var name: String
    /// The Claude account's label, nil when unknown (the bridge then uses its default).
    var accountLabel: String?
}

/// ROUND4 Claude shortcuts, watch -> phone. The phone gates each one against its own tree before
/// anything reaches a bridge (`ClaudeShortcutGate`), and the bridge re-checks the pane fresh.
nonisolated struct WatchClaudeOp: Codable, Sendable, Hashable {
    enum Op: String, Sendable { case exit, start, new }

    /// `exit|start|new`
    var op: String
    /// Random, 8 to 64 of `[A-Za-z0-9-]`. Dedupes a second delivery and matches `WatchClaudeDone`.
    var requestId: String
    /// exit/start: the tab and its target session as the watch showed them.
    var tabId: String? = nil
    var sessionId: String? = nil
    /// exit/start: the Claude status the watch showed (nil = no Claude there). Must still be current.
    var shown: String? = nil
    /// exit on a waiting pane: the hash of the dialog the watch showed. Esc declines it first.
    var dialogHash: String? = nil
    /// new: a `WatchRecent.id` from the snapshot. Never a path.
    var recentId: String? = nil
    /// The machine the watch showed. Required, see `WatchMachineGate`.
    var machineId: String? = nil
}

/// Phone -> watch: how a `claude.op` ended.
nonisolated struct WatchClaudeDone: Codable, Sendable, Hashable {
    var requestId: String
    var op: String
    /// new: the tab the bridge created, so the watch can open it.
    var tabId: String? = nil
    /// Short watch text, nil on success.
    var error: String? = nil
    var machineId: String? = nil
}

nonisolated struct WatchLinesRequest: Codable, Sendable, Hashable {
    var sessionId: String
    var count: Int
    var machineId: String? = nil
}

nonisolated struct WatchLines: Codable, Sendable, Hashable {
    var sessionId: String
    /// Plain text, ANSI stripped, oldest first.
    var lines: [String]
}

nonisolated struct WatchDecision: Codable, Sendable, Hashable {
    var approvalId: String
    /// Echo of `WatchApproval.actionSha256`. The phone rejects a decision whose hash differs.
    var actionSha256: String
    /// Echo of `WatchApproval.attempt`.
    var attempt: String
    var allow: Bool
    /// Echo of `WatchApproval.machineId`.
    var machineId: String? = nil
}

nonisolated struct WatchSay: Codable, Sendable, Hashable {
    var text: String
    var machineId: String? = nil
}

/// Whether a message from the watch is for the machine the phone serves the watch now. Every
/// watch -> phone action carries the machine id of the snapshot the watch showed, so a tap made
/// before a primary switch can never reach a pane (tmux ids repeat across machines) on the new one.
nonisolated enum WatchMachineGate {
    enum Verdict: Equatable, Sendable {
        case ok
        /// No machine id: an old watch build. Refused, the watch app ships with the phone app.
        case missing
        /// The phone has no machine for the watch.
        case noMachine
        /// For another machine (the primary changed since the watch showed it).
        case stale
    }

    static func check(_ sent: String?, current: WatchMachine?) -> Verdict {
        guard let sent, !sent.isEmpty else { return .missing }
        guard let current else { return .noMachine }
        return sent == current.id ? .ok : .stale
    }

    /// Watch text for a refusal. `old` is the name the watch had for the machine, when the phone knows it.
    static func text(_ v: Verdict, old: String? = nil) -> String {
        switch v {
        case .ok: ""
        case .missing: "Update Clusty on your watch. Nothing was sent."
        case .noMachine: "No machine on the watch. Pick one on your iPhone."
        case .stale: "That was for \(old ?? "another machine"), nothing was sent."
        }
    }
}

/// Quick replies on a tab. Text replies are sent as `input` with a trailing carriage return,
/// the rest as `key`. Only for tabs that run Claude and are not `waiting` (a `waiting` tab shows
/// Claude Code's own permission prompt, and answering that is tier 3, iPhone only).
nonisolated enum WatchQuickReply: String, Sendable, CaseIterable, Identifiable {
    case yes, no, `continue`, esc, ctrlC = "ctrl-c"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .yes: "yes"
        case .no: "no"
        case .continue: "continue"
        case .esc: "esc"
        case .ctrlC: "ctrl-c"
        }
    }

    /// The only `input` texts the phone forwards.
    static let allowedTexts: Set<String> = Set(allCases.compactMap(\.text))
    /// The only `key` names the phone forwards.
    static let allowedKeys: Set<String> = Set(allCases.compactMap(\.key))

    /// Text to type, or nil when this reply is a key press.
    var text: String? {
        switch self {
        case .yes: "yes\r"
        case .continue: "continue\r"
        case .no, .esc, .ctrlC: nil
        }
    }

    /// Protocol v1 key name, or nil when this reply is text.
    var key: String? {
        switch self {
        // "no" is Esc: it declines without typing into whatever has focus.
        case .no, .esc: "esc"
        case .ctrlC: "ctrl-c"
        default: nil
        }
    }
}

nonisolated enum WatchText {
    /// Strips ANSI CSI/OSC escape sequences and other control characters except tab.
    static func stripANSI(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        var it = s.unicodeScalars.makeIterator()
        while let c = it.next() {
            if c == "\u{1B}" {
                guard let n = it.next() else { break }
                if n == "[" {
                    // CSI: parameters until a final byte in 0x40...0x7E
                    while let p = it.next(), !(0x40...0x7E).contains(p.value) {}
                } else if n == "]" {
                    // OSC: until BEL or ESC \
                    while let p = it.next() {
                        if p == "\u{07}" { break }
                        if p == "\u{1B}" { _ = it.next(); break }
                    }
                }
                // Other two-byte escapes: dropped with their second byte.
                continue
            }
            if c.value < 0x20 && c != "\t" { continue }
            if c.value == 0x7F { continue }
            out.append(c)
        }
        return String(out)
    }

    static func clip(_ s: String, _ max: Int) -> String {
        s.count <= max ? s : String(s.prefix(max - 1)) + "…"
    }
}

/// The `expect` values of a quick reply. Any status other than `waiting` (working, done, idle) is
/// sent as `idle`: "Claude is not showing a prompt".
nonisolated enum WatchExpect {
    static let idle = "idle"
    static let waiting = "waiting"

    static func shown(forStatus status: String?) -> String {
        status == "waiting" ? waiting : idle
    }
}

/// What the relay hands the app for one quick reply from the watch. Forward it as `input` or `key`
/// with `requireClaude: true`, `expect`, and `dialogHash` when set.
nonisolated struct WatchQuickReplyRequest: Sendable, Hashable {
    enum Action: Sendable, Hashable {
        case text(String)
        /// A Protocol v1 key name.
        case key(String)
    }

    var sessionId: String
    var action: Action
    /// `idle` or `waiting`, the state the watch showed. Already gated by the relay.
    var expect: String
    /// 64 lowercase hex. Set for every `expect: waiting` reply (digit or Esc), nil for `idle`.
    var dialogHash: String?
    /// The machine the watch showed, already matched against the relay's machine. The app sends
    /// only if this is still the primary.
    var machineId: String
}

/// Which quick replies the phone forwards. Pure, so it is unit tested.
nonisolated enum QuickReplyGate {
    /// A numbered menu choice in a waiting pane: one digit, no Enter (Claude Code selects on the digit).
    static let menuDigits: Set<String> = Set((1...9).map(String.init))

    /// - Parameters:
    ///   - tabStatus: the relay's current status for the session's tab, nil = no Claude there.
    ///   - promptAnswers: the iPhone setting "Answer Claude prompts from watch" (default off).
    static func allowsInput(_ text: String, expect: String, tabStatus: String?, promptAnswers: Bool, dialogHash: String?,
                            customReplies: [String] = []) -> Bool {
        guard let status = tabStatus else { return false }
        switch expect {
        case WatchExpect.waiting:
            return promptAnswers && status == "waiting" && menuDigits.contains(text) && isHash(dialogHash)
        case WatchExpect.idle:
            return status != "waiting" && (WatchQuickReply.allowedTexts.contains(text) || customReplies.contains { $0 + "\r" == text })
        default:
            return false
        }
    }

    static func allowsKey(_ key: String, expect: String, tabStatus: String?, promptAnswers: Bool, dialogHash: String?) -> Bool {
        guard let status = tabStatus else { return false }
        switch expect {
        case WatchExpect.waiting: return promptAnswers && status == "waiting" && key == "esc" && isHash(dialogHash)
        case WatchExpect.idle: return status != "waiting" && WatchQuickReply.allowedKeys.contains(key)
        default: return false
        }
    }

    static func isHash(_ h: String?) -> Bool {
        guard let h, h.count == 64 else { return false }
        return h.allSatisfy { $0.isHexDigit && !$0.isUppercase }
    }
}

/// Claude Code's permission dialog as the watch sees it. A port of the bridge's `parseDialog`
/// (bridge/src/server/dialog.ts, PLAN.md "Watch answers to Claude permission prompts"), which is
/// the source of truth. Both must produce the same `hash` for the same screen. Vectors from the real
/// Claude Code 2.1.328 captures in bridge/test/fixtures/*.real.txt are pinned in the watch tests.
///
/// 1. Rows: NUL -> space, trailing whitespace stripped. width = longest row in code points.
/// 2. end = last option row `^ ([❯> ]) (\d)\. (\S.*)$`, extended over continuation rows `^ {6,}\S`.
///    The run = contiguous option/continuation rows ending at end, starting with an option row.
/// 3. q = nearest `^ Do you want to\b` row above the run, at most 3 rows up, only wrapped question
///    rows `^ (?![❯>]? *\d\.)\S` in between. None = no dialog.
/// 4. top = nearest row above q that is only `─` and exactly `width` long (the real header border
///    at column 0). None = no dialog. Any truncation marker in top...end = no dialog.
/// 5. block = rows[top...end] joined with "\n", the cursor at column 1 of option rows -> space.
///    hash = lowercase hex SHA-256 of the block (UTF-8).
/// 6. Answerable options: text exactly "Yes", "No" or "No, and tell Claude what to do differently",
///    optionally + " (esc)". Everything else is refused (always allow, switch to auto mode, ...).
nonisolated enum PromptMenu {
    struct Option: Hashable, Sendable, Identifiable {
        var number: Int
        var text: String
        var selected: Bool
        var answerable: Bool
        var id: Int { number }
    }

    struct Dialog: Equatable, Sendable {
        /// The hashed rows, cursor as shown. The watch shows all of them, no line limit.
        var rows: [String]
        var hash: String
        var options: [Option]
        /// The options the watch may offer (answerable only). Esc is always offered with `hash`.
        var answerable: [Option] { options.filter(\.answerable) }
    }

    static let maxQuestionRows = 3

    static func parseDialog(_ rawRows: [String]) -> Dialog? {
        let rows = rawRows.map(row)
        let width = rows.map { $0.unicodeScalars.count }.max() ?? 0
        guard let last = rows.lastIndex(where: { optionMatch($0) != nil }) else { return nil }
        var end = last
        while end + 1 < rows.count, isContinuation(rows[end + 1]), optionMatch(rows[end + 1]) == nil { end += 1 }
        var runStart = last
        while runStart > 0, optionMatch(rows[runStart - 1]) != nil || isContinuation(rows[runStart - 1]) { runStart -= 1 }
        while runStart <= last, optionMatch(rows[runStart]) == nil { runStart += 1 }

        var q = -1
        var i = runStart - 1
        while i >= max(0, runStart - 1 - maxQuestionRows) {
            if isQuestion(rows[i]) { q = i; break }
            if !isQuestionTail(rows[i]) { break }
            i -= 1
        }
        guard q >= 0 else { return nil }

        var top = -1
        var k = q - 1
        while k >= 0 {
            if isBorder(rows[k]), rows[k].unicodeScalars.count == width { top = k; break }
            k -= 1
        }
        guard top >= 0 else { return nil }
        if rows[top...end].contains(where: isTruncated) { return nil }

        let block = rows[top...end].map { r -> String in
            guard optionMatch(r) != nil else { return r }
            // `r.replace(/^ [❯>]/, "  ")`
            let u = Array(r.unicodeScalars)
            if u.count >= 2, u[0] == " ", u[1] == "❯" || u[1] == ">" {
                return "  " + String(String.UnicodeScalarView(u.dropFirst(2)))
            }
            return r
        }
        var options: [Option] = []
        for r in rows[runStart...end] {
            if let m = optionMatch(r) {
                options.append(Option(number: m.number, text: jsTrim(m.text), selected: m.cursor != " ", answerable: false))
            } else if !options.isEmpty {
                options[options.count - 1].text += " " + jsTrim(r)
            }
        }
        for n in options.indices { options[n].answerable = isAnswerable(options[n].text) }
        return Dialog(rows: Array(rows[top...end]), hash: sha256Hex(block.joined(separator: "\n")), options: options)
    }

    /// Step 1 for one row (idempotent). Also strips SGR/ANSI, which the bridge does before this.
    static func row(_ raw: String) -> String {
        let s = WatchText.stripANSI(raw.replacingOccurrences(of: "\u{0}", with: " "))
        var u = Array(s.unicodeScalars)
        while let l = u.last, isJSSpace(l) { u.removeLast() }
        return String(String.UnicodeScalarView(u))
    }

    static func isAnswerable(_ text: String) -> Bool {
        let base = text.hasSuffix(" (esc)") ? String(text.dropLast(6)) : text
        if text == "Yes" || text == "No" { return true }
        return base == "No, and tell Claude what to do differently"
    }

    // MARK: JS regex semantics, written out

    /// JS `\s`.
    static func isJSSpace(_ u: Unicode.Scalar) -> Bool {
        switch u.value {
        case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
        default: false
        }
    }

    /// JS `String.prototype.trim`.
    static func jsTrim(_ s: String) -> String {
        var u = Array(s.unicodeScalars)
        while let f = u.first, isJSSpace(f) { u.removeFirst() }
        while let l = u.last, isJSSpace(l) { u.removeLast() }
        return String(String.UnicodeScalarView(u))
    }

    private struct OptionMatch {
        var cursor: Unicode.Scalar
        var number: Int
        var text: String
    }

    /// `^ ([❯> ]) (\d)\. (\S.*)$` (JS `.` excludes \r, \u2028, \u2029).
    private static func optionMatch(_ r: String) -> OptionMatch? {
        let u = Array(r.unicodeScalars)
        guard u.count >= 7, u[0] == " ", u[1] == "❯" || u[1] == ">" || u[1] == " ", u[2] == " ",
              ("0"..."9").contains(u[3]), u[4] == ".", u[5] == " ", !isJSSpace(u[6]) else { return nil }
        let rest = u[6...]
        guard !rest.contains(where: { $0 == "\r" || $0 == "\n" || $0 == "\u{2028}" || $0 == "\u{2029}" }) else { return nil }
        return OptionMatch(cursor: u[1], number: Int(u[3].value - 48), text: String(String.UnicodeScalarView(rest)))
    }

    /// `^ {6,}\S`.
    private static func isContinuation(_ r: String) -> Bool {
        let u = Array(r.unicodeScalars)
        var n = 0
        while n < u.count, u[n] == " " { n += 1 }
        return n >= 6 && n < u.count && !isJSSpace(u[n])
    }

    /// `^ Do you want to\b` (ASCII word boundary).
    private static func isQuestion(_ r: String) -> Bool {
        let p = " Do you want to"
        guard r.hasPrefix(p) else { return false }
        guard let next = r.unicodeScalars.dropFirst(p.unicodeScalars.count).first else { return true }
        return !(next.isASCII && (next.properties.isAlphabetic || ("0"..."9").contains(next) || next == "_"))
    }

    /// `^ (?![❯>]? *\d\.)\S`.
    private static func isQuestionTail(_ r: String) -> Bool {
        let u = Array(r.unicodeScalars)
        guard u.count >= 2, u[0] == " ", !isJSSpace(u[1]) else { return false }
        var i = 1
        if u[i] == "❯" || u[i] == ">" { i += 1 }
        while i < u.count, u[i] == " " { i += 1 }
        let optionLike = i + 1 < u.count && ("0"..."9").contains(u[i]) && u[i + 1] == "."
        return !optionLike
    }

    /// `^─+$`.
    private static func isBorder(_ r: String) -> Bool {
        !r.isEmpty && r.unicodeScalars.allSatisfy { $0 == "─" }
    }

    /// `… \+\d+ lines|ctrl\+o to expand|…\)?$`.
    private static func isTruncated(_ r: String) -> Bool {
        if r.hasSuffix("…") || r.hasSuffix("…)") || r.contains("ctrl+o to expand") { return true }
        var rest = Substring(r)
        while let range = rest.range(of: "… +") {
            var tail = rest[range.upperBound...]
            let digits = tail.prefix { $0.isASCII && $0.isNumber }
            tail = tail.dropFirst(digits.count)
            if !digits.isEmpty, tail.hasPrefix(" lines") { return true }
            rest = rest[range.upperBound...]
        }
        return false
    }

    static func sha256Hex(_ s: String) -> String {
        SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
