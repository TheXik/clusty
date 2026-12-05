import Foundation
import Observation
import WatchConnectivity
import WatchKit
import WidgetKit

/// Yap Lord's visible state. The first four mirror the bridge's `agent.status`, `sending`
/// covers the gap between letting go of the button and the phone answering.
enum YapState: String, Equatable {
    case idle, listening, sending, thinking, acting

    init(bridge: String) {
        switch bridge {
        case "listening": self = .listening
        case "thinking": self = .thinking
        case "acting": self = .acting
        default: self = .idle
        }
    }
}

/// One exchange shown under the Yap Lord button.
struct YapLine: Identifiable, Equatable {
    enum Who { case me, lord }
    let id = UUID()
    let who: Who
    let text: String
}

/// A ROUND4 Claude shortcut (Exit, Start, New Claude) sent from this watch, until it settles.
struct ClaudeOpState: Equatable {
    enum Phase: Equatable {
        case sending
        case done(tabId: String?)
        case failed(String)
    }
    let requestId: String
    let op: WatchClaudeOp.Op
    /// exit/start: the tab it was for.
    let tabId: String?
    /// new: the folder.
    let recent: WatchRecent?
    let machineId: String
    var phase: Phase
    var updatedAt = Date()
}

/// All watch state. The only thing that talks to WatchConnectivity on the watch.
@MainActor
@Observable
final class WatchStore: NSObject {
    static let shared = WatchStore()

    private(set) var snapshot: WatchSnapshot = SharedState.loadSnapshot() ?? .empty
    private(set) var phoneReachable = false
    private(set) var yap: YapState = .idle
    private(set) var yapDetail: String?
    private(set) var transcript: [YapLine] = []
    /// Pending approvals, oldest first (same order as the phone, so a card never swaps under the
    /// finger). Expired ones are pruned every second.
    private(set) var approvals: [WatchApproval] = []
    /// Set by the Start Yap Lord intent (true = start listening) and the widget link (false).
    /// The root view consumes it.
    var pendingYap: Bool?
    /// Set by the New Claude in last folder intent. The root view consumes it.
    var pendingNewClaude: Bool?
    /// A screen to replace the navigation path with (New Claude -> its progress -> the new tab).
    /// The root view consumes it.
    var openRoute: WatchRoute?
    /// ROUND4 shortcuts sent from here, by request id. Cleared on a machine switch.
    private(set) var claudeOps: [String: ClaudeOpState] = [:]
    /// A context from the iPhone arrived since launch (the stored snapshot has no recent folders).
    private(set) var hasLiveContext = false

    /// Owned here, not by the view, so presenting the approval card or a re-render never
    /// cancels or restarts a clip.
    let recorder = VoiceRecorder()
    let speaker = Speaker()

    @ObservationIgnored private var session: WCSession? = WCSession.isSupported() ? .default : nil
    @ObservationIgnored private var sendingTimeout: Task<Void, Never>?
    /// The clip whose transcription we are waiting for. A late `heard` for any other clip is ignored.
    @ObservationIgnored private var currentClipId: String?
    @ObservationIgnored private var backgroundTasks: [WKWatchConnectivityRefreshBackgroundTask] = []
    @ObservationIgnored private var backgroundPoller: Task<Void, Never>?
    @ObservationIgnored private var pruner: Task<Void, Never>?
    /// Decided here. A context that still lists them (the phone has not caught up) must not bring
    /// the card back.
    @ObservationIgnored private var decidedHere: [String: String] = [:]
    /// Insertion order of `decidedHere`, to keep it bounded.
    @ObservationIgnored private var decidedOrder: [String] = []
    /// Decided here and forwarded, waiting for the phone's outcome (`approvalDone` or `approvalResult`).
    @ObservationIgnored private var awaitingOutcome: [String: Bool] = [:]
    /// Last notice from the phone (a refused quick reply) and the session it is about.
    private(set) var notice: WatchNotice?
    /// A clip the 60 s cap stopped. Never sent without a tap (`sendHeldClip`).
    private(set) var heldClip: URL?
    /// The machine shown when the current clip started. The clip goes out for that machine only.
    @ObservationIgnored private var clipMachine: String?

    /// The machine the watch shows now (the iPhone's choice). nil = none picked, nothing can be sent.
    var machine: WatchMachine? { snapshot.machine }
    static let noMachineText = WatchMachineGate.text(.noMachine)

    var currentApproval: WatchApproval? { approvals.first }

    override init() {
        super.init()
        recorder.onInterrupted = { [weak self] in
            self?.setListening(false)
            self?.showError("Interrupted, try again")
        }
    }

    private var micBusy: Bool { recorder.isRecording || recorder.isStarting }

    func activate() {
        if MockData.enabled {
            MockData.load(into: self)
            return
        }
        guard let session, session.delegate == nil else { return }
        session.delegate = self
        session.activate()
    }

    // MARK: Background refresh from WatchConnectivity

    func handle(_ task: WKWatchConnectivityRefreshBackgroundTask) {
        activate()
        backgroundTasks.append(task)
        completeBackgroundTasksIfIdle()
    }

    /// Completes the WatchConnectivity background tasks once nothing is pending, polling at most
    /// three times (6 s) so a session that never activates cannot run past the system's budget.
    private func completeBackgroundTasksIfIdle() {
        guard !backgroundTasks.isEmpty, backgroundPoller == nil else { return }
        backgroundPoller = Task {
            // Let already queued `receive` hops run first.
            try? await Task.sleep(for: .seconds(1))
            for _ in 0..<3 {
                if let s = self.session, s.activationState == .activated, !s.hasContentPending { break }
                try? await Task.sleep(for: .seconds(2))
            }
            self.backgroundTasks.forEach { $0.setTaskCompletedWithSnapshot(false) }
            self.backgroundTasks.removeAll()
            self.backgroundPoller = nil
        }
    }

    // MARK: Actions

    func refresh() {
        guard let session, session.activationState == .activated, session.isReachable else { return }
        session.sendMessage(WatchWire.pack(.hello), replyHandler: { @Sendable reply in
            guard let ctx = WatchWire.unpack(WatchContext.self, from: reply) else { return }
            Task { @MainActor in WatchStore.shared.apply(ctx) }
        }, errorHandler: nil)
    }

    /// A quick reply on a Claude pane that is not waiting. Carries `expect: idle` and the machine the
    /// tab screen was opened on (`machineId`), which the phone checks against its primary.
    func quickReply(_ reply: WatchQuickReply, to tab: WatchTab, machineId: String) {
        guard let sessionId = tab.sessionId, tab.status != nil, tab.status != "waiting" else { return }
        if let text = reply.text {
            send(.input, WatchInput(sessionId: sessionId, text: text, expect: WatchExpect.idle, machineId: machineId))
        } else if let key = reply.key {
            send(.key, WatchKeyPress(sessionId: sessionId, key: key, expect: WatchExpect.idle, machineId: machineId))
        }
        WKInterfaceDevice.current().play(.click)
    }

    /// One of his own quick replies (from the iPhone's settings), typed with Enter. The phone forwards
    /// only texts that are in its own list.
    func customReply(_ text: String, to tab: WatchTab, machineId: String) {
        guard let sessionId = tab.sessionId, tab.status != nil, tab.status != "waiting",
              snapshot.replies?.contains(text) == true else { return }
        send(.input, WatchInput(sessionId: sessionId, text: text + "\r", expect: WatchExpect.idle, machineId: machineId))
        WKInterfaceDevice.current().play(.click)
    }

    /// Picks option `number` of Claude Code's permission menu in a waiting pane. `expect: waiting`,
    /// bound to the hash of the dialog shown (the bridge re-checks it on the fresh screen).
    func menuChoice(_ number: Int, dialogHash: String, on tab: WatchTab, machineId: String) {
        guard snapshot.allowPromptAnswers == true, let sessionId = tab.sessionId, tab.status == "waiting",
              (1...9).contains(number), QuickReplyGate.isHash(dialogHash) else { return }
        send(.input, WatchInput(sessionId: sessionId, text: String(number), expect: WatchExpect.waiting,
                                dialogHash: dialogHash, machineId: machineId))
        WKInterfaceDevice.current().play(.click)
    }

    /// Esc on a waiting pane (declines the prompt). `expect: waiting`, bound to the dialog hash
    /// (the bridge requires it for every `expect: waiting` write).
    func escapePrompt(on tab: WatchTab, dialogHash: String, machineId: String) {
        guard snapshot.allowPromptAnswers == true, let sessionId = tab.sessionId, tab.status == "waiting",
              QuickReplyGate.isHash(dialogHash) else { return }
        send(.key, WatchKeyPress(sessionId: sessionId, key: "esc", expect: WatchExpect.waiting,
                                 dialogHash: dialogHash, machineId: machineId))
        WKInterfaceDevice.current().play(.click)
    }

    // MARK: Claude shortcuts (ROUND4)

    /// Stop: Esc into a working Claude pane. The phone sends it only while that pane is working.
    func stop(_ tab: WatchTab, machineId: String) {
        guard let sessionId = tab.sessionId, tab.status == "working" else { return }
        guard MockData.enabled || phoneReachable else {
            notice = WatchNotice(text: "iPhone not reachable. Nothing was sent.", sessionId: sessionId)
            WKInterfaceDevice.current().play(.failure)
            return
        }
        send(.key, WatchKeyPress(sessionId: sessionId, key: "esc", expect: WatchExpect.idle, machineId: machineId, op: "stop"))
        WKInterfaceDevice.current().play(.stop)
    }

    /// Exit Claude with `/exit`. `shown` is the status the user confirmed (the phone refuses if it changed),
    /// `dialogHash` the permission dialog Esc declines first on a waiting pane.
    func exitClaude(_ tab: WatchTab, shown: String, dialogHash: String?, machineId: String) {
        guard let sessionId = tab.sessionId else { return }
        let op = WatchClaudeOp(op: WatchClaudeOp.Op.exit.rawValue, requestId: UUID().uuidString, tabId: tab.id, sessionId: sessionId,
                               shown: shown, dialogHash: shown == "waiting" ? dialogHash : nil, machineId: machineId)
        sendClaudeOp(op, state: ClaudeOpState(requestId: op.requestId, op: .exit, tabId: tab.id, recent: nil, machineId: machineId, phase: .sending))
    }

    /// Start Claude in a pane without Claude, with the iPhone's last used account on this machine.
    func startClaude(_ tab: WatchTab, machineId: String) {
        guard let sessionId = tab.sessionId, tab.status == nil else { return }
        let op = WatchClaudeOp(op: WatchClaudeOp.Op.start.rawValue, requestId: UUID().uuidString, tabId: tab.id, sessionId: sessionId,
                               shown: nil, machineId: machineId)
        sendClaudeOp(op, state: ClaudeOpState(requestId: op.requestId, op: .start, tabId: tab.id, recent: nil, machineId: machineId, phase: .sending))
    }

    /// New Claude tab in a recent folder. Only the recent's id goes to the phone, never a path.
    /// Returns the request id to follow.
    @discardableResult
    func newClaude(_ recent: WatchRecent, machineId: String) -> String {
        let op = WatchClaudeOp(op: WatchClaudeOp.Op.new.rawValue, requestId: UUID().uuidString, recentId: recent.id, machineId: machineId)
        sendClaudeOp(op, state: ClaudeOpState(requestId: op.requestId, op: .new, tabId: nil, recent: recent, machineId: machineId, phase: .sending))
        return op.requestId
    }

    /// The latest shortcut for a tab, for its inline status.
    func claudeOp(forTab tabId: String) -> ClaudeOpState? {
        claudeOps.values.filter { $0.tabId == tabId }.max { $0.updatedAt < $1.updatedAt }
    }

    /// A tab New Claude just created that the tree has not shown yet.
    func isOpening(_ tabId: String) -> Bool {
        claudeOps.values.contains { $0.phase == .done(tabId: tabId) && $0.updatedAt > Date().addingTimeInterval(-30) }
    }

    /// Only `sendMessage` with a reply, never queued: these change the Mac, so they go now or not at all.
    private func sendClaudeOp(_ op: WatchClaudeOp, state: ClaudeOpState) {
        claudeOps[op.requestId] = state
        if claudeOps.count > 20, let oldest = claudeOps.values.min(by: { $0.updatedAt < $1.updatedAt }) {
            claudeOps[oldest.requestId] = nil
        }
        WKInterfaceDevice.current().play(.start)
        if MockData.enabled {
            Task {
                try? await Task.sleep(for: .seconds(MockData.screen == "launch" ? 600 : 1.5))
                self.settle(op.requestId, .done(tabId: op.op == WatchClaudeOp.Op.new.rawValue ? "t3" : nil))
            }
            return
        }
        guard let session, session.activationState == .activated, session.isReachable,
              let payload = WatchWire.pack(.claudeOp, op) else {
            settle(op.requestId, .failed("iPhone not reachable. Nothing was sent."))
            return
        }
        let id = op.requestId
        session.sendMessage(payload, replyHandler: { @Sendable reply in
            let refused = reply[WatchWire.Key.error] as? String
            Task { @MainActor in
                // "unknown message": an iPhone app from before ROUND4.
                if let refused { WatchStore.shared.settle(id, .failed(refused == "unknown message" ? "Update Clusty on your iPhone. Nothing was sent." : refused)) }
            }
        }, errorHandler: { @Sendable _ in
            Task { @MainActor in WatchStore.shared.settle(id, .failed("No answer from your iPhone. Check before trying again.")) }
        })
        // tab.create with Claude can take up to a minute on the bridge.
        let wait: Double = op.op == WatchClaudeOp.Op.new.rawValue ? 75 : 40
        Task {
            try? await Task.sleep(for: .seconds(wait))
            if self.claudeOps[id]?.phase == .sending {
                self.settle(id, .failed("No answer from your iPhone yet. Check before trying again."))
            }
        }
    }

    private func settle(_ requestId: String, _ phase: ClaudeOpState.Phase) {
        guard var s = claudeOps[requestId], s.phase == .sending else { return }
        s.phase = phase
        s.updatedAt = Date()
        claudeOps[requestId] = s
        switch phase {
        case .done: WKInterfaceDevice.current().play(.success)
        case .failed: WKInterfaceDevice.current().play(.failure)
        case .sending: break
        }
    }

    /// Typed or system-dictated text for Yap Lord (the fallback when the mic is not an option).
    func say(_ text: String) {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        guard let machineId = machine?.id else { showError(Self.noMachineText); return }
        transcript.append(YapLine(who: .me, text: text))
        trimTranscript()
        currentClipId = nil
        send(.say, WatchSay(text: text, machineId: machineId), queue: true)
        enterSending()
    }

    func decide(_ approval: WatchApproval, allow: Bool) {
        approvals.removeAll { $0.approvalId == approval.approvalId }
        markDecided(approval)
        guard approval.watchApprovable, (approval.expiresAt ?? .distantPast) > Date() else {
            WKInterfaceDevice.current().play(.failure)
            return
        }
        // The card's own machine: the phone refuses it if the primary changed since.
        let decision = WatchDecision(approvalId: approval.approvalId, actionSha256: approval.actionSha256,
                                     attempt: approval.attempt, allow: allow, machineId: approval.machineId)
        guard let session, session.activationState == .activated, let payload = WatchWire.pack(.approve, decision) else {
            WKInterfaceDevice.current().play(.failure)
            return
        }
        awaitingOutcome[approval.approvalId] = allow
        guard session.isReachable else {
            // Queued. The phone drops decisions older than a minute, so this may still not count.
            session.transferUserInfo(payload)
            WKInterfaceDevice.current().play(.click)
            yapDetail = "Decision queued for your iPhone"
            return
        }
        let box = Sendables(payload)
        let id = approval.approvalId
        session.sendMessage(payload, replyHandler: { @Sendable reply in
            let refused = reply[WatchWire.Key.error] as? String
            Task { @MainActor in WatchStore.shared.decisionAnswered(id, refused: refused) }
        }, errorHandler: { @Sendable _ in
            session.transferUserInfo(box.dict)
            Task { @MainActor in WatchStore.shared.decisionAnswered(id, refused: nil) }
        })
    }

    /// The phone took the decision (it still has to sign and send it) or refused it outright.
    /// Success is only confirmed when `approvalDone` arrives for this id.
    private func decisionAnswered(_ id: String, refused: String?) {
        if let refused {
            awaitingOutcome[id] = nil
            yapDetail = "iPhone did not accept that (\(refused))"
            WKInterfaceDevice.current().play(.failure)
        } else {
            WKInterfaceDevice.current().play(.click)
        }
    }

    /// Tier 3 or too long for the watch: ask the phone to notify, then hide the card here.
    func openOnPhone(_ approval: WatchApproval) {
        send(.needsPhone, WatchApprovalDone(approvalId: approval.approvalId, machineId: approval.machineId), queue: true)
        dismiss(approval)
        WKInterfaceDevice.current().play(.click)
    }

    /// Called when the 60 s cap stopped a clip. Hands-free clips (Action Button, Siri) must never
    /// go out on their own, so it waits for a tap.
    func holdClip(_ url: URL) {
        if let old = heldClip { try? FileManager.default.removeItem(at: old) }
        heldClip = url
        setListening(false)
        yapDetail = "60 s limit reached. Send it?"
        WKInterfaceDevice.current().play(.retry)
    }

    func sendHeldClip() {
        guard let url = heldClip else { return }
        heldClip = nil
        sendClip(url)
    }

    func discardHeldClip() {
        guard let url = heldClip else { return }
        heldClip = nil
        try? FileManager.default.removeItem(at: url)
        yapDetail = nil
    }

    /// Hides a card that can only be decided on the iPhone.
    func dismiss(_ approval: WatchApproval) {
        approvals.removeAll { $0.approvalId == approval.approvalId }
        markDecided(approval)
    }

    /// Remembers the attempt that was decided or hidden here. A re-armed card (new attempt after a
    /// failed delivery) is shown again, the same attempt from a stale context is not.
    private func markDecided(_ approval: WatchApproval) {
        if decidedHere.updateValue(approval.attempt, forKey: approval.approvalId) == nil {
            decidedOrder.append(approval.approvalId)
        }
        if decidedOrder.count > 100 {
            let drop = decidedOrder.removeFirst()
            decidedHere[drop] = nil
        }
    }

    private func wasDecidedHere(_ approval: WatchApproval) -> Bool {
        decidedHere[approval.approvalId] == approval.attempt
    }

    func lines(for tab: WatchTab, count: Int = 8, machineId: String) async -> [String]? {
        if MockData.enabled { return MockData.lines }
        guard let sessionId = tab.sessionId, let session, session.activationState == .activated, session.isReachable,
              let payload = WatchWire.pack(.lines, WatchLinesRequest(sessionId: sessionId, count: count, machineId: machineId))
        else { return nil }
        return await withCheckedContinuation { (cont: CheckedContinuation<[String]?, Never>) in
            session.sendMessage(payload, replyHandler: { @Sendable reply in
                cont.resume(returning: WatchWire.unpack(WatchLines.self, from: reply)?.lines)
            }, errorHandler: { @Sendable _ in
                cont.resume(returning: nil)
            })
        }
    }

    func setListening(_ on: Bool) {
        if on {
            speaker.stop()
            sendingTimeout?.cancel()
            currentClipId = nil
            clipMachine = machine?.id
            yap = .listening
            yapDetail = nil
        } else if yap == .listening {
            yap = .idle
        }
    }

    func showError(_ text: String) {
        yapDetail = text
    }

    /// Sends a finished clip. Inline when small and the phone is reachable, else as a file.
    func sendClip(_ url: URL) {
        guard let session, session.activationState == .activated else {
            try? FileManager.default.removeItem(at: url)
            yap = .idle
            yapDetail = "Watch link is not ready"
            return
        }
        // For the machine shown when recording started. Switched meanwhile (or none): not sent.
        guard let machineId = clipMachine, machineId == machine?.id else {
            try? FileManager.default.removeItem(at: url)
            yap = .idle
            yapDetail = machine == nil ? Self.noMachineText : WatchMachineGate.text(.stale)
            return
        }
        let clipId = UUID().uuidString
        currentClipId = clipId
        enterSending()
        let at = Date().timeIntervalSince1970
        let viaFile = {
            _ = session.transferFile(url, metadata: [
                WatchWire.Key.kind: WatchKind.audio.rawValue,
                WatchWire.Key.id: clipId,
                WatchWire.Key.at: at,
                WatchWire.Key.machine: machineId,
            ])
        }
        if session.isReachable, let data = try? Data(contentsOf: url), data.count <= WatchWire.inlineAudioLimit {
            var msg = WatchWire.pack(.audio)
            msg[WatchWire.Key.id] = clipId
            msg[WatchWire.Key.audio] = data
            msg[WatchWire.Key.machine] = machineId
            armSendingTimeout(seconds: 30)
            session.sendMessage(msg, replyHandler: { @Sendable reply in
                let refused = reply[WatchWire.Key.error] as? String
                try? FileManager.default.removeItem(at: url)
                Task { @MainActor in WatchStore.shared.clipAcknowledged(clipId, refused: refused) }
            }, errorHandler: { @Sendable _ in
                // The file is still on disk, fall back to the queued transfer.
                // Rebuilt here instead of capturing `viaFile`: this handler runs off the main actor.
                Task { @MainActor in
                    _ = WCSession.default.transferFile(url, metadata: [
                        WatchWire.Key.kind: WatchKind.audio.rawValue,
                        WatchWire.Key.id: clipId,
                        WatchWire.Key.at: at,
                        WatchWire.Key.machine: machineId,
                    ])
                    WatchStore.shared.armSendingTimeout(seconds: 90, viaFile: true)
                }
            })
        } else {
            viaFile()
            armSendingTimeout(seconds: 90, viaFile: true)
        }
    }

    // MARK: Internals

    private func clipAcknowledged(_ clipId: String, refused: String?) {
        guard clipId == currentClipId, yap == .sending else { return }
        if let refused {
            sendingTimeout?.cancel()
            yap = .idle
            yapDetail = "iPhone refused the clip (\(refused))"
            WKInterfaceDevice.current().play(.failure)
        } else {
            // The phone has it. Transcription (and a first model download) can take a while.
            armSendingTimeout(seconds: 60)
        }
    }

    private func send<T: Encodable>(_ kind: WatchKind, _ value: T, queue: Bool = false) {
        guard let session, session.activationState == .activated, let payload = WatchWire.pack(kind, value) else { return }
        let box = Sendables(payload)
        if session.isReachable {
            session.sendMessage(payload, replyHandler: nil) { @Sendable _ in
                if queue { session.transferUserInfo(box.dict) }
            }
        } else if queue {
            session.transferUserInfo(payload)
        }
    }

    private func enterSending() {
        yap = .sending
        yapDetail = nil
        WKInterfaceDevice.current().play(.directionUp)
        armSendingTimeout(seconds: phoneReachable ? 30 : 60)
    }

    /// After the timeout the screen goes idle, but `currentClipId` stays: a late `heard` still shows
    /// up, and for a queued file the message says so, so nobody repeats a request that will land.
    private func armSendingTimeout(seconds: Int, viaFile: Bool = false) {
        sendingTimeout?.cancel()
        sendingTimeout = Task {
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, self.yap == .sending else { return }
            self.yap = .idle
            if viaFile {
                self.yapDetail = "Still on its way to your iPhone. No need to repeat it."
            } else {
                self.yapDetail = self.phoneReachable ? "No answer from the phone" : "iPhone not reachable"
            }
            WKInterfaceDevice.current().play(.retry)
        }
    }

    private func trimTranscript() {
        if transcript.count > 6 { transcript.removeFirst(transcript.count - 6) }
    }

    fileprivate func apply(_ ctx: WatchContext) {
        hasLiveContext = true
        let newer = ctx.snapshot.updatedAt >= snapshot.updatedAt || ctx.snapshot.updatedAt == .distantPast
        if newer, ctx.snapshot.machine?.id != snapshot.machine?.id { machineChanged() }
        setSnapshot(ctx.snapshot)
        let hadApproval = currentApproval != nil
        setApprovals(ctx.approvals.filter { !wasDecidedHere($0) && $0.machineId == snapshot.machine?.id })
        if !hadApproval, currentApproval != nil { WKInterfaceDevice.current().play(.notification) }
        applyStatus(ctx.agent, fromContext: true)
    }

    /// The iPhone switched the watch to another machine (or to none). Nothing shown for the old one
    /// stays: cards, the conversation, a notice. A clip still recording is for the old machine and
    /// will not be sent (`sendClip` checks `clipMachine`).
    private func machineChanged() {
        approvals = []
        awaitingOutcome = [:]
        transcript = []
        notice = nil
        // A shortcut's outcome is the old machine's (the phone dropped it too).
        claudeOps = [:]
        if let held = heldClip { try? FileManager.default.removeItem(at: held) }
        heldClip = nil
        // Also after a sending timeout: a late `heard` for the old machine must not show up here.
        currentClipId = nil
        if yap == .sending {
            sendingTimeout?.cancel()
            yap = .idle
        }
        yapDetail = nil
    }

    private func setSnapshot(_ s: WatchSnapshot) {
        guard s.updatedAt >= snapshot.updatedAt || s.updatedAt == .distantPast else { return }
        snapshot = s
        SharedState.save(snapshot: s)
    }

    /// Sets the list and keeps a once-a-second pruner running while any approval is shown.
    func setApprovals(_ list: [WatchApproval]) {
        let now = Date()
        approvals = list
            .filter { ($0.expiresAt ?? .distantPast) > now }
            .sorted { ($0.expiresAt ?? .distantPast, $0.approvalId) < ($1.expiresAt ?? .distantPast, $1.approvalId) }
        guard !approvals.isEmpty, pruner == nil else { return }
        pruner = Task {
            while !Task.isCancelled, !self.approvals.isEmpty {
                try? await Task.sleep(for: .seconds(1))
                let now = Date()
                let live = self.approvals.filter { ($0.expiresAt ?? .distantPast) > now }
                if live.count != self.approvals.count { self.approvals = live }
            }
            self.pruner = nil
        }
    }

    private func applyStatus(_ s: WatchAgentStatus, fromContext: Bool = false) {
        // A stale status must not knock us out of listening or sending.
        if yap == .listening || micBusy { return }
        let next = YapState(bridge: s.state)
        if yap == .sending, next == .idle { return }
        if next != .idle { sendingTimeout?.cancel() }
        if !fromContext || yap != next {
            yap = next
            yapDetail = s.detail
        }
    }

    fileprivate func receive(_ dict: [String: Any]) {
        defer { completeBackgroundTasksIfIdle() }
        switch WatchWire.kind(of: dict) {
        case .context:
            if let ctx = WatchWire.unpack(WatchContext.self, from: dict) { apply(ctx) }
        case .counts:
            if let c = WatchWire.unpack(WatchCounts.self, from: dict) { SharedState.save(counts: c) }
        case .agentStatus:
            // Another machine's (queued from before a switch): dropped. The context carries the current one.
            if let s = WatchWire.unpack(WatchAgentStatus.self, from: dict), s.machineId == machine?.id { applyStatus(s) }
        case .agentMsg:
            guard let m = WatchWire.unpack(WatchAgentMsg.self, from: dict), m.machineId == machine?.id else { return }
            transcript.append(YapLine(who: .lord, text: m.text))
            trimTranscript()
            if yap == .sending {
                sendingTimeout?.cancel()
                currentClipId = nil
                yap = .idle
            }
            if m.speak, WatchWire.isFresh(dict), !micBusy {
                WKInterfaceDevice.current().play(.notification)
                speaker.speak(m.text)
            }
        case .approval:
            // A new attempt for an id decided here (failed delivery) passes, the same attempt does not.
            // Only the shown machine's. One that beat its context here comes back with that context.
            guard let a = WatchWire.unpack(WatchApproval.self, from: dict), !wasDecidedHere(a),
                  a.machineId == machine?.id else { return }
            setApprovals(approvals.filter { $0.approvalId != a.approvalId } + [a])
            WKInterfaceDevice.current().play(.notification)
        case .approvalDone:
            guard let d = WatchWire.unpack(WatchApprovalDone.self, from: dict) else { return }
            approvals.removeAll { $0.approvalId == d.approvalId }
            guard let allow = awaitingOutcome.removeValue(forKey: d.approvalId) else { return }
            if d.delivered == true {
                // The bridge acknowledged our decision.
                WKInterfaceDevice.current().play(allow ? .success : .directionDown)
            } else {
                // Cancelled, timed out or decided on the phone meanwhile: not our decision that counted.
                yapDetail = "That approval ended without your decision"
                WKInterfaceDevice.current().play(.retry)
            }
        case .notice:
            guard let n = WatchWire.unpack(WatchNotice.self, from: dict) else { return }
            notice = n
            if n.about == "yap" {
                // A refused `say`: Yap Lord stops waiting and shows why.
                if yap == .sending {
                    sendingTimeout?.cancel()
                    currentClipId = nil
                    yap = .idle
                }
                yapDetail = n.text
            }
            WKInterfaceDevice.current().play(.failure)
            Task {
                try? await Task.sleep(for: .seconds(6))
                if self.notice == n { self.notice = nil }
            }
        case .claudeDone:
            guard let d = WatchWire.unpack(WatchClaudeDone.self, from: dict), d.machineId == machine?.id,
                  claudeOps[d.requestId]?.machineId == d.machineId else { return }
            settle(d.requestId, d.error.map { .failed($0) } ?? .done(tabId: d.tabId))
        case .approvalResult:
            guard let r = WatchWire.unpack(WatchApprovalResult.self, from: dict),
                  awaitingOutcome.removeValue(forKey: r.approvalId) != nil else { return }
            yapDetail = "Approval not sent: \(r.error)"
            WKInterfaceDevice.current().play(.failure)
        case .heard:
            // Only the clip we are waiting for. A late result must not touch a newer recording.
            guard let h = WatchWire.unpack(WatchHeard.self, from: dict), h.clipId == currentClipId,
                  h.machineId == machine?.id else { return }
            guard yap == .sending else {
                // Arrived after the timeout: show what was heard, change nothing else.
                if h.error == nil, !h.text.isEmpty {
                    transcript.append(YapLine(who: .me, text: h.text))
                    trimTranscript()
                }
                return
            }
            if let err = h.error {
                sendingTimeout?.cancel()
                currentClipId = nil
                yap = .idle
                yapDetail = err
                WKInterfaceDevice.current().play(.failure)
            } else if h.text.isEmpty {
                sendingTimeout?.cancel()
                currentClipId = nil
                yap = .idle
                yapDetail = "Didn't catch that"
                WKInterfaceDevice.current().play(.retry)
            } else {
                transcript.append(YapLine(who: .me, text: h.text))
                trimTranscript()
                armSendingTimeout(seconds: 60)
            }
        default:
            break
        }
    }

    // MARK: Mock hooks

    func mockApply(snapshot: WatchSnapshot, reachable: Bool) {
        self.snapshot = snapshot
        phoneReachable = reachable
        hasLiveContext = true
    }

    func mockTranscript(_ lines: [YapLine]) {
        transcript = lines
    }
}

extension WatchStore: WCSessionDelegate {
    nonisolated func session(_ session: WCSession, activationDidCompleteWith activationState: WCSessionActivationState, error: (any Error)?) {
        let reachable = session.isReachable
        let ctx = WatchWire.unpack(WatchContext.self, from: session.receivedApplicationContext)
        Task { @MainActor in
            self.phoneReachable = reachable
            if let ctx { self.apply(ctx) }
            self.refresh()
            self.completeBackgroundTasksIfIdle()
        }
    }

    nonisolated func sessionReachabilityDidChange(_ session: WCSession) {
        let reachable = session.isReachable
        Task { @MainActor in
            self.phoneReachable = reachable
            if reachable { self.refresh() }
        }
    }

    nonisolated func session(_ session: WCSession, didReceiveApplicationContext applicationContext: [String: Any]) {
        let msg = Sendables(applicationContext)
        Task { @MainActor in self.receive(msg.dict) }
    }

    nonisolated func session(_ session: WCSession, didReceiveMessage message: [String: Any]) {
        let msg = Sendables(message)
        Task { @MainActor in self.receive(msg.dict) }
    }

    nonisolated func session(_ session: WCSession, didReceiveUserInfo userInfo: [String: Any] = [:]) {
        let msg = Sendables(userInfo)
        Task { @MainActor in self.receive(msg.dict) }
    }

    nonisolated func session(_ session: WCSession, didFinish fileTransfer: WCSessionFileTransfer, error: (any Error)?) {
        // Sent or given up: either way the clip is not needed any more.
        try? FileManager.default.removeItem(at: fileTransfer.file.fileURL)
    }
}

/// WatchConnectivity payloads are plists (Sendable in practice) typed as `[String: Any]`.
private nonisolated struct Sendables: @unchecked Sendable {
    let dict: [String: Any]
    init(_ dict: [String: Any]) { self.dict = dict }
}

/// `-mock` launch argument: demo data for simulator screenshots, no WatchConnectivity.
/// `-screen yap|tab|approval|approval3` opens that screen.
enum MockData {
    static let enabled = ProcessInfo.processInfo.arguments.contains("-mock")

    static var screen: String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-screen"), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    static let snapshot = WatchSnapshot(
        groups: [
            WatchGroup(id: "g1", name: "pajama", color: "#bf5af2"),
            WatchGroup(id: "g2", name: "webshop", color: "#32d74b"),
        ],
        tabs: [
            WatchTab(id: "t1", title: "ios app", groupId: "g1", sessionId: "s1", status: "waiting", detail: "Allow edit to HomeView.swift?"),
            WatchTab(id: "t2", title: "bridge", groupId: "g1", sessionId: "s2", status: "working", detail: "Running tests"),
            WatchTab(id: "t3", title: "watch", groupId: "g1", sessionId: "s3", status: "done", detail: nil),
            WatchTab(id: "t4", title: "landing page", groupId: "g2", sessionId: "s4", status: "working", detail: nil),
            WatchTab(id: "t5", title: "zsh", groupId: nil, sessionId: "s5", status: nil, detail: nil),
            WatchTab(id: "t6", title: "devbox", groupId: nil, sessionId: "s6", status: nil, detail: nil, remoteMachine: "Devbox"),
        ],
        bridgeOnline: true,
        allowPromptAnswers: true,
        updatedAt: Date(),
        machine: WatchMachine(id: "mock-machine", name: "MacBook"),
        recents: [
            WatchRecent(id: "r1", name: "phone-agent", accountLabel: "personal"),
            WatchRecent(id: "r2", name: "my-web", accountLabel: "personal"),
            WatchRecent(id: "r3", name: "webshop-site", accountLabel: "work"),
            WatchRecent(id: "r4", name: "twitter-fast-reply", accountLabel: nil),
        ],
        replies: ["spusti testy", "commitni to"],
        health: WatchHealth(ok: false, broken: ["twitter"],
                            problems: [WatchHealthProblem(service: "twitter", check: "drafts_job", detail: "last run failed (exit-code)")],
                            checkedAt: Date().addingTimeInterval(-40), machine: "Devbox")
    )

    static let lines = [
        "⏺ Update(ios/Pajama/Home/HomeView.swift)",
        "",
        "──────────────────────────────────────────────────────────────────────",
        " Edit file",
        " ios/Pajama/Home/HomeView.swift",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        "  12 +   .refreshable { await model.snapshot() }",
        "╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌",
        " Do you want to make this edit to HomeView.swift?",
        " ❯ 1. Yes",
        "   2. Yes, and switch to accept edits for this session (shift+tab)",
        "   3. No",
        "",
        " Esc to cancel · Tab to amend",
    ]

    static func load(into store: WatchStore) {
        store.mockApply(snapshot: snapshot, reachable: true)
        switch screen {
        case "approval":
            store.setApprovals([WatchApproval(
                approvalId: "a1",
                summary: "Run the bridge tests",
                tool: "send_to_terminal",
                args: [
                    WatchArg(key: "job", value: "claude"), WatchArg(key: "kind", value: "claude"),
                    WatchArg(key: "sessionId", value: "s2"), WatchArg(key: "tabId", value: "t2"),
                    WatchArg(key: "text", value: "run npm test and fix what fails⏎"),
                ],
                tier: 2, warnings: [], watchApprovable: true,
                actionSha256: String(repeating: "0", count: 64),
                expiresAt: Date().addingTimeInterval(55),
                targetTitle: "bridge", targetStatus: "working", attempt: "mock",
                machineId: "mock-machine", machineName: "MacBook"
            )])
        case "approval3":
            store.setApprovals([WatchApproval(
                approvalId: "a2",
                summary: "Clean the build folder",
                tool: "send_to_terminal",
                args: [
                    WatchArg(key: "kind", value: "shell"), WatchArg(key: "sessionId", value: "s5"),
                    WatchArg(key: "text", value: "rm -rf build⏎"),
                ],
                tier: 3, warnings: ["Text to a shell", "Destructive pattern: rm -rf"], watchApprovable: false,
                actionSha256: String(repeating: "0", count: 64),
                expiresAt: Date().addingTimeInterval(55),
                targetTitle: "zsh", targetStatus: nil, attempt: "mock",
                machineId: "mock-machine", machineName: "MacBook"
            )])
        case "yap":
            store.mockTranscript([
                YapLine(who: .me, text: "how's the bridge doing"),
                YapLine(who: .lord, text: "Tests are running in bridge, ios app is waiting on an edit approval."),
            ])
        default:
            break
        }
    }
}

/// The watch-side App Group the widget reads. Only group and tab titles, statuses, counts and the
/// machine's name live here. Never tokens, approvals, status details or terminal output (details are dropped below).
enum SharedState {
    private static var defaults: UserDefaults { UserDefaults(suiteName: WatchWire.appGroup) ?? .standard }

    static func save(snapshot: WatchSnapshot) {
        var stored = snapshot
        stored.tabs = stored.tabs.map { var t = $0; t.detail = nil; return t }
        // Folder names stay in memory: the context brings them back on launch.
        stored.recents = nil
        if let data = try? WatchWire.encoder.encode(stored) {
            defaults.set(data, forKey: WatchWire.Shared.snapshot)
        }
        save(counts: snapshot.counts)
    }

    static func save(counts: WatchCounts) {
        let d = defaults
        let changed = d.integer(forKey: WatchWire.Shared.waiting) != counts.waiting
            || d.integer(forKey: WatchWire.Shared.working) != counts.working
            || d.integer(forKey: WatchWire.Shared.total) != counts.total
        d.set(counts.waiting, forKey: WatchWire.Shared.waiting)
        d.set(counts.working, forKey: WatchWire.Shared.working)
        d.set(counts.total, forKey: WatchWire.Shared.total)
        d.set(counts.updatedAt.timeIntervalSince1970, forKey: WatchWire.Shared.updatedAt)
        if changed { WidgetCenter.shared.reloadAllTimelines() }
        save(usage: counts.usage)
        save(health: counts.health)
    }

    /// The server complication's data, without check details. nil clears it.
    static func save(health: WatchHealth?) {
        let d = defaults
        let stripped = health.map { h -> WatchHealth in
            var s = h
            s.problems = h.problems.map { WatchHealthProblem(service: $0.service, check: $0.check, detail: nil) }
            return s
        }
        let data = stripped.flatMap { try? WatchWire.encoder.encode($0) }
        guard data != d.data(forKey: WatchWire.Shared.health) else { return }
        if let data { d.set(data, forKey: WatchWire.Shared.health) } else { d.removeObject(forKey: WatchWire.Shared.health) }
        WidgetCenter.shared.reloadTimelines(ofKind: WatchWire.healthWidgetKind)
    }

    /// The usage complication's data. nil (no data, another machine, an older phone) clears it.
    static func save(usage: WatchUsage?) {
        let d = defaults
        let data = usage.flatMap { try? WatchWire.encoder.encode($0) }
        guard data != d.data(forKey: WatchWire.Shared.usage) else { return }
        if let data { d.set(data, forKey: WatchWire.Shared.usage) } else { d.removeObject(forKey: WatchWire.Shared.usage) }
        WidgetCenter.shared.reloadTimelines(ofKind: WatchWire.usageWidgetKind)
    }

    static func loadSnapshot() -> WatchSnapshot? {
        guard let data = defaults.data(forKey: WatchWire.Shared.snapshot) else { return nil }
        return try? WatchWire.decoder.decode(WatchSnapshot.self, from: data)
    }
}
