import AVFoundation
import Foundation
import WatchConnectivity

// Phone side of the watch link. The watch never talks to the Mac. It talks to this relay over
// WatchConnectivity, and the phone app forwards to the bridge on its own authenticated socket.
// See README.md in this folder for the wiring.

// MARK: - What the app hands in

/// A tab group as the relay needs it. The app's `TabGroup` already matches field for field,
/// so `extension TabGroup: WatchRelayGroup {}` is enough.
nonisolated protocol WatchRelayGroup {
    var id: String { get }
    var name: String { get }
    /// `#rrggbb`
    var color: String { get }
    /// The group this one is nested in, nil = top-level.
    var parentId: String? { get }
}

/// A tab as the relay needs it. The app adds the three `watch*` properties in a small extension.
nonisolated protocol WatchRelayTab {
    var id: String { get }
    var title: String { get }
    var groupId: String? { get }
    /// The session quick replies and last lines target: the tab's Claude session (in a split tab the
    /// pane whose own Claude status is set), NOT simply the first pane. Must be the same session
    /// `watchStatus` describes, or a quick reply could land in a plain shell pane.
    var watchSessionId: String? { get }
    /// That session's own `working|idle|done|waiting|error`, nil when no Claude runs in the tab.
    var watchStatus: String? { get }
    var watchDetail: String? { get }
    /// The ssh badge: the machine this tab runs ssh to (a bridge config label), nil when local.
    var watchRemoteMachine: String? { get }
    /// ROUND4 recents: the Claude pane's working directory, nil when the tab runs no Claude.
    var watchClaudeCwd: String? { get }
    /// ROUND8 B: the agent badge text ("Codex · gpt-6.2-sol"), nil when no agent CLI runs in the tab.
    var watchAgent: String? { get }
    /// The Claude pane's account registry id and label (never an email), nil when unknown.
    var watchClaudeAccountId: String? { get }
    var watchClaudeAccountLabel: String? { get }
}

extension WatchRelayTab {
    var watchRemoteMachine: String? { nil }
    var watchClaudeCwd: String? { nil }
    var watchAgent: String? { nil }
    var watchClaudeAccountId: String? { nil }
    var watchClaudeAccountLabel: String? { nil }
}

/// The relay's public API. The app holds a `WatchRelaying` so a fake can stand in for tests.
@MainActor
protocol WatchRelaying: AnyObject {
    // Watch -> app. Set these once, before `activate()`.
    // Every callback carries the machine id the watch showed, already matched against `setMachine`.
    // The app acts only when that machine is still the primary, and only on that machine's bridge.
    /// Text the user said (transcribed on this phone) or dictated on the watch.
    /// Wire to `agent.say {text, source:"watch"}`.
    var onUtterance: ((_ text: String, _ machineId: String) -> Void)? { get set }
    /// Approve or deny tapped on the watch. Already checked by the relay: a pending approval the app
    /// forwarded, tier <= 2, rendered in full on the watch, unexpired, sent less than 60 s ago, and
    /// the watch echoed the SHA-256 of exactly the `actionBytes` the app passed to `forwardApproval`.
    /// The app signs those same stored bytes with the watch approval key (`key: "watch"`).
    var onApprovalDecision: ((_ approvalId: String, _ allow: Bool, _ machineId: String) -> Void)? { get set }
    /// A quick reply from the watch, already gated by `QuickReplyGate` against the current tree:
    /// `expect` "idle" allows "yes\r" / "continue\r" / esc / ctrl-c into a Claude pane that is not
    /// waiting. `expect` "waiting" (only while `allowPromptAnswers`) allows one menu digit or esc,
    /// both with a `dialogHash` (bridge spec, see `PromptMenu`). Forward as `input {sessionId, text, requireClaude: true, expect, dialogHash?}`
    /// or `key {sessionId, key, requireClaude: true, expect, dialogHash?}`. On an error call
    /// `quickReplyFailed(sessionId:code:)`.
    var onQuickReply: ((WatchQuickReplyRequest) -> Void)? { get set }
    /// iPhone setting "Answer Claude prompts from watch", default false. While false the watch shows
    /// waiting panes read-only and the relay refuses every `expect: waiting` reply. Setting it
    /// pushes the watch context.
    var allowPromptAnswers: Bool { get set }
    /// His own quick replies. Only these texts (plus the built-in ones) are forwarded from the watch.
    var customReplies: [String] { get set }
    var linesProvider: ((_ sessionId: String, _ count: Int, _ machineId: String) async throws -> [String])? { get set }
    /// The watch user tapped "Open on iPhone" on an approval the watch cannot decide (tier 3, or
    /// too long to show). Post the "approve on iPhone" notification for this id.
    var onNeedsPhone: ((_ approvalId: String, _ machineId: String) -> Void)? { get set }
    /// ROUND4: Exit Claude, Start Claude or New Claude from the watch, already gated by
    /// `ClaudeShortcutGate` against the current tree (machine, tab, pane, the status the watch showed,
    /// a known recent id). Run it with `shortcut.run(...)` on `shortcut.machineId`'s bridge only while
    /// that is still the primary, then call `claudeShortcutDone`. While nil the relay refuses every
    /// `claude.op` ("Update Clusty on your iPhone").
    var onClaudeShortcut: ((WatchClaudeShortcut) -> Void)? { get set }
    /// Any message or clip from the watch. The app connects from the background on it.
    var onActivity: (() -> Void)? { get set }

    /// Activates WatchConnectivity. Call once at launch (the watch can wake the app in background).
    func activate()

    // App -> watch.
    /// The machine the watch follows (the phone's primary), nil for none. Call at launch and whenever
    /// the primary or its label changes. A different id drops every forwarded approval (retired for
    /// good), clears the tabs and the agent state, and pushes a fresh context. Call it before the
    /// `updateTree` with the new machine's tree.
    func setMachine(_ machine: WatchMachine?)
    /// Call on every `tree` push and whenever the bridge socket goes up or down.
    func updateTree(groups: [any WatchRelayGroup], tabs: [any WatchRelayTab], bridgeOnline: Bool)
    /// The primary machine's last used Claude account and its 5-hour window, nil for none (ROUND3).
    /// Call after `setMachine` (a new machine clears it) and whenever its usage or the account changes.
    func updateUsage(_ usage: WatchUsage?)
    /// Server health from the machine that reports it, nil for none. Survives a machine switch.
    func updateHealth(_ health: WatchHealth?)
    /// `agent.msg` from the bridge.
    func forwardAgentMessage(text: String, speak: Bool)
    /// `agent.status` from the bridge.
    func forwardAgentStatus(state: String, detail: String?)
    /// `agent.approval` from the bridge (Approvals v1). `actionBytes` = decoded `actionBytesB64`,
    /// the exact bytes the signature covers. The watch card renders the args from these bytes, not
    /// from `summary`. A second call with the same id but different bytes cancels the approval for
    /// good, and an id that was already decided, resolved or cancelled is never accepted again.
    func forwardApproval(approvalId: String, summary: String, tool: String?, actionBytes: Data,
                         tier: Int, warnings: [String], expiresAt: Date?)
    /// Decided (also the success of a watch decision), `agent.approval.cancel`, or expired.
    /// Removes the card from the watch, which then confirms a watch decision with a haptic.
    func resolveApproval(approvalId: String)
    /// A watch decision could not be signed or sent (phone locked out, socket down, bridge refused).
    /// The watch shows the error, and the card comes back (new attempt) if not yet expired.
    func approvalFailed(approvalId: String, error: String)
    /// The bridge acknowledged a decision that came from the watch. The only call that makes the
    /// watch play its success haptic. Retires the id like `resolveApproval`.
    func approvalDelivered(approvalId: String)
    /// A quick reply from the watch was refused (`E_TARGET_CHANGED` when the pane is no longer
    /// Claude, or any other error code). Shows a short message on the watch.
    func quickReplyFailed(sessionId: String, code: String)
    /// ROUND4: how an `onClaudeShortcut` ended. `tabId` = the created tab (New Claude), `error` = the
    /// bridge's code or message (nil on success). The watch opens the new tab or shows the error.
    func claudeShortcutDone(requestId: String, tabId: String?, error: String?)
    /// ROUND4: the app's own recent Claude folders for the primary machine (newest first), nil to let
    /// the relay derive them from the tree (the folders of Claude panes). Call after `setMachine`.
    func updateRecents(_ folders: [WatchRecentFolder]?)
}

// MARK: - Relay

@MainActor
final class WatchRelay: NSObject, WatchRelaying {
    var onUtterance: ((String, String) -> Void)?
    var onApprovalDecision: ((String, Bool, String) -> Void)?
    var onQuickReply: ((WatchQuickReplyRequest) -> Void)?
    var allowPromptAnswers = false {
        didSet {
            guard allowPromptAnswers != oldValue else { return }
            snapshot.allowPromptAnswers = allowPromptAnswers
            snapshot.updatedAt = Date()
            scheduleContext()
        }
    }
    var customReplies: [String] = [] {
        didSet {
            guard customReplies != oldValue else { return }
            snapshot.replies = customReplies
            snapshot.updatedAt = Date()
            scheduleContext()
        }
    }
    var linesProvider: ((String, Int, String) async throws -> [String])?
    var onNeedsPhone: ((String, String) -> Void)?
    var onClaudeShortcut: ((WatchClaudeShortcut) -> Void)?
    var onActivity: (() -> Void)?

    /// True while the watch app is in the foreground and reachable for `sendMessage`.
    private(set) var isReachable = false

    private let session: WCSession?
    private let transcriber: any WatchSpeechTranscribing

    private var snapshot = WatchSnapshot.empty
    private var agent = WatchAgentStatus(state: "idle", detail: nil)
    /// Every approval rule (hash, attempt, expiry, retire) lives in this pure struct.
    private var book = WatchApprovalBook()
    private var lastCounts: WatchCounts?
    private var contextDirty = false
    private var contextTask: Task<Void, Never>?
    /// Clip ids already handled. The watch may deliver one clip twice (inline, then by file).
    private var seenClips: [String] = []
    private var clipsInFlight: Set<String> = []
    /// Names of machines the watch followed, for "That was for <old machine>". Bounded.
    private var machineNames: [String: String] = [:]
    /// Recent Claude folders of the machine the watch follows (ROUND4).
    private var recents = WatchRecentsBook()
    /// `claude.op` request ids handed to the app and not yet done: the pane (exit/start) or recent (new).
    private var opsInFlight: [String: (op: WatchClaudeOp.Op, sessionId: String?, recentId: String?)] = [:]
    /// Request ids already seen. A second delivery is acknowledged and never run twice. Bounded.
    private var seenOps: [String] = []

    init(transcriber: any WatchSpeechTranscribing = VoiceTranscriber()) {
        self.session = WCSession.isSupported() ? WCSession.default : nil
        self.transcriber = transcriber
        super.init()
    }

    func activate() {
        guard let session, session.delegate == nil || session.delegate === self else { return }
        session.delegate = self
        if session.activationState != .activated { session.activate() }
    }

    // MARK: App -> watch

    func setMachine(_ machine: WatchMachine?) {
        let next = machine.map { WatchMachine(id: $0.id, name: WatchText.clip($0.name, 40)) }
        guard next != snapshot.machine else { return }
        if let next {
            if machineNames.count > 20 { machineNames = [:] }
            machineNames[next.id] = next.name
        }
        if next?.id != snapshot.machine?.id {
            // Another machine (or none): nothing the watch showed for the old one may be acted on.
            for id in book.clearAll() {
                deliver(.approvalDone, WatchApprovalDone(approvalId: id, delivered: false), queueIfUnreachable: true)
            }
            agent = WatchAgentStatus(state: "idle", detail: nil, machineId: next?.id)
            // Recent folders are per machine, and a running shortcut's outcome is the old machine's.
            recents.reset()
            opsInFlight = [:]
            snapshot = WatchSnapshot(groups: [], tabs: [], bridgeOnline: false, allowPromptAnswers: allowPromptAnswers,
                                     updatedAt: Date(), machine: next, recents: next == nil ? nil : [], replies: customReplies,
                                     health: snapshot.health)
            pushCountsIfChanged()
        } else {
            // Same machine, new label. Armed cards are relabelled too (the context carries them).
            snapshot.machine = next
            snapshot.updatedAt = Date()
            if let next { book.relabel(next) }
        }
        scheduleContext()
    }

    func updateTree(groups: [any WatchRelayGroup], tabs: [any WatchRelayTab], bridgeOnline: Bool) {
        // Recent folders from the tree: every Claude pane with a folder, in tab order.
        if snapshot.machine != nil {
            recents.observe(tabs.compactMap { t in
                guard t.watchStatus != nil, let sid = t.watchSessionId, let cwd = t.watchClaudeCwd else { return nil }
                return WatchRecentsBook.Pane(sessionId: sid, cwd: cwd, accountId: t.watchClaudeAccountId,
                                             accountLabel: t.watchClaudeAccountLabel, groupId: t.groupId)
            }, now: Date())
        }
        let next = WatchSnapshot(
            groups: groups.map { WatchGroup(id: $0.id, name: WatchText.clip($0.name, 40), color: $0.color, parentId: $0.parentId) },
            tabs: tabs.map {
                WatchTab(
                    id: $0.id,
                    title: WatchText.clip($0.title, 60),
                    groupId: $0.groupId,
                    sessionId: $0.watchSessionId,
                    status: $0.watchStatus,
                    detail: $0.watchDetail.map { WatchText.clip($0, 140) },
                    remoteMachine: $0.watchRemoteMachine.map { WatchText.clip($0, 40) },
                    agent: $0.watchAgent.map { WatchText.clip($0, 40) }
                )
            },
            bridgeOnline: bridgeOnline,
            allowPromptAnswers: allowPromptAnswers,
            updatedAt: Date(),
            machine: snapshot.machine,
            usage: snapshot.usage,
            recents: snapshot.machine == nil ? nil : recents.forWatch,
            replies: customReplies,
            health: snapshot.health
        )
        var unchanged = next
        unchanged.updatedAt = snapshot.updatedAt
        guard unchanged != snapshot else { return }
        snapshot = next
        scheduleContext()
        pushCountsIfChanged()
    }

    func forwardAgentMessage(text: String, speak: Bool) {
        let msg = WatchAgentMsg(id: UUID().uuidString, text: text, speak: speak, machineId: snapshot.machine?.id)
        // Queued when the watch is not reachable, so a reply is never lost. The watch only
        // speaks replies younger than a minute.
        deliver(.agentMsg, msg, queueIfUnreachable: true)
    }

    func forwardAgentStatus(state: String, detail: String?) {
        agent = WatchAgentStatus(state: state, detail: detail, machineId: snapshot.machine?.id)
        deliver(.agentStatus, agent, queueIfUnreachable: false)
        scheduleContext()
    }

    func forwardApproval(approvalId: String, summary: String, tool: String?, actionBytes: Data,
                         tier: Int, warnings: [String], expiresAt: Date?) {
        // No machine for the watch: nothing to sign it with, nothing to show.
        guard let machine = snapshot.machine else { return }
        let tabs = snapshot.tabs
        let result = book.forward(
            approvalId: approvalId, summary: summary, tool: tool, actionBytes: actionBytes,
            tier: tier, warnings: warnings, expiresAt: expiresAt, machine: machine
        ) { sid, tid in tabs.first { ($0.sessionId != nil && $0.sessionId == sid) || $0.id == tid } }
        switch result {
        case .armed(let approval):
            deliver(.approval, approval, queueIfUnreachable: false)
        case .cancelled:
            deliver(.approvalDone, WatchApprovalDone(approvalId: approvalId, delivered: false), queueIfUnreachable: true)
        case .ignored:
            return
        }
        scheduleContext()
    }

    func resolveApproval(approvalId: String) {
        guard book.resolve(approvalId) else { return }
        deliver(.approvalDone, WatchApprovalDone(approvalId: approvalId, delivered: false), queueIfUnreachable: true)
        scheduleContext()
    }

    func quickReplyFailed(sessionId: String, code: String) {
        deliver(.notice, WatchNotice(text: Self.friendly(code), sessionId: sessionId), queueIfUnreachable: false)
    }

    func claudeShortcutDone(requestId: String, tabId: String?, error: String?) {
        // Unknown or from before a machine switch: the watch dropped it already.
        guard let op = opsInFlight.removeValue(forKey: requestId), let machine = snapshot.machine else { return }
        if error == nil, let rid = op.recentId {
            recents.used(rid, now: Date())
            pushRecents()
        }
        deliver(.claudeDone, WatchClaudeDone(requestId: requestId, op: op.op.rawValue,
                                             tabId: error == nil ? tabId : nil, error: error.map(Self.friendly),
                                             machineId: machine.id), queueIfUnreachable: true)
    }

    func updateRecents(_ folders: [WatchRecentFolder]?) {
        guard snapshot.machine != nil else { return }
        recents.appList = folders
        pushRecents()
    }

    private func pushRecents() {
        let list = recents.forWatch
        guard list != snapshot.recents else { return }
        snapshot.recents = list
        snapshot.updatedAt = Date()
        scheduleContext()
    }

    /// Bridge error codes (or messages starting with one) as short watch text.
    nonisolated static func friendly(_ code: String) -> String {
        let table: [(String, String)] = [
            ("E_TARGET_CHANGED", "That tab changed. Look again before answering."),
            ("E_PROMPT_ANSWERS_OFF", "Watch answers are off. Turn them on in Clusty on your iPhone."),
            ("E_DIALOG_HASH", "The prompt changed. Look again before answering."),
            ("E_OPTION_REFUSED", "That option needs your iPhone."),
            ("E_BAD_KEY", "That key isn't allowed from the watch."),
            ("E_EXPECT_REQUIRED", "Update Clusty on your iPhone."),
            ("E_ALREADY_CLAUDE", "Claude is already running there."),
            ("E_DIALOG_HASH_REQUIRED", "Update Clusty on your iPhone."),
            // tab.create with Claude can outlast the request: the tab may still show up.
            ("E_TIMEOUT", "No answer from your computer yet. Claude may still be starting."),
        ]
        let c = code.trimmingCharacters(in: .whitespaces)
        if let hit = table.first(where: { c.hasPrefix($0.0) }) { return hit.1 }
        return "Couldn't send: \(WatchText.clip(c, 60))"
    }

    func approvalDelivered(approvalId: String) {
        guard book.inFlight[approvalId] != nil, book.resolve(approvalId) else { return }
        deliver(.approvalDone, WatchApprovalDone(approvalId: approvalId, delivered: true), queueIfUnreachable: true)
        scheduleContext()
    }

    func approvalFailed(approvalId: String, error: String) {
        guard book.inFlight[approvalId] != nil else { return }
        deliver(.approvalResult, WatchApprovalResult(approvalId: approvalId, error: WatchText.clip(error, 160)),
                queueIfUnreachable: true)
        // Re-armed with a new attempt, so the card on the watch is replaced.
        if let rearmed = book.fail(approvalId) {
            deliver(.approval, rearmed, queueIfUnreachable: false)
        }
        scheduleContext()
    }

    // MARK: Sending

    private var canTalk: Bool {
        guard let session, session.activationState == .activated else { return false }
        return session.isPaired && session.isWatchAppInstalled
    }

    private func deliver<T: Encodable>(_ kind: WatchKind, _ value: T, queueIfUnreachable: Bool) {
        guard canTalk, let session, let payload = WatchWire.pack(kind, value) else { return }
        if session.isReachable {
            session.sendMessage(payload, replyHandler: nil) { [weak self] _ in
                // Reachability dropped mid-send. Queue the ones that must arrive.
                guard queueIfUnreachable else { return }
                Task { @MainActor in self?.queue(payload) }
            }
        } else if queueIfUnreachable {
            session.transferUserInfo(payload)
        }
    }

    private func queue(_ payload: [String: Any]) {
        guard canTalk, let session else { return }
        session.transferUserInfo(payload)
    }

    private var currentContext: WatchContext {
        WatchContext(snapshot: snapshot, agent: agent, approvals: book.live())
    }

    /// Coalesces context updates to at most one per second.
    private func scheduleContext() {
        contextDirty = true
        guard contextTask == nil else { return }
        contextTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            guard let self else { return }
            self.contextTask = nil
            self.flushContext()
        }
    }

    private func flushContext() {
        guard contextDirty, canTalk, let session, let payload = WatchWire.pack(.context, currentContext) else { return }
        contextDirty = false
        try? session.updateApplicationContext(payload)
    }

    func updateUsage(_ usage: WatchUsage?) {
        let next = usage.map { WatchUsage(accountLabel: WatchText.clip($0.accountLabel, 30), pct: $0.pct, resetsAt: $0.resetsAt, updatedAt: $0.updatedAt) }
        guard next != snapshot.usage else { return }
        snapshot.usage = next
        snapshot.updatedAt = Date()
        scheduleContext()
        pushCountsIfChanged()
    }

    func updateHealth(_ health: WatchHealth?) {
        let next = health.map { h in
            WatchHealth(ok: h.ok, broken: h.broken.prefix(6).map { WatchText.clip($0, 30) },
                        problems: h.problems.prefix(WatchHealth.maxProblems).map {
                            WatchHealthProblem(service: WatchText.clip($0.service, 30), check: WatchText.clip($0.check, 40), detail: $0.detail.map { WatchText.clip($0, 80) })
                        },
                        checkedAt: h.checkedAt, machine: WatchText.clip(h.machine, 40))
        }
        guard next != snapshot.health else { return }
        snapshot.health = next
        snapshot.updatedAt = Date()
        scheduleContext()
        pushCountsIfChanged()
    }

    /// Wakes the watch to refresh its widget, within the system's daily complication budget.
    private func pushCountsIfChanged() {
        let counts = snapshot.counts
        let usageSame = counts.usage.map { !$0.differsNotably(from: lastCounts?.usage) } ?? (lastCounts?.usage == nil)
        // Only a change the complication shows: green or not, and which apps.
        let healthSame = counts.health?.ok == lastCounts?.health?.ok && counts.health?.broken == lastCounts?.health?.broken
        if let last = lastCounts, last.waiting == counts.waiting, last.working == counts.working, last.total == counts.total, usageSame, healthSame {
            return
        }
        lastCounts = counts
        guard canTalk, let session, let payload = WatchWire.pack(.counts, counts) else { return }
        if session.isComplicationEnabled, session.remainingComplicationUserInfoTransfers > 0 {
            session.transferCurrentComplicationUserInfo(payload)
        }
    }

    // MARK: Receiving

    fileprivate func handle(_ incoming: Incoming, reply: Reply?) {
        onActivity?()
        switch incoming {
        case .hello:
            reply?.send(WatchWire.pack(.context, currentContext) ?? [:])
            contextDirty = true
            flushContext()
        case .input(let x):
            guard let machineId = admit(x.machineId, reply: reply, sessionId: x.sessionId) else { return }
            // Gated against the relay's own tree, then re-checked fresh by the bridge (`expect`,
            // and `dialogHash` against the dialog on screen).
            guard QuickReplyGate.allowsInput(x.text, expect: x.expect, tabStatus: tabStatus(x.sessionId),
                                             promptAnswers: allowPromptAnswers, dialogHash: x.dialogHash,
                                             customReplies: customReplies) else {
                reply?.fail("not allowed"); return
            }
            reply?.ack()
            onQuickReply?(WatchQuickReplyRequest(sessionId: x.sessionId, action: .text(x.text), expect: x.expect,
                                                 dialogHash: x.expect == WatchExpect.waiting ? x.dialogHash : nil,
                                                 machineId: machineId))
        case .key(let x):
            guard let machineId = admit(x.machineId, reply: reply, sessionId: x.sessionId) else { return }
            guard QuickReplyGate.allowsKey(x.key, expect: x.expect, tabStatus: tabStatus(x.sessionId),
                                           promptAnswers: allowPromptAnswers, dialogHash: x.dialogHash) else {
                reply?.fail("not allowed"); return
            }
            // ROUND4 Stop: Esc only while that pane's Claude is working now. Any other op is refused.
            if let op = x.op {
                guard op == "stop", ClaudeShortcutGate.allowsStop(key: x.key, expect: x.expect, tabStatus: tabStatus(x.sessionId)) else {
                    let text = op == "stop" ? "Claude isn't working there anymore. Nothing was sent." : ClaudeShortcutRefusal.unknownOp.text
                    if let reply { reply.fail(text) } else {
                        deliver(.notice, WatchNotice(text: text, sessionId: x.sessionId), queueIfUnreachable: false)
                    }
                    return
                }
            }
            reply?.ack()
            onQuickReply?(WatchQuickReplyRequest(sessionId: x.sessionId, action: .key(x.key), expect: x.expect,
                                                 dialogHash: x.expect == WatchExpect.waiting ? x.dialogHash : nil,
                                                 machineId: machineId))
        case .say(let x, let fresh):
            guard let machineId = admit(x.machineId, reply: reply, about: "yap") else { return }
            let text = x.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard fresh, !text.isEmpty, text.utf8.count <= WatchWire.Limits.textBytes else {
                reply?.fail("dropped"); return
            }
            reply?.ack()
            onUtterance?(text, machineId)
        case .decision(let x, let fresh):
            guard let machineId = admit(x.machineId, reply: reply) else { return }
            // Hash, attempt nonce, expiry and freshness are checked by the book.
            guard book.decide(x, fresh: fresh) else {
                reply?.fail("stale or unknown approval"); return
            }
            reply?.ack()
            // In flight now: `resolveApproval` (success) or `approvalFailed` (re-armed) settles it.
            scheduleContext()
            onApprovalDecision?(x.approvalId, x.allow, machineId)
        case .needsPhone(let x):
            guard let machineId = admit(x.machineId, reply: reply) else { return }
            reply?.ack()
            if book.isPending(x.approvalId) { onNeedsPhone?(x.approvalId, machineId) }
        case .lines(let x):
            // A refused lines request gets an error reply, no notice (the watch polls them).
            let verdict = WatchMachineGate.check(x.machineId, current: snapshot.machine)
            guard verdict == .ok, let machineId = x.machineId else {
                reply?.fail(WatchMachineGate.text(verdict, old: x.machineId.flatMap { machineNames[$0] })); return
            }
            Task { await self.answerLines(x, machineId: machineId, reply: reply) }
        case .audio(let clipId, let fileURL, let sentFor):
            // A second copy of a clip already handled (inline, then by file): dropped silently, before
            // the machine gate, so it is never refused with a false "nothing was sent".
            if seenClips.contains(clipId) {
                reply?.ack()
                if !clipsInFlight.contains(clipId) { try? FileManager.default.removeItem(at: fileURL) }
                return
            }
            let verdict = WatchMachineGate.check(sentFor, current: snapshot.machine)
            guard verdict == .ok, let machineId = sentFor else {
                let text = WatchMachineGate.text(verdict, old: sentFor.flatMap { machineNames[$0] })
                reply?.fail(text)
                // Seen: a late duplicate is never transcribed after a switch back (A, B, A).
                markSeen(clipId)
                try? FileManager.default.removeItem(at: fileURL)
                deliver(.heard, WatchHeard(clipId: clipId, text: "", error: text, machineId: sentFor), queueIfUnreachable: true)
                return
            }
            reply?.ack()
            Task { await self.transcribe(clipId: clipId, fileURL: fileURL, machineId: machineId) }
        case .claudeOp(let x, let fresh):
            handleClaudeOp(x, fresh: fresh, reply: reply)
        case .unknown:
            reply?.fail("unknown message")
        }
    }

    /// ROUND4 Exit Claude, Start Claude, New Claude. Machine first (same notice as every other action),
    /// then age, duplicates, one at a time per pane, then `ClaudeShortcutGate` against the current tree.
    private func handleClaudeOp(_ x: WatchClaudeOp, fresh: Bool, reply: Reply?) {
        func refuse(_ text: String) {
            if let reply { reply.fail(text); return }
            deliver(.claudeDone, WatchClaudeDone(requestId: x.requestId, op: x.op, error: text, machineId: x.machineId),
                    queueIfUnreachable: false)
        }
        guard admit(x.machineId, reply: reply, sessionId: x.sessionId) != nil else { return }
        // Changes the Mac: a late delivery never acts on a screen the user no longer sees.
        guard fresh else { refuse("Too late, nothing was sent."); return }
        guard ClaudeShortcutGate.isRequestId(x.requestId) else { refuse(ClaudeShortcutRefusal.badRequest.text); return }
        guard !seenOps.contains(x.requestId) else { reply?.ack(); return }
        guard let onClaudeShortcut else { refuse(ClaudeShortcutRefusal.unknownOp.text); return }
        let busy = opsInFlight.values.contains { op in
            x.op == WatchClaudeOp.Op.new.rawValue ? op.op == .new : (op.sessionId != nil && op.sessionId == x.sessionId)
        }
        guard !busy else { refuse(ClaudeShortcutRefusal.busy.text); return }
        switch ClaudeShortcutGate.plan(x, current: snapshot.machine, bridgeOnline: snapshot.bridgeOnline, tabs: snapshot.tabs,
                                       groups: snapshot.groups, promptAnswers: allowPromptAnswers, recents: recents.current) {
        case .failure(let r):
            refuse(r.text)
        case .success(let shortcut):
            seenOps.append(x.requestId)
            if seenOps.count > 50 { seenOps.removeFirst(seenOps.count - 50) }
            opsInFlight[x.requestId] = (shortcut.op, shortcut.sessionId, shortcut.recentId)
            reply?.ack()
            onClaudeShortcut(shortcut)
        }
    }

    /// The machine id when the message is for the machine the watch follows now. Otherwise refuses it:
    /// an error reply when the watch waits for one, else a notice, and returns nil.
    private func admit(_ machineId: String?, reply: Reply?, sessionId: String? = nil, about: String? = nil) -> String? {
        let verdict = WatchMachineGate.check(machineId, current: snapshot.machine)
        if verdict == .ok { return machineId }
        let text = WatchMachineGate.text(verdict, old: machineId.flatMap { machineNames[$0] })
        if let reply {
            reply.fail(text)
        } else {
            deliver(.notice, WatchNotice(text: text, sessionId: sessionId, about: about), queueIfUnreachable: false)
        }
        return nil
    }

    /// Claude status of the tab whose target session this is, nil when unknown or not Claude.
    private func tabStatus(_ sessionId: String) -> String? {
        snapshot.tabs.first { $0.sessionId == sessionId }?.status
    }

    private func answerLines(_ req: WatchLinesRequest, machineId: String, reply: Reply?) async {
        // Up to `maxRows`: the provider returns the bottom rows, so a waiting pane needs the whole
        // screen for the dialog's header border to be included.
        let count = min(max(req.count, 1), WatchWire.Limits.maxRows)
        var lines: [String] = []
        if let linesProvider {
            lines = (try? await linesProvider(req.sessionId, count, machineId)) ?? []
        }
        let clean = lines.suffix(count * 2)
            .map { WatchText.clip(PromptMenu.row($0), WatchWire.Limits.rowChars) }
        // Drop trailing blank lines, keep the last `count`.
        var trimmed = Array(clean)
        while let last = trimmed.last, last.isEmpty { trimmed.removeLast() }
        var rows = Array(trimmed.suffix(count))
        // Stay well inside a WatchConnectivity reply: drop from the top (the dialog sits at the bottom).
        var bytes = rows.reduce(0) { $0 + $1.utf8.count + 1 }
        while bytes > WatchWire.Limits.linesBytes, !rows.isEmpty { bytes -= rows.removeFirst().utf8.count + 1 }
        // The primary changed while the screen was read: these rows are another machine's.
        guard snapshot.machine?.id == machineId else { reply?.fail("machine changed"); return }
        let payload = WatchLines(sessionId: req.sessionId, lines: rows)
        reply?.send(WatchWire.pack(.lines, payload) ?? [:])
    }

    private func transcribe(clipId: String, fileURL: URL, machineId: String) async {
        // A duplicate shares the same path (inline first, then by file). While the first delivery
        // is still transcribing it owns the file, afterwards the late copy is just deleted.
        guard !seenClips.contains(clipId) else {
            if !clipsInFlight.contains(clipId) { try? FileManager.default.removeItem(at: fileURL) }
            return
        }
        clipsInFlight.insert(clipId)
        defer {
            clipsInFlight.remove(clipId)
            try? FileManager.default.removeItem(at: fileURL)
        }
        markSeen(clipId)
        guard Self.clipIsAcceptable(fileURL) else {
            deliver(.heard, WatchHeard(clipId: clipId, text: "", error: "Clip too long", machineId: machineId), queueIfUnreachable: true)
            return
        }

        let hints = snapshot.tabs.map(\.title) + snapshot.groups.map(\.name)
        do {
            let text = try await transcriber.transcribe(fileURL: fileURL, hints: hints)
            // The primary changed while transcribing: never hand the words to the new machine.
            guard snapshot.machine?.id == machineId else {
                deliver(.heard, WatchHeard(clipId: clipId, text: "", error: WatchMachineGate.text(.stale, old: machineNames[machineId]),
                                           machineId: machineId), queueIfUnreachable: true)
                return
            }
            deliver(.heard, WatchHeard(clipId: clipId, text: text, error: nil, machineId: machineId), queueIfUnreachable: true)
            if !text.isEmpty { onUtterance?(text, machineId) }
        } catch {
            deliver(.heard, WatchHeard(clipId: clipId, text: "", error: error.localizedDescription, machineId: machineId),
                    queueIfUnreachable: true)
        }
    }

    private func markSeen(_ clipId: String) {
        guard !seenClips.contains(clipId) else { return }
        seenClips.append(clipId)
        if seenClips.count > 50 { seenClips.removeFirst(seenClips.count - 50) }
    }

    // MARK: Decoding (off the main actor, before the hop)

    fileprivate nonisolated static func decode(_ dict: [String: Any]) -> Incoming {
        let fresh = WatchWire.isFresh(dict)
        switch WatchWire.kind(of: dict) {
        case .hello: return .hello
        case .input: return WatchWire.unpack(WatchInput.self, from: dict).map(Incoming.input) ?? .unknown
        case .key: return WatchWire.unpack(WatchKeyPress.self, from: dict).map(Incoming.key) ?? .unknown
        case .say: return WatchWire.unpack(WatchSay.self, from: dict).map { .say($0, fresh: fresh) } ?? .unknown
        case .approve: return WatchWire.unpack(WatchDecision.self, from: dict).map { .decision($0, fresh: fresh) } ?? .unknown
        case .needsPhone: return WatchWire.unpack(WatchApprovalDone.self, from: dict).map(Incoming.needsPhone) ?? .unknown
        case .lines: return WatchWire.unpack(WatchLinesRequest.self, from: dict).map(Incoming.lines) ?? .unknown
        case .claudeOp:
            return WatchWire.unpack(WatchClaudeOp.self, from: dict)
                .map { .claudeOp($0, fresh: WatchWire.isFresh(dict, maxAge: WatchWire.Limits.opMaxAge)) } ?? .unknown
        case .audio:
            // A clip queued while the phone was away is not run late: the watch gave up on it.
            guard fresh, let id = (dict[WatchWire.Key.id] as? String).flatMap(sanitizedClipId),
                  let data = dict[WatchWire.Key.audio] as? Data, data.count <= WatchWire.Limits.inlineAudioBytes
            else { return .unknown }
            let url = clipURL(id: id)
            // A clip with this id is already here (or being transcribed). Keep the first copy.
            let machine = dict[WatchWire.Key.machine] as? String
            if FileManager.default.fileExists(atPath: url.path) { return .audio(clipId: id, fileURL: url, machineId: machine) }
            guard (try? data.write(to: url, options: .atomic)) != nil else { return .unknown }
            return .audio(clipId: id, fileURL: url, machineId: machine)
        default: return .unknown
        }
    }

    /// Letters, digits and dashes only, 8 to 64 characters (the watch sends UUIDs). nil otherwise.
    fileprivate nonisolated static func sanitizedClipId(_ raw: String) -> String? {
        guard (8...64).contains(raw.count), raw.allSatisfy({ ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "-" }) else {
            return nil
        }
        return raw
    }

    fileprivate nonisolated static func clipURL(id: String) -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("watch-clip-\(id).m4a")
    }

    /// At most `Limits.clipBytes` on disk and `Limits.clipSeconds` long.
    private nonisolated static func clipIsAcceptable(_ url: URL) -> Bool {
        guard let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
              size > 0, size <= WatchWire.Limits.clipBytes,
              let file = try? AVAudioFile(forReading: url) else { return false }
        let seconds = Double(file.length) / file.processingFormat.sampleRate
        return seconds <= WatchWire.Limits.clipSeconds
    }
}

// MARK: - WCSessionDelegate

extension WatchRelay: WCSessionDelegate {
    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?) {
        let reachable = session.isReachable
        Task { @MainActor in
            self.isReachable = reachable
            self.contextDirty = true
            self.flushContext()
        }
    }

    nonisolated func sessionDidBecomeInactive(_ session: WCSession) {}

    /// The user switched to another watch. Reactivate for the new one.
    nonisolated func sessionDidDeactivate(_ session: WCSession) {
        session.activate()
    }

    nonisolated func sessionWatchStateDidChange(_ session: WCSession) {
        Task { @MainActor in
            self.contextDirty = true
            self.flushContext()
        }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        let reachable = session.isReachable
        Task { @MainActor in self.isReachable = reachable }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        let incoming = Self.decode(message)
        Task { @MainActor in self.handle(incoming, reply: nil) }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any], replyHandler: @escaping ([String: Any]) -> Void) {
        let incoming = Self.decode(message)
        let reply = Reply(replyHandler)
        Task { @MainActor in self.handle(incoming, reply: reply) }
    }

    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        let incoming = Self.decode(userInfo)
        Task { @MainActor in self.handle(incoming, reply: nil) }
    }

    /// The file is deleted when this returns, so move it first.
    nonisolated func session(_ session: WCSession, didReceive file: WCSessionFile) {
        guard WatchWire.kind(of: file.metadata ?? [:]) == .audio,
              let id = (file.metadata?[WatchWire.Key.id] as? String).flatMap(Self.sanitizedClipId),
              WatchWire.isFresh(file.metadata ?? [:]),
              let size = (try? file.fileURL.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
              size <= WatchWire.Limits.clipBytes else { return }
        let dest = Self.clipURL(id: id)
        // Already received inline: the first copy wins, the relay dedupes on the id.
        if !FileManager.default.fileExists(atPath: dest.path) {
            guard (try? FileManager.default.moveItem(at: file.fileURL, to: dest)) != nil else { return }
        }
        let machine = file.metadata?[WatchWire.Key.machine] as? String
        Task { @MainActor in self.handle(.audio(clipId: id, fileURL: dest, machineId: machine), reply: nil) }
    }
}

// MARK: - Helpers

fileprivate nonisolated enum Incoming: Sendable {
    case hello
    case input(WatchInput)
    case key(WatchKeyPress)
    case needsPhone(WatchApprovalDone)
    case say(WatchSay, fresh: Bool)
    case decision(WatchDecision, fresh: Bool)
    case lines(WatchLinesRequest)
    case audio(clipId: String, fileURL: URL, machineId: String?)
    case claudeOp(WatchClaudeOp, fresh: Bool)
    case unknown
}

/// WatchConnectivity's reply handler is not Sendable. It is safe to call from any thread.
fileprivate nonisolated struct Reply: @unchecked Sendable {
    private let fn: ([String: Any]) -> Void
    init(_ fn: @escaping ([String: Any]) -> Void) { self.fn = fn }
    func send(_ payload: [String: Any]) { fn(payload) }
    func ack() { fn([WatchWire.Key.ok: true]) }
    func fail(_ message: String) { fn([WatchWire.Key.error: message]) }
}
