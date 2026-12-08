import CryptoKit
import Foundation
import LocalAuthentication
import Observation
import SwiftUI
import UIKit

/// Launch arguments for development and screenshots:
/// `-mock` serves a fake tree and fake frames, `-screen <home|terminal|actions|scrollback|ports|preview|usage|mac|
/// pairing|lock|newtab|groups|waiting|yaplord|briefing|approval|takeover|takeover-sheet|takeover-shared|takeover-live|takeover-connecting|
/// mac-notakeover>` opens that tab and screen (AppNav.applyLaunchScreen, takeover ones in AppModel+Takeover).
/// `-tab <id>` picks the mock tab `-screen terminal` opens. `-screen move` opens Move to group for it and
/// `-screen move-error` sends a move the bridge refuses (the friendly alert).
/// `-tree <mixed|empty>`: the mock Mac has iTerm2 groups plus PTY tabs and a PTY group, or no tabs at all.
enum LaunchOptions {
    static let args = ProcessInfo.processInfo.arguments
    static var mock: Bool { args.contains("-mock") }
    static var screen: String? { value("-screen") }
    static var tab: String? { value("-tab") }
    static var tree: String? { value("-tree") }

    static func value(_ flag: String) -> String? {
        guard let i = args.firstIndex(of: flag), i + 1 < args.count else { return nil }
        return args[i + 1]
    }
}

/// A failed request, ready for an alert: a title that fits the error and the bridge's own sentence.
struct AppAlert: Identifiable {
    let id = UUID()
    var title: String
    var message: String

    static let defaultTitle = "Something went sideways"

    /// `message` replaces the error's own sentence when the caller has a better one (an agent that can't start).
    init(_ error: Error, message: String? = nil) {
        title = TerminalErrors.title(code: (error as? BridgeError)?.code) ?? Self.defaultTitle
        self.message = message ?? error.localizedDescription
    }
}

/// The app's state across every paired machine. Each machine is a `MachineLink` with its own bridge
/// client, keys (slot), tree, approvals and Yap Lord thread, all connected in parallel. The screens
/// show the SELECTED machine (`current`): the existing properties (`tree`, `connection`, `yap`, …)
/// read through it. Approvals from every machine pop up regardless of the selection. The Apple Watch
/// and the Live Activity follow the `primary` machine only (the one paired first, normally the Mac).
@Observable
final class AppModel {
    let gate = BiometricGate()
    private(set) var links: [MachineLink] = []
    private(set) var selectedSlot: String?
    var notice: Notice?
    var errorMessage: String?
    /// The alert's title for `errorMessage` when the error has a fitting one (capability errors). Nil: the general one.
    var errorTitle: String?
    /// Fake bridges (MockBridge): the `-mock` launch argument, or the demo.
    private(set) var isMock: Bool
    /// "Try the demo" from the pairing screen (Release too): MockBridge data, nothing persisted, no
    /// keys, no watch, no push. Only possible while nothing is paired, `leaveDemo()` ends it.
    private(set) var isDemo = false

    // Takeover of one Chrome tab (ROUND7 Part B, AppModel+Takeover.swift).
    /// The running takeover, on at most one machine.
    var takeover: TakeoverSession?
    /// Its full-screen view is up (set once the offer sheet is gone, so the two never overlap).
    var takeoverShown = false
    /// The offer sheet on screen.
    var takeoverSheet: PendingTakeover?
    /// An offer alert was opened before its offer arrived over the socket.
    var takeoverDeepLink: (slot: String, id: String?, at: Date)?

    private static let selectedKey = "selected-machine"
    /// Which machine the Apple Watch, the Live Activity and the watch prompt-answer setting belong to.
    /// Explicit and persisted (Keychain): it only changes when the user picks it or re-pairs that same
    /// machine. Unpairing it leaves the watch with no machine, another one is never promoted silently.
    private(set) var primarySlot: String?
    private static let primaryKey = "primary-slot"

    /// The Keychain could not be read at launch (the app was woken while the iPhone was locked). The
    /// machines load on the next unlock. Until then nothing is "unpaired": the pairing screen stays away,
    /// so the same machine is never paired into a second slot.
    private(set) var machinesUnreadable = false

    init() {
        isMock = LaunchOptions.mock
        if isMock {
            gate.forceUnlock()
            if LaunchOptions.screen != "pairing" { adopt(MockBridge.records, storedPrimary: MockBridge.records.first?.slot) }
            if LaunchOptions.screen == "lock" { gate.lock() }
        } else {
            loadMachines()
        }
        loadRecents()
        wireWatch()
    }

    // MARK: Machines

    /// Reads every paired machine from the Keychain and merges duplicates. A failed read leaves
    /// `machinesUnreadable` set and is retried on the next unlock or foreground.
    private func loadMachines() {
        guard let records = MachineStore.loadAllChecked() else {
            machinesUnreadable = true
            return
        }
        machinesUnreadable = false
        // Push keys no stored machine uses any more (an interrupted unpair). A relay machine keeps its
        // room's key, a direct one the key of its derived room (DirectPushKey).
        RelayPushKeyStore.prune(keepingRooms: Set(records.map { $0.mac.relayRoom ?? DirectPushKey.room(machineId: $0.mac.machineId) }))
        selectedSlot = UserDefaults.standard.string(forKey: Self.selectedKey)
        var stored: String?
        if let d = Keychain.get(Self.primaryKey), let s = String(data: d, encoding: .utf8), MachineStore.isValidSlot(s) { stored = s }
        adopt(records, storedPrimary: stored)
    }

    /// One slot per machine (migration): an earlier re-pair could add a second slot for the same
    /// machine instead of replacing it. The newest pairing of each machine stays. A dropped slot hands
    /// over the watch machine choice and the selection, then its record and keys go. Recents and the
    /// last Claude account are keyed by machine id, so they carry over by themselves.
    private func adopt(_ records: [(slot: String, mac: PairedMac)], storedPrimary: String?) {
        let (keep, replacedBy) = MachineStore.dedupe(records)
        var primary = storedPrimary
        for (old, new) in replacedBy {
            if primary == old { primary = new }
            if selectedSlot == old {
                selectedSlot = new
                if !isMock { UserDefaults.standard.set(new, forKey: Self.selectedKey) }
            }
            if !isMock {
                MachineStore.forget(slot: old)
                DeviceKey.resetAll(slot: old)
            }
        }
        links = keep.map { MachineLink(slot: $0.slot, paired: $0.mac) }
        if let primary {
            if links.contains(where: { $0.slot == primary }) {
                if primary != storedPrimary { setPrimarySlot(primary) } else { primarySlot = primary }
            } else {
                primarySlot = nil
            }
        } else if links.contains(where: { $0.slot.isEmpty }) {
            // Upgrade from the single-Mac app: that Mac stays the watch's machine.
            setPrimarySlot("")
        }
    }

    /// The Keychain was locked at launch: load the machines now that it can be read.
    private func reloadMachinesIfNeeded() {
        guard machinesUnreadable, !isMock else { return }
        loadMachines()
        guard !machinesUnreadable else { return }
        loadRecents()
        syncWatchMachine()
        if let p = primary { watch.updateTree(groups: p.tree.groups, tabs: p.tree.tabs, bridgeOnline: p.connection.isOnline) }
    }

    /// A signed-in machine that another slot also pins (same certificate AND same host and port, all
    /// verified at pairing): the newest pairing stays, the other slots go. They hand over the watch
    /// machine choice and the selection. The bridge's hello id can only confirm, never pick a slot.
    private func mergeDuplicates(of link: MachineLink, helloId: String?) {
        if let helloId, helloId != link.machineId { return }
        let same = links.filter { $0 === link || MachineStore.sameMachine($0.paired, link.paired) }
        guard same.count > 1, let keeper = same.max(by: { $0.paired.pairedAt < $1.paired.pairedAt }) else { return }
        for old in same where old !== keeper {
            let wasPrimary = old === primary
            let wasSelected = old === current
            remove(old, tellBridge: false, keepPrimary: true)
            if wasPrimary {
                setPrimarySlot(keeper.slot)
                syncWatchMachine()
                watch.updateTree(groups: keeper.tree.groups, tabs: keeper.tree.tabs, bridgeOnline: keeper.connection.isOnline)
                for a in keeper.approvals where !a.isExpired { forwardToWatch(a) }
                registerPush(keeper)
            }
            if wasSelected { select(keeper) }
        }
    }

    /// The machine the screens show.
    var current: MachineLink? { links.first { $0.slot == selectedSlot } ?? links.first }
    /// The watch, the Live Activity and the watch prompt-answer setting belong to this one (or none).
    var primary: MachineLink? { primarySlot.flatMap { s in links.first { $0.slot == s } } }

    private func setPrimarySlot(_ slot: String?) {
        primarySlot = slot
        guard !isMock else { return }
        if let slot { try? Keychain.set(Data(slot.utf8), for: Self.primaryKey) } else { Keychain.delete(Self.primaryKey) }
    }

    /// Settings: "Use with Apple Watch". The watch forgets the old machine's approvals and the
    /// prompt-answer setting goes back to off (it was granted for the other machine).
    func makePrimary(_ link: MachineLink) {
        guard link !== primary else { return }
        liveActivity.end()
        storePromptAnswers(false)
        setPrimarySlot(link.slot)
        // The relay drops (retires) every approval of the old machine and clears the watch first.
        syncWatchMachine()
        watch.updateTree(groups: link.tree.groups, tabs: link.tree.tabs, bridgeOnline: link.connection.isOnline)
        // Its pending approvals go to the watch. Ones the watch already had before an earlier switch
        // away were retired then and stay iPhone only.
        for a in link.approvals where !a.isExpired { forwardToWatch(a) }
        if !isMock { liveActivity.update(tree: link.tree, macName: label(for: link)) }
        registerPush(link)
    }
    var hasSeveralMachines: Bool { links.count > 1 }

    func select(_ link: MachineLink) {
        selectedSlot = link.slot
        if !isMock { UserDefaults.standard.set(link.slot, forKey: Self.selectedKey) }
    }

    func link(machineId: String) -> MachineLink? { links.first { $0.machineId == machineId } }
    /// nil = the selected machine.
    func link(slot: String?) -> MachineLink? { slot.map { s in links.first { $0.slot == s } } ?? current }

    /// The name shown for a machine. A bridge names itself (config), so two can claim the same name:
    /// then the host is added, and one machine can never pass for another in a menu or a Face ID prompt.
    func label(for link: MachineLink) -> String {
        MachineName.labels(links.map { ($0.slot, $0.name, $0.paired.host) })[link.slot] ?? link.name
    }

    /// A push notification was opened: switch to its machine and open its tab ON THAT machine.
    func openFromPush(_ ref: PushRef) {
        if ref.server { openServerRequest = true; return }
        guard let machineId = ref.machineId, let l = link(machineId: machineId) else { return }
        select(l)
        if ref.takeover { openTakeoverFromPush(slot: l.slot, id: ref.takeoverId); return }
        let tabId = ref.tabId
        if let tabId, l.tree.tabs.contains(where: { $0.id == tabId }) { openTabRequest = TabRef(slot: l.slot, tabId: tabId) }
    }

    // MARK: The selected machine (what every screen reads)

    var paired: PairedMac? { current?.paired }
    var connection: ConnectionState { current?.connection ?? .idle }
    var tree: Tree { current?.tree ?? .empty }
    var lastActivity: [String: Date] { current?.lastActivity ?? [:] }
    var hasSnapshot: Bool { current?.hasSnapshot ?? false }
    var fingerprint: String { current?.paired.fingerprint ?? "" }
    var machineName: String { current.map(label(for:)) ?? "Mac" }
    func machineName(on slot: String?) -> String { link(slot: slot).map(label(for:)) ?? "Mac" }
    func connection(on slot: String?) -> ConnectionState { link(slot: slot)?.connection ?? .idle }
    func fingerprint(on slot: String?) -> String { link(slot: slot)?.paired.fingerprint ?? "" }
    func hasTrustPrompt(_ session: String, on slot: String?) -> Bool { link(slot: slot)?.trustPrompts.contains(session) ?? false }
    func clearTrustPrompt(_ session: String, on slot: String?) { link(slot: slot)?.trustPrompts.remove(session) }

    private var bridge: (any BridgeService)? { current?.bridge }

    // MARK: Lifecycle

    func connectIfReady() {
        guard gate.isUnlocked else { return }
        reloadMachinesIfNeeded()
        guard !links.isEmpty else { return }
        if !isMock {
            PushToken.onToken = { [weak self] _ in self?.registerPushEverywhere() }
            // No cold prompt: Home shows a primer card that asks. Allowed already: register for push.
            ApprovalNotifier.registerIfAuthorized()
            PushRoute.onOpen = { [weak self] ref in self?.openFromPush(ref) }
            if let p = PushRoute.pending { PushRoute.pending = nil; openFromPush(p) }
        }
        for l in links {
            if l.bridge == nil { makeBridge(l) }
            l.bridge?.start()
        }
    }

    func foregrounded() {
        endWatchWake()
        guard gate.isUnlocked else { return }
        reloadMachinesIfNeeded()
        for l in links {
            guard let b = l.bridge as? BridgeClient else { continue }
            // A background watch connection can do only watch actions: replace it with a full one.
            if b.watchScoped { b.stop() }
            b.retryNow()
        }
        connectIfReady()
    }

    // MARK: Watch in the background

    /// Keeps the app running a little while the watch is being served from the background.
    private var watchTask: UIBackgroundTaskIdentifier = .invalid
    private var watchIdle: Task<Void, Never>?

    /// The watch asked for something. With the app in the background, the primary machine connects
    /// with the watch key (no Face ID, limited to watch actions on the bridge) for about 25 s after
    /// the last watch message. In the foreground the normal connection already serves the watch.
    func wakeForWatch() {
        guard !isMock, UIApplication.shared.applicationState != .active else { return }
        // Launched in the background by the watch: the machines may not be loaded yet.
        reloadMachinesIfNeeded()
        guard let p = primary else { return }
        if watchTask == .invalid {
            watchTask = UIApplication.shared.beginBackgroundTask(withName: "watch") { [weak self] in self?.endWatchWake() }
        }
        if p.bridge == nil { makeBridge(p) }
        if let b = p.bridge as? BridgeClient, !p.connection.isOnline { b.retryNow() } else { p.bridge?.start() }
        watchIdle?.cancel()
        watchIdle = Task { [weak self] in
            try? await Task.sleep(for: .seconds(25))
            guard !Task.isCancelled else { return }
            self?.endWatchWake()
        }
    }

    /// Back to normal: in the background the watch connection closes, so iOS can suspend the app.
    private func endWatchWake() {
        watchIdle?.cancel()
        watchIdle = nil
        if UIApplication.shared.applicationState != .active {
            for l in links { if (l.bridge as? BridgeClient)?.watchScoped == true { l.bridge?.stop() } }
        }
        if watchTask != .invalid {
            UIApplication.shared.endBackgroundTask(watchTask)
            watchTask = .invalid
        }
    }

    /// The watch's machine, connected (woken from the background when needed, up to 8 s). Nil when
    /// the watch follows another machine now.
    private func watchLink(_ machineId: String) async -> MachineLink? {
        guard let link = watchTarget(machineId) else { return nil }
        wakeForWatch()
        let deadline = ContinuousClock.now + .seconds(8)
        while !link.connection.isOnline, ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(100))
        }
        return watchTarget(machineId)
    }

    func backgrounded() {
        // A takeover never outlives the foreground: its frames go now, the bridge ends it on the close.
        takeover?.end(.disconnected)
        // iOS suspends sockets in the background anyway. Close cleanly, reconnect on return.
        for l in links { l.bridge?.stop() }
    }

    private func makeBridge(_ link: MachineLink) {
        let b: any BridgeService
        if isMock {
            b = MockBridge(paired: link.paired)
        } else {
            let slot = link.slot
            let name = label(for: link)
            b = BridgeClient(paired: link.paired, relaySecrets: { RelayRoomSecrets.load(slot: slot) }) { [gate, weak self] in
                // In the background only the watch's machine connects, with the watch key and no Face ID.
                // The bridge limits that connection to what the watch does (watchscope.ts).
                if UIApplication.shared.applicationState != .active {
                    guard self?.primary?.slot == slot else { throw BridgeError.notConnected }
                    return (try DeviceKey.load(.watch, slot: slot, context: LAContext()), true)
                }
                if !gate.isUnlocked {
                    guard await gate.unlock(reason: "Sign in to \(name)") else { throw BridgeError.server(gate.lastError ?? "Face ID failed") }
                }
                // This machine's own identity key, never another machine's.
                return (try DeviceKey.load(.identity, slot: slot, context: gate.context), false)
            }
        }
        b.onState = { [weak self, weak link] s in
            guard let self, let link else { return }
            let wasOnline = link.connection.isOnline
            link.connection = s
            if s.isOnline && !wasOnline {
                // A background watch connection may not register push (it needs Face ID): the next full one does.
                if (link.bridge as? BridgeClient)?.watchScoped != true { registerPush(link) }
                yapReconnected(link)
                // A new socket has no voice subscription yet (ROUND8 D).
                if voiceLink === link { voiceLink = nil }
                syncVoice()
            }
            if wasOnline && !s.isOnline { takeoverLinkWentOffline(link) }
            if wasOnline != s.isOnline, link === primary {
                watch.updateTree(groups: link.tree.groups, tabs: link.tree.tabs, bridgeOnline: s.isOnline)
            }
        }
        b.onEvent = { [weak self, weak link] ev in
            guard let self, let link else { return }
            handle(ev, from: link)
        }
        link.bridge = b
    }

    private func handle(_ ev: ServerEvent, from link: MachineLink) {
        let isPrimary = link === primary
        switch ev {
        case let .hello(h):
            link.learnName(h.machine?.name, persist: !isMock)
            mergeDuplicates(of: link, helloId: h.machine?.id)
            guard links.contains(where: { $0 === link }) else { return }
            link.features = Set(h.machine?.features ?? [])
            link.os = h.machine?.os
            // Through the relay there is no HTTPS side channel and no binary frame yet: those features
            // stay hidden even when the bridge lists them (docs/relay-protocol.md section 16).
            if link.paired.isRelay { link.features.subtract(RelayMode.hiddenFeatures) }
            link.desktopHost = h.machine?.desktopHost
            // ROUND8: installed agent CLIs (nil from an older bridge: Claude only) and Yap Lord's brain.
            link.providers = link.features.contains(BridgeFeature.providers) ? (h.machine?.providers ?? []) : nil
            link.brain = h.brain
            link.brainSupported = h.brain != nil
            if h.brain != nil { Task { await loadBrains(link) } }
            syncWatchMachine()
            // hello comes right after auth: load the accounts for the picker and the Usage screen.
            if link.features.contains("usage") { Task { await loadUsage(link) } }
            if link.features.contains(BridgeFeature.health) { Task { await loadHealth(link) } }
            if link.features.contains(BridgeFeature.brief) { Task { await loadBrief(link) } }
            syncWatchPolicy(link)
        case let .tree(t): apply(t, to: link)
        case let .frame(f):
            link.latestFrames[f.sessionId] = f
            link.frameSinks[f.sessionId]?(f)
            link.frameWaiters.removeValue(forKey: f.sessionId)?.forEach { $0.resume(returning: f) }
        case let .notice(n):
            notice = hasSeveralMachines ? Notice(level: n.level, text: "\(label(for: link)): \(n.text)") : n
        case let .agentApproval(a):
            guard !link.approvals.contains(where: { $0.approvalId == a.approvalId }) else { return }
            link.approvals.append(a)
            // The watch signs with the primary machine's watch key, so only its approvals go there.
            if isPrimary { forwardToWatch(a) }
        case let .agentApprovalCancel(c): resolveApproval(c.approvalId, on: link)
        case let .agentMsg(m):
            // The open Yap Lord screen speaks the selected machine's replies. The watch shows the
            // primary machine's, without a second voice when the phone already speaks.
            let wantsSpeech = m.speak ?? true
            let phoneSpeaks = wantsSpeech && yapScreenOpen && link === current && onAgentSpeech != nil
            // The bridge streams the audio only to the subscribed link (ROUND8 D), any other speaks with Apple.
            if phoneSpeaks { onAgentSpeech?(m.text, link === voiceLink ? m.tts : nil) }
            if isPrimary { watch.forwardAgentMessage(text: m.text, speak: wantsSpeech && !phoneSpeaks) }
        case let .agentStatus(s):
            link.agentStatus = s
            if let b = s.brain, b != link.brain {
                link.brain = b
                link.brainSupported = true
            }
            if isPrimary { watch.forwardAgentStatus(state: s.state, detail: s.detail) }
        case let .agentItem(e):
            if link.yap.apply(e) == .refetch { Task { await yapLoadLatest(link) } }
        case let .usage(r):
            if let m = r.machine, m.id != link.machineId { return }
            link.usage = r.accounts
            link.usageLoaded = true
            if isPrimary { syncWatchUsage() }
        case let .health(r):
            if let m = r.machine, m.id != link.machineId { return }
            link.health = r
            syncWatchHealth()
        case let .agentBrief(b): acceptBrief(b, on: link)
        case .takeoverOffer, .takeoverFocus, .takeoverEnd, .takeoverFrame, .takeoverOrigin: handleTakeover(ev, from: link)
        case let .ttsFrame(f): if link === voiceLink { onTtsFrame?(f) }
        case let .err(_, msg, _):
            notice = Notice(level: "error", text: hasSeveralMachines ? "\(label(for: link)): \(msg)" : msg)
        default: break
        }
    }

    private func apply(_ t: Tree, to link: MachineLink) {
        // A tree that names another machine is not this link's (a wrong pin can't get here, but stay strict).
        if let m = t.machine, m.id != link.machineId { return }
        let old = Dictionary(uniqueKeysWithValues: link.tree.tabs.map { ($0.id, $0) })
        let now = Date()
        for tab in t.tabs {
            if let prev = old[tab.id] {
                if prev.claude != tab.claude || prev.title != tab.title { link.lastActivity[tab.id] = now }
            } else {
                link.lastActivity[tab.id] = now
            }
        }
        withAnimation(.snappy) {
            link.tree = t
            link.hasSnapshot = true
        }
        foldRecents(t, into: link)
        openPendingCreate(t, on: link)
        // Claude showed up in a tab that was booting it: the terminal drops its "Starting" state.
        for ref in claudeBooting.keys where ref.slot == link.slot {
            if t.tabs.first(where: { $0.id == ref.tabId })?.sessions.contains(where: { $0.agentProvider != nil }) ?? true {
                claudeBooting[ref] = nil
                bootingProvider[ref] = nil
            }
        }
        if link === current { updateQuickActions() }
        runPendingShortcut()
        if link === primary {
            watch.updateTree(groups: t.groups, tabs: t.tabs, bridgeOnline: link.connection.isOnline)
            if !isMock { liveActivity.update(tree: t, macName: label(for: link)) }
        }
    }

    // MARK: Agent approvals

    /// Pending approvals of every machine, oldest machine first.
    var approvals: [AgentApproval] { links.flatMap(\.approvals) }
    /// The next approval to show, with the machine it came from. Keyed by (slot, approvalId): two
    /// bridges can never share one entry.
    var currentApproval: PendingApproval? {
        for l in links { if let a = l.approvals.first(where: { !$0.isExpired }) { return PendingApproval(slot: l.slot, approval: a) } }
        return nil
    }

    /// Shown on the approval sheet when more than one machine is paired: name and host.
    func machineLabel(forApprovalOn slot: String) -> String? {
        guard hasSeveralMachines, let l = links.first(where: { $0.slot == slot }) else { return nil }
        return "\(label(for: l)) · \(l.paired.shortName)"
    }

    /// The tree of the machine an approval came from (the sheet resolves the target tab only in it).
    func tree(forApprovalOn slot: String) -> Tree { links.first { $0.slot == slot }?.tree ?? .empty }

    enum ApprovalSource { case phone, watch }

    /// Approve or deny. Recomputes sha256 of the action bytes, signs with THAT machine's key, sends
    /// `agent.approve` to that machine's bridge.
    /// `.phone`: approval key, Face ID with a fresh context every time.
    /// `.watch`: watch-delegated key, tier <= 2 only, primary machine only. Tier 3 from the watch posts "Approve on iPhone".
    func approve(_ approvalId: String, on slot: String?, allow: Bool, via source: ApprovalSource = .phone) async {
        func fail(_ msg: String) {
            if source == .watch { watch.approvalFailed(approvalId: approvalId, error: msg) } else { errorMessage = msg }
        }
        // The watch only ever answers the primary machine's approvals (it signs with that slot's watch key).
        // Its slot comes from the machine id the watch echoed, and the primary check below re-runs it.
        let target = slot.flatMap { s in links.first { $0.slot == s } }
        guard let link = target, let a = link.approvals.first(where: { $0.approvalId == approvalId }) else { return }
        if a.isExpired {
            resolveApproval(approvalId, on: link)
            fail("That approval expired.")
            return
        }
        guard let bytes = a.actionBytes else {
            fail("The bridge sent an approval without its action bytes, so it can't be signed.")
            return
        }
        if source == .watch { _ = await watchLink(link.machineId) }
        guard let bridge = link.bridge else { fail(BridgeError.notConnected.localizedDescription); return }
        if source == .watch && link !== primary {
            fail("The watch can only answer \(primary?.name ?? "its own computer").")
            return
        }
        if source == .watch && a.effectiveTier > 2 {
            ApprovalNotifier.askOnPhone(a)
            return
        }
        do {
            let sig: String
            if isMock {
                sig = "mock"
            } else if source == .watch {
                sig = try ApprovalSigner.signFromWatch(approvalId: approvalId, actionBytes: bytes, allow: allow, slot: link.slot)
            } else {
                let on = hasSeveralMachines ? " on \(label(for: link))" : ""
                sig = try await ApprovalSigner.sign(approvalId: approvalId, actionBytes: bytes, allow: allow,
                                                    reason: (allow ? "Allow: " : "Deny: ") + a.summary + on, slot: link.slot)
            }
            _ = try await bridge.request(.agentApprove(approvalId: approvalId, allow: allow, sig: sig,
                                                       key: source == .watch ? "watch" : "approval"))
            if source == .watch { watch.approvalDelivered(approvalId: approvalId) }
            resolveApproval(approvalId, on: link)
        } catch {
            fail(error.localizedDescription)
        }
    }

    private func forwardToWatch(_ a: AgentApproval) {
        guard let bytes = a.actionBytes else { return }
        watch.forwardApproval(approvalId: a.approvalId, summary: a.summary, tool: a.tool ?? a.action?.tool,
                              actionBytes: bytes, tier: a.effectiveTier, warnings: a.warnings ?? [], expiresAt: a.expiry)
    }

    private func resolveApproval(_ id: String, on link: MachineLink) {
        link.approvals.removeAll { $0.approvalId == id }
        if link === primary { watch.resolveApproval(approvalId: id) }
    }

    // MARK: Yap Lord thread (one per machine, the selected machine's is on screen)

    var yap: YapThread { current?.yap ?? YapThread() }
    var yapLoadingOlder: Bool { current?.yapLoadingOlder ?? false }
    var yapError: String? { current?.yapError }
    var agentStatus: AgentStatus? { current?.agentStatus }
    /// The Yap Lord screen is on screen (it speaks the selected machine's replies then).
    private(set) var yapScreenOpen = false
    /// Set by the Yap Lord screen: speaks an `agent.msg` that asked for speech.
    /// Set by the Yap Lord screen: speaks an `agent.msg` that asked for speech. The second value is the
    /// tts id when the bridge streams that sentence's audio (ROUND8 D).
    @ObservationIgnored var onAgentSpeech: ((String, String?) -> Void)?
    /// Set by the Yap Lord screen: the streamed audio of a sentence.
    @ObservationIgnored var onTtsFrame: ((TtsFrame) -> Void)?
    /// The Yap Lord screen speaks replies with the OpenAI voice when the Mac has it ("Voice" setting).
    var yapWantsVoice = false { didSet { if oldValue != yapWantsVoice { syncVoice() } } }
    /// The machine whose socket is subscribed to `voice` right now.
    @ObservationIgnored private weak var voiceLink: MachineLink?

    /// Replies on screen play the Mac's OpenAI voice (else the best Apple voice).
    var yapBridgeVoice: Bool {
        guard yapWantsVoice, let l = current else { return false }
        return l.connection.isOnline && l.features.contains(BridgeFeature.voice)
    }

    /// One subscription at most: the selected machine's, while the Yap Lord screen is open and wants it.
    private func syncVoice() {
        let want: MachineLink? = yapScreenOpen && yapBridgeVoice ? current : nil
        if let old = voiceLink, old !== want, old.connection.isOnline { old.bridge?.send(.voiceSubscribe(enabled: false)) }
        if let want, want !== voiceLink { want.bridge?.send(.voiceSubscribe(enabled: true)) }
        voiceLink = want
    }

    /// Barge-in: the bridge stops voicing (and billing) the rest of the reply.
    func yapVoiceStop() {
        voiceLink?.bridge?.send(.voiceStop)
    }

    static let yapPage = 100

    func yapOpened() {
        yapScreenOpen = true
        syncVoice()
        yapMarkActive()
        Task { await yapLoadLatest() }
    }

    func yapClosed() {
        yapScreenOpen = false
        onAgentSpeech = nil
        onTtsFrame = nil
        syncVoice()
    }

    /// The Yap Lord screen's machine picker.
    func yapSwitch(to link: MachineLink) {
        select(link)
        syncVoice()
        if yapScreenOpen {
            yapMarkActive()
            Task { await yapLoadLatest() }
        }
    }

    /// Keeps the agent's background screen summaries warm while the screen is open (15 min window).
    func yapMarkActive() {
        guard let l = current, l.connection.isOnline else { return }
        l.bridge?.send(.agentActive)
    }

    private func yapReconnected(_ link: MachineLink) {
        guard (yapScreenOpen && link === current) || link.yap.loaded else { return }
        if yapScreenOpen && link === current { yapMarkActive() }
        Task { await yapLoadLatest(link) }
    }

    /// The newest page. On open, on reconnect, after a reset and whenever the thread changed.
    func yapLoadLatest() async {
        guard let l = current else { return }
        await yapLoadLatest(l)
    }

    /// One newest-page load per machine at a time. Asks that arrive meanwhile (thread changes, reconnects,
    /// a stream of foreign-thread items) merge into one follow-up load, never a pile of parallel ones (Y8).
    private func yapLoadLatest(_ link: MachineLink) async {
        guard let bridge = link.bridge, link.connection.isOnline else { return }
        if link.yap.inFlight {
            link.yapReloadPending = true
            return
        }
        defer {
            if link.yapReloadPending {
                link.yapReloadPending = false
                if link.yapRefetches <= 3 { Task { await self.yapLoadLatest(link) } }
            }
        }
        link.yap.beginLoad()
        do {
            let r = try await bridge.request(.agentHistory(before: nil, limit: Self.yapPage), as: AgentHistoryReply.self)
            link.yapError = nil
            if link.yap.applyLatest(r) == .refetch {
                // At most a few in a row, so a thread that keeps changing can't loop forever.
                link.yapRefetches += 1
                if link.yapRefetches <= 3 { await yapLoadLatest(link) }
            } else {
                link.yapRefetches = 0
            }
        } catch {
            link.yap.loadFailed()
            link.yapError = error.localizedDescription
        }
    }

    /// The page before the oldest loaded item (scrolling up).
    func yapLoadOlder() async {
        guard let link = current, let bridge = link.bridge, link.connection.isOnline, link.yap.loaded, link.yap.more,
              !link.yapLoadingOlder, let oldest = link.yap.oldestSeq else { return }
        link.yapLoadingOlder = true
        defer { link.yapLoadingOlder = false }
        do {
            let r = try await bridge.request(.agentHistory(before: oldest, limit: Self.yapPage), as: AgentHistoryReply.self)
            if link.yap.applyOlder(r) == .refetch { await yapLoadLatest(link) }
        } catch {
            link.yapError = error.localizedDescription
        }
    }

    /// One utterance or typed message to the selected machine's Yap Lord. The bridge echoes it back as a `user` item.
    func yapSay(_ text: String, source: String = "phone") async -> Bool {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return false }
        guard t.count <= 8000 else {
            errorMessage = "That message is too long for the assistant (8000 characters at most)."
            return false
        }
        return await perform(.agentSay(text: t, source: source)) != nil
    }

    /// `agent.reset`: the selected machine's bridge archives its thread and starts a new one.
    func yapReset() async {
        guard let link = current, await perform(.agentReset) != nil else { return }
        link.yap.clear()
        await yapLoadLatest(link)
    }

    // MARK: Watch

    /// Phone side of the watch link. The watch never talks to a bridge, and it follows the primary machine.
    let watch: any WatchRelaying = WatchRelay()

    /// Working, waiting and done counts on the lock screen and in the Dynamic Island (primary machine).
    let liveActivity = LiveActivityController()

    /// Tells the relay which machine the watch follows and its label (host-suffixed on duplicates).
    /// Called whenever the primary, the machine list or a name changes. The relay ignores no-ops.
    private func syncWatchMachine() {
        watch.setMachine(primary.map { WatchMachine(id: $0.machineId, name: label(for: $0)) })
        syncWatchUsage()
        syncWatchRecents()
    }

    /// The watch's "New Claude" row: the primary machine's recents, the same list as the phone's + menu.
    private func syncWatchRecents() {
        guard let p = primary else { watch.updateRecents(nil); return }
        watch.updateRecents(ClaudeRecents.claudeOnly(p.recents).map {
            WatchRecentFolder(path: $0.cwd, accountId: $0.account, accountLabel: $0.accountLabel, groupId: $0.groupId,
                              usedAt: Date(timeIntervalSince1970: $0.at))
        })
    }

    /// The usage complication: the primary machine's last used account, its 5-hour window.
    private func syncWatchUsage() {
        guard let p = primary, let id = lastAccount(on: p.slot), let a = p.usage.first(where: { $0.id == id }), let f = a.fiveHour else {
            watch.updateUsage(nil)
            return
        }
        watch.updateUsage(WatchUsage(accountLabel: a.label, pct: f.pct, resetsAt: f.resetDate, updatedAt: a.updatedDate))
    }

    /// A connected machine whose Mac transcribes with OpenAI (`stt`): the selected one first. In the
    /// background (a watch clip) the primary is woken, up to 8 s, like every other watch request.
    private func speechBridge() async -> (any BridgeService)? {
        if isMock { return nil }
        if UIApplication.shared.applicationState != .active {
            guard let p = primary, let l = await watchLink(p.machineId), l.connection.isOnline, l.features.contains(BridgeFeature.stt) else { return nil }
            return l.bridge
        }
        let order = [current, primary].compactMap { $0 } + links
        return order.first { $0.connection.isOnline && $0.features.contains(BridgeFeature.stt) }?.bridge
    }

    /// The primary machine, only when it is the one the watch message was for.
    private func watchTarget(_ machineId: String) -> MachineLink? {
        guard let p = primary, p.machineId == machineId else { return nil }
        return p
    }

    private func wireWatch() {
        syncWatchMachine()
        liveActivity.onToken = { [weak self] token in
            guard let self, let p = primary, p.connection.isOnline else { return }
            p.bridge?.send(.pushRegister(token: token, kind: "liveactivity"))
        }
        // Every watch callback names the machine the watch showed. It acts only on that machine, and
        // only while it is still the primary (a stale tap never reaches the new primary's panes).
        watch.onActivity = { [weak self] in self?.wakeForWatch() }
        CloudSpeech.bridge = { [weak self] in await self?.speechBridge() }
        watch.onUtterance = { [weak self] text, machineId in
            Task { await self?.watchLink(machineId)?.bridge?.send(.agentSay(text: text, source: "watch")) }
        }
        watch.onApprovalDecision = { [weak self] id, allow, machineId in
            // The relay matched the watch's echoed hash against the bytes we forwarded.
            // approve() signs over sha256 of our own stored bytes for this id, and re-checks the primary.
            guard let self, let link = watchTarget(machineId) else {
                // The card belongs to a machine the watch no longer follows: drop it, never re-arm it.
                self?.watch.resolveApproval(approvalId: id)
                return
            }
            Task { await self.approve(id, on: link.slot, allow: allow, via: .watch) }
        }
        watch.onNeedsPhone = { [weak self] id, machineId in
            // Tier 3 tapped on the watch: post the notification. Opening the app shows the approval sheet.
            guard let a = self?.watchTarget(machineId)?.approvals.first(where: { $0.approvalId == id }) else { return }
            ApprovalNotifier.askOnPhone(a)
        }
        // Quick replies from the watch, already gated by the relay. Checked again here, then the bridge
        // re-checks the pane fresh (requireClaude + expect, dialogHash for a permission dialog).
        watch.allowPromptAnswers = watchPromptAnswers
        watch.customReplies = customReplies
        if !isMock { ApprovalNotifier.registerCategories(promptAnswers: watchPromptAnswers) }
        PushRoute.onAnswer = { [weak self] ref, yes in await self?.answerPrompt(ref, yes: yes) ?? "Clusty was not ready." }
        watch.onQuickReply = { [weak self] r in
            guard let self else { return }
            switch QuickReplyRule.request(r, promptAnswers: watchPromptAnswers) {
            case let .success(req): Task { await self.quickReply(r.sessionId, req, machineId: r.machineId) }
            case let .failure(refusal): watch.quickReplyFailed(sessionId: r.sessionId, code: refusal.code)
            }
        }
        // The watch's dialog parser (a port of bridge dialog.ts) needs the VISIBLE rows as-is, blank rows
        // kept, so its dialog hash matches the bridge's. Scrollback drops blank lines, so use a frame.
        watch.linesProvider = { [weak self] sid, count, machineId in
            guard let self, let p = await watchLink(machineId) else { return [] }
            let rows = try await screenRows(sid, on: p)
            return count >= rows.count ? rows : Array(rows.suffix(count))
        }
        // ROUND4 Claude shortcuts (Exit, Start, New Claude), already gated by the relay against its tree.
        // Run only on that machine's bridge, and only while it is still the primary (checked per step).
        watch.onClaudeShortcut = { [weak self] s in
            guard let self else { return }
            Task {
                guard let link = await self.watchLink(s.machineId), let bridge = link.bridge else {
                    self.watch.claudeShortcutDone(requestId: s.requestId, tabId: nil, error: "The watch follows another machine now. Nothing was sent.")
                    return
                }
                let account = self.lastAccount(on: link.slot)
                let out = await s.run(lastAccount: account, send: { req in
                    guard self.watchTarget(s.machineId) === link else { throw BridgeError.notConnected }
                    return try await bridge.request(req)
                }, code: { e in
                    let b = e as? BridgeError
                    return b?.code ?? ((b?.isTimeout == true || b?.isClosed == true) ? "E_TIMEOUT" : nil)
                })
                if out.trusted == false, let sid = out.sessionId { link.trustPrompts.insert(sid) }
                self.watch.claudeShortcutDone(requestId: s.requestId, tabId: out.tabId, error: out.error)
            }
        }
        watch.activate()
    }

    // MARK: Pairing

    /// Pairs a machine. A new machine gets a fresh slot with three new keys. Pairing a machine that is
    /// already paired (same certificate) also uses a fresh slot, and the old slot is removed only
    /// after the new pairing succeeded, so a failed re-pair never breaks a working one. No other
    /// machine's keys are ever touched.
    func pair(with code: PairingCode) async throws {
        if isMock {
            pairingSAS = "482913"
            defer { pairingSAS = nil }
            _ = try await awaitTypedThenOk {
                // The mock "Mac" answers 1 s after the tap, like a real one would.
                while await !self.typedOnMac { try await Task.sleep(for: .milliseconds(200)) }
                try await Task.sleep(for: .seconds(1))
                return "dev_mock"
            }
            if links.isEmpty { links = [MachineLink(slot: "", paired: MockBridge.pairedMac)] }
            connectIfReady()
            return
        }
        // Fresh Face ID for pairing, never the reused unlock.
        let pairCtx = LAContext()
        pairCtx.touchIDAuthenticationAllowableReuseDuration = 0
        #if targetEnvironment(simulator)
        if pairCtx.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) {
            try await pairCtx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Pair this iPhone with \(code.displayHost)")
        }
        #else
        try await pairCtx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Pair this iPhone with \(code.displayHost)")
        #endif
        guard await gate.unlock(reason: "Unlock Clusty to pair.") else {
            throw BridgeError.server(gate.lastError ?? "Face ID failed")
        }
        let taken = MachineStore.loadSlots()
        // Slot "" keeps the original key names. It is used only when nothing else is paired.
        let slot = taken.isEmpty && links.isEmpty ? "" : MachineStore.newSlot(existing: taken + links.map(\.slot))
        // A leftover from an interrupted pairing in this slot (never a live machine's slot).
        if !links.contains(where: { $0.slot == slot }) { DeviceKey.resetAll(slot: slot) }
        let keys: PairKeys
        do {
            let key = try DeviceKey.create(.identity, slot: slot, context: gate.context)
            let approvalKey = try DeviceKey.create(.approval, slot: slot, context: LAContext())
            let watchKey = try DeviceKey.create(.watch, slot: slot, context: LAContext())
            keys = PairKeys(pubkey: key.publicKeyX963, approval: approvalKey.publicKeyX963, watch: watchKey.publicKeyX963)
        } catch {
            DeviceKey.resetAll(slot: slot)
            throw error
        }
        defer { pairingSAS = nil }
        let name = UIDevice.current.name
        // The phone shows the code and the user types it into `pajama pair` on the machine.
        // Save only after BOTH the user's "I typed it" tap and the bridge's ok. An ok before the tap
        // means the other side never waited for the code (a rogue bridge): abort.
        let mac: PairedMac
        var relayPush: RelayPushKey?
        do {
            switch code {
            case let .direct(offer):
                pairingSAS = offer.sas(keys)
                let deviceId = try await awaitTypedThenOk { try await BridgeClient.pair(offer: offer, name: name, keys: keys) }
                mac = PairedMac(host: offer.host, ip: offer.ip, port: offer.port, fingerprint: offer.fingerprint,
                                deviceId: deviceId, pairedAt: Date())
            case let .relay(offer):
                // Fresh per pairing: the phone's Noise static and the room secret (root of the admission
                // and push keys). The SAS comes from the handshake, so it shows once the channel is up.
                let secrets = RelayRoomSecrets(noiseStatic: Curve25519.KeyAgreement.PrivateKey().rawRepresentation,
                                               roomSecret: RelayBytes.random(32))
                let r = try await awaitTypedThenOk {
                    try await BridgeClient.pairRelay(offer: offer, name: name, keys: keys, secrets: secrets) { sas in
                        self.pairingSAS = sas
                    }
                }
                let rsHex = RelayBytes.hex(offer.rs)
                let machineId = RelayLinkInfo.isMachineId(r.machineId) ? r.machineId! : String(rsHex.prefix(16))
                let room = try RelayKeys.roomId(rs: offer.rs, pid: offer.pid)
                let roomKeys = try RelayKeys.roomKeys(roomSecret: secrets.roomSecret, room: room)
                try secrets.save(slot: slot)
                relayPush = RelayPushKey(room: room, pushEncKey: roomKeys.pushEncKey)
                mac = PairedMac(host: "relay-" + rsHex.prefix(8), ip: nil, port: 0, fingerprint: rsHex,
                                deviceId: r.deviceId, pairedAt: Date(),
                                relay: RelayLinkInfo(relay: offer.relay.absoluteString, rs: RelayBytes.b64url(offer.rs),
                                                     pid: RelayBytes.b64url(offer.pid), machineId: machineId))
            }
            try MachineStore.save(mac, slot: slot)
        } catch {
            DeviceKey.resetAll(slot: slot)
            throw error
        }
        // The Notification Service Extension opens this room's pushes with it. Push is optional: a failed
        // write only leaves the generic alert text.
        if let relayPush { try? RelayPushKeyStore.upsert(relayPush) }
        // The same machine paired again (same certificate, or the same host after a certificate
        // rotation, both confirmed by the code typed on it): its old slot goes now that the new one works.
        // Matched against every stored record too, not only the machines on screen: a slot the app did
        // not load (Keychain locked at launch) must not survive as a second slot for the same machine.
        let fpNew = PairingOffer.normalizeFingerprint(mac.fingerprint)
        let isSame = { (m: PairedMac) in PairingOffer.normalizeFingerprint(m.fingerprint) == fpNew || m.host.lowercased() == mac.host.lowercased() }
        let replaced = links.filter { isSame($0.paired) }
        let storedOnly = (MachineStore.loadAllChecked() ?? []).filter { r in
            r.slot != slot && !links.contains { $0.slot == r.slot } && isSame(r.mac)
        }
        let inheritsPrimary = replaced.contains { $0 === primary } || storedOnly.contains { $0.slot == primarySlot } || links.isEmpty
        for old in replaced { remove(old, tellBridge: false, keepPrimary: true) }
        for r in storedOnly {
            MachineStore.forget(slot: r.slot)
            DeviceKey.resetAll(slot: r.slot)
        }
        let link = MachineLink(slot: slot, paired: mac)
        link.recents = ClaudeRecents.load().machines[link.machineId]?.items ?? []
        links.append(link)
        if inheritsPrimary { setPrimarySlot(slot) }
        select(link)
        connectIfReady()
        syncWatchMachine()
        if inheritsPrimary { watch.updateTree(groups: [], tabs: [], bridgeOnline: false) }
    }

    /// The 6-digit code the user types on the machine while pairing waits there.
    private(set) var pairingSAS: String? {
        didSet { if pairingSAS != nil && oldValue == nil { sasShownAt = Date() } }
    }
    /// When the code appeared. An ok faster than a human can type 6 digits means the computer
    /// never waited for the code, so it may not be the one the user is looking at.
    private var sasShownAt: Date?
    static let minTypingTime: TimeInterval = 3
    /// The user tapped "I typed it".
    private(set) var typedOnMac = false
    private var pairEvents: AsyncStream<PairEvent>.Continuation?

    private enum PairEvent {
        case typed
        case result(Result<any Sendable, Error>)
    }

    /// Called by the pairing sheet.
    func confirmTypedOnMac() {
        typedOnMac = true
        pairEvents?.yield(.typed)
    }

    private func awaitTypedThenOk<T: Sendable>(_ pair: @escaping () async throws -> T) async throws -> T {
        typedOnMac = false
        let (stream, cont) = AsyncStream.makeStream(of: PairEvent.self)
        pairEvents = cont
        defer { pairEvents = nil }
        let task = Task { await cont.yield(.result(Result<any Sendable, Error> { try await pair() })) }
        defer { task.cancel() }
        var typed = false
        var accepted: T?
        // Save only after BOTH the computer's ok and the user's "I typed it" tap, in either order.
        // Typing the code and pressing Return on the computer usually answers before the tap, so an
        // early ok is held until the tap. Only an ok faster than anyone can type is refused.
        for await ev in stream {
            switch ev {
            case .typed:
                typed = true
                if let v = accepted { return v }
            case let .result(r):
                let value = try r.get()
                guard let v = value as? T else { throw BridgeError.badResponse }
                if typed { return v }
                if let shown = sasShownAt, Date().timeIntervalSince(shown) < Self.minTypingTime {
                    throw PairingError.answeredTooSoon
                }
                accepted = v
            }
        }
        throw BridgeError.closed
    }

    /// Unpairs the SELECTED machine only: its record and its three keys. Other machines stay paired.
    func unpair() {
        if isDemo { leaveDemo(); return }
        guard let link = current else { return }
        remove(link, tellBridge: true)
    }

    // MARK: Demo (strangers and App Review, no computer needed)

    /// Shows the app with MockBridge's sample machine. Only from the pairing screen with nothing paired,
    /// so demo data never mixes with a real machine. The demo machine is never the watch's machine.
    func startDemo() {
        guard links.isEmpty, !isMock, !machinesUnreadable else { return }
        isMock = true
        isDemo = true
        gate.forceUnlock()
        selectedSlot = nil
        links = [MachineLink(slot: MockBridge.demoSlot, paired: MockBridge.pairedMac)]
        connectIfReady()
    }

    /// Back to the pairing screen. Real machines (none while the demo runs) load from the Keychain again.
    func leaveDemo() {
        guard isDemo else { return }
        takeover?.end(.disconnected)
        takeover = nil
        takeoverShown = false
        takeoverSheet = nil
        for l in links {
            l.bridge?.stop()
            l.bridge = nil
            l.resetLiveState()
        }
        links = []
        selectedSlot = nil
        primarySlot = nil
        isDemo = false
        isMock = false
        gate.lock()
        loadMachines()
        loadRecents()
        syncWatchMachine()
    }

    private func remove(_ link: MachineLink, tellBridge: Bool, keepPrimary: Bool = false) {
        let wasPrimary = link === primary
        if let old = link.bridge {
            Task {
                // Tell the bridge to drop this phone's push tokens first, then close.
                if tellBridge {
                    (old as? BridgeClient)?.clearRelayPush()
                    _ = try? await old.request(.pushUnregister(kind: nil))
                }
                old.stop()
            }
        }
        if !isMock { removePushKey(of: link) }
        link.bridge = nil
        for a in link.approvals where wasPrimary { watch.resolveApproval(approvalId: a.approvalId) }
        link.resetLiveState()
        if !isMock {
            MachineStore.forget(slot: link.slot)
            DeviceKey.resetAll(slot: link.slot)
        }
        links.removeAll { $0 === link }
        if selectedSlot == link.slot {
            selectedSlot = nil
            if !isMock { UserDefaults.standard.removeObject(forKey: Self.selectedKey) }
        }
        if wasPrimary {
            // The watch and the Live Activity followed this machine. No other machine takes over.
            liveActivity.end()
            if !keepPrimary {
                storePromptAnswers(false)
                setPrimarySlot(nil)
            }
            watch.updateTree(groups: [], tabs: [], bridgeOnline: false)
        }
        syncWatchMachine()
    }

    // MARK: Frames (per machine: every terminal call names its machine, never the selection)

    func attach(session: String, on slot: String?, sink: @escaping (ScreenFrame) -> Void) {
        guard let link = link(slot: slot) else { return }
        link.frameSinks[session] = sink
        if let f = link.latestFrames[session] { sink(f) }
        link.bridge?.send(.subscribe(sessionId: session))
    }

    func detach(session: String, on slot: String?) {
        guard let link = link(slot: slot) else { return }
        link.frameSinks[session] = nil
        link.bridge?.send(.unsubscribe(sessionId: session))
    }

    // MARK: Watch prompt answers (PLAN "Security tradeoff", default OFF)

    private static let promptAnswersKey = "watch-prompt-answers"

    /// "Answer Claude prompts from watch". OFF unless the user turned it on with Face ID.
    /// Kept in the Keychain (this device only), so a backup restore or another app can't turn it on.
    private(set) var watchPromptAnswers: Bool = Keychain.get(AppModel.promptAnswersKey) == Data([1])

    /// His own quick replies (Settings → Quick replies), on the phone's chip row and on the watch.
    private(set) var customReplies: [String] = CustomReplies.load()

    func setCustomReplies(_ list: [String]) {
        CustomReplies.save(list)
        customReplies = CustomReplies.load()
        watch.customReplies = customReplies
        for l in links { syncWatchPolicy(l) }
    }

    /// Registers the quick replies and the prompt-answers setting with a bridge that enforces them on
    /// the watch's connection ("watch.policy", security audit finding 1). Only over a Face ID (full-scope)
    /// connection: after every auth (hello) and whenever either setting changes.
    private func syncWatchPolicy(_ link: MachineLink) {
        guard !isMock, link.features.contains(BridgeFeature.watchPolicy),
              let bridge = link.bridge as? BridgeClient, !bridge.watchScoped else { return }
        let req = WatchPolicyRule.request(presets: customReplies, promptAnswers: watchPromptAnswers)
        Task { _ = try? await bridge.request(req) }
    }

    /// Turning it on needs a fresh Face ID (never the reused unlock). Turning it off never asks.
    func setWatchPromptAnswers(_ on: Bool) async {
        // The demo skips Face ID, so it never touches this real, persisted setting.
        guard !isDemo else { return }
        if on && !isMock {
            // Biometrics only, fresh context: a passcode alone must not switch this on.
            let ctx = LAContext()
            ctx.touchIDAuthenticationAllowableReuseDuration = 0
            ctx.localizedFallbackTitle = ""
            var err: NSError?
            guard ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) else {
                errorMessage = "Not turned on: this needs Face ID. \(err?.localizedDescription ?? "")"
                return
            }
            do {
                try await ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics,
                                             localizedReason: "Let your Apple Watch answer Claude Code's permission prompts")
            } catch {
                errorMessage = "Not turned on: \(error.localizedDescription)"
                return
            }
        }
        storePromptAnswers(on)
    }

    private func storePromptAnswers(_ on: Bool) {
        if on { try? Keychain.set(Data([1]), for: Self.promptAnswersKey) } else { Keychain.delete(Self.promptAnswersKey) }
        watchPromptAnswers = on
        watch.allowPromptAnswers = on
        if !isMock { ApprovalNotifier.registerCategories(promptAnswers: on) }
        for l in links { syncWatchPolicy(l) }
    }

    /// Yes or No from a "A terminal needs you" notification (phone or watch, device unlocked). Yes only for
    /// an alert that carries the alerted prompt's hash (bridge "push.prompt") and, when the sealed push
    /// named the tool, only for a read-only one (PromptPush). Reads the pane fresh, parses Claude's dialog
    /// like the watch does, and answers only while that dialog still has the alerted hash, sending that
    /// hash with `via: "push"`, so the bridge refuses a prompt that changed or is not read-only. Without a
    /// pushed hash (older bridge) only No is sent, with the hash of the dialog on screen. Only Yes and No,
    /// never "don't ask again". Returns an error or nil.
    func answerPrompt(_ ref: PushRef, yes: Bool) async -> String? {
        guard watchPromptAnswers else { return "Turn on Answer Claude prompts from watch in Clusty settings." }
        guard let machineId = ref.machineId, let sid = ref.sessionId else { return "This alert names no pane." }
        let alerted = PromptAnswerRule.alertedHash(ref)
        if yes && !PromptAnswerRule.mayAnswerYes(ref) { return PromptPush.openToApprove + "." }
        // In the background only the watch's machine can connect (watch key). In the foreground any can.
        let link: MachineLink?
        if UIApplication.shared.applicationState == .active {
            link = self.link(machineId: machineId)
        } else {
            link = await watchLink(machineId)
        }
        guard let link, let bridge = link.bridge, link.connection.isOnline else { return "Open Clusty to answer, your computer is not reachable from the background." }
        do {
            let rows = try await screenRows(sid, on: link)
            guard let dialog = PromptMenu.parseDialog(rows) else { return "Claude is not asking anymore, or the prompt does not fit. Open Clusty." }
            if let alerted, dialog.hash != alerted { return "The prompt changed. Nothing was sent." }
            let hash = alerted ?? dialog.hash
            let via = alerted != nil && link.features.contains(BridgeFeature.pushPrompt) ? "push" : nil
            if yes {
                guard let opt = dialog.answerable.first(where: { $0.text == "Yes" }) else { return "This prompt has no plain Yes. Open Clusty." }
                _ = try await bridge.request(.input(sessionId: sid, text: String(opt.number), requireClaude: true, expect: WatchExpect.waiting, dialogHash: hash, via: via))
            } else {
                _ = try await bridge.request(.key(sessionId: sid, key: .esc, requireClaude: true, expect: WatchExpect.waiting, dialogHash: hash, via: via))
            }
            return nil
        } catch {
            switch (error as? BridgeError)?.code {
            case "E_TARGET_CHANGED": return "The prompt changed. Nothing was sent."
            case "E_OPEN_TO_APPROVE": return PromptPush.openToApprove + "."
            default: return error.localizedDescription
            }
        }
    }

    /// A watch quick reply as a request (primary machine), so a refusal (`E_TARGET_CHANGED`) reaches the watch.
    private func quickReply(_ session: String, _ req: ClientRequest, machineId: String) async {
        guard let link = await watchLink(machineId) else {
            watch.quickReplyFailed(sessionId: session, code: "The watch follows another machine now. Nothing was sent.")
            return
        }
        guard let bridge = link.bridge else { watch.quickReplyFailed(sessionId: session, code: BridgeError.notConnected.localizedDescription); return }
        do {
            _ = try await bridge.request(req)
        } catch {
            watch.quickReplyFailed(sessionId: session, code: (error as? BridgeError)?.code ?? error.localizedDescription)
        }
    }

    // MARK: Requests (to the selected machine)

    func input(_ session: String, _ text: String, on slot: String?) { link(slot: slot)?.bridge?.send(.input(sessionId: session, text: text)) }
    func key(_ session: String, _ key: TermKey, on slot: String?) { link(slot: slot)?.bridge?.send(.key(sessionId: session, key: key)) }

    /// Sends composer text, then enter. A short pause between them: an Enter right behind a long chunk
    /// (several attachment paths) can be folded into Claude Code's paste and land as a newline.
    func submit(_ session: String, _ text: String, on slot: String?) {
        guard !text.isEmpty else { key(session, .enter, on: slot); return }
        input(session, text, on: slot)
        Task {
            try? await Task.sleep(for: .milliseconds(text.count > 200 ? 300 : 150))
            key(session, .enter, on: slot)
        }
    }

    /// Composer drafts per machine and tab. Not observed itself: each draft is observable.
    @ObservationIgnored private var drafts: [String: UploadQueue] = [:]
    func draft(_ tabId: String, on slot: String) -> UploadQueue {
        let k = slot + "|" + tabId
        if let d = drafts[k] { return d }
        let d = UploadQueue()
        d.uploader = { [weak self] url, name in
            guard let self else { throw BridgeError.notConnected }
            return try await self.upload(fileURL: url, filename: name, on: slot)
        }
        drafts[k] = d
        return d
    }

    func refresh() async {
        guard let link = current, let bridge = link.bridge else { return }
        if let data = try? await bridge.request(.snapshot), let t = try? JSONDecoder().decode(Tree.self, from: data) {
            apply(t, to: link)
        }
    }

    /// A tab the home screen should open next, on its machine (set after `tab.create` or a push tap).
    var openTabRequest: TabRef?
    /// A server health alert was opened: AppNav shows the Server tab.
    var openServerRequest = false

    /// Runs a mutating request (on `slot`, default the selected machine) and surfaces any error as an alert.
    @discardableResult
    func perform(_ req: ClientRequest, on slot: String? = nil) async -> Data? {
        guard let bridge = link(slot: slot)?.bridge else { return nil }
        do {
            return try await bridge.request(req)
        } catch {
            showError(error)
            return nil
        }
    }

    /// Runs a request and hands a failure back instead of showing it: for a sheet that stays open and
    /// shows the alert itself (the app-wide alert can't present over a sheet that is still closing).
    func attempt(_ req: ClientRequest, on slot: String? = nil) async -> AppAlert? {
        guard let bridge = link(slot: slot)?.bridge else { return AppAlert(BridgeError.notConnected) }
        do {
            _ = try await bridge.request(req)
            return nil
        } catch {
            return AppAlert(error)
        }
    }

    /// The app-wide alert for a failed request: the bridge's own sentence, titled for what went wrong.
    func showError(_ error: Error, message: String? = nil) {
        errorTitle = TerminalErrors.title(code: (error as? BridgeError)?.code)
        errorMessage = message ?? error.localizedDescription
    }

    /// Creates a tab on `slot` (default the selected machine) and opens its terminal as soon as the tree
    /// shows it. With `claude` the bridge starts Claude Code in it (it trusts the folder itself only under
    /// ~/code), with `resume` as `claude --continue`. Returns the new tab's id, nil when it failed.
    /// `provider` (ROUND8 B): any agent CLI the machine has. Claude goes out as `claude: true` (every
    /// bridge knows it), another provider as `tab.create {provider}`.
    /// `failed`: a sheet that stays open shows the error itself. Without it the app-wide alert does.
    @discardableResult
    func createTab(groupId: String?, cwd: String?, command: String?, claude: Bool = false, account: String? = nil,
                   resume: Bool = false, provider: String? = nil, on slot: String? = nil,
                   failed: ((AppAlert) -> Void)? = nil) async -> String? {
        guard let link = link(slot: slot), let bridge = link.bridge else {
            if let failed { failed(AppAlert(BridgeError.notConnected)) } else { errorMessage = BridgeError.notConnected.localizedDescription }
            return nil
        }
        let agent = AgentProvider.clean(provider) ?? (claude ? AgentProvider.claude : nil)
        let isClaude = agent == AgentProvider.claude
        if let agent { remember(provider: agent, account: account, on: link) }
        let pending = PendingCreate(before: Set(link.tree.tabs.map(\.id)), groupId: groupId, claude: agent != nil, provider: agent)
        link.pendingCreate = pending
        defer { if link.pendingCreate?.token == pending.token { link.pendingCreate = nil } }
        // The bridge refuses an agent together with command, so never send both.
        let name = AgentProvider.label(agent ?? AgentProvider.claude)
        let data: Data
        do {
            if let agent, !isClaude {
                data = try await bridge.request(.tabCreateAgent(groupId: groupId, cwd: cwd, provider: agent, account: account, resume: resume))
            } else {
                data = try await bridge.request(.tabCreate(groupId: groupId, cwd: cwd, command: isClaude ? nil : command, profile: nil,
                                                           claude: isClaude, account: isClaude ? account : nil, resume: isClaude && resume))
            }
        } catch let e as BridgeError where agent != nil && (e.isTimeout || e.isClosed) {
            // The bridge may still be waiting for the shell and then start the agent: never retry (that
            // would open a second tab). Show the new tab when that machine's tree has it.
            if let data = try? await bridge.request(.snapshot), let t = try? JSONDecoder().decode(Tree.self, from: data) { apply(t, to: link) }
            notice = Notice(level: "info", text: isClaude
                ? "Claude may still be starting in a new tab on \(label(for: link)). It shows up in the list when it's ready. If its folder isn't under ~/code, answer Claude's trust prompt in that tab."
                : "\(name) may still be starting in a new tab on \(label(for: link)). It shows up in the list when it's ready.")
            return nil
        } catch {
            if let opened = link.pendingCreate?.opened {
                claudeBooting[TabRef(slot: link.slot, tabId: opened)] = nil
                bootingProvider[TabRef(slot: link.slot, tabId: opened)] = nil
            }
            let message = agent.flatMap { AgentProvider.startError(code: (error as? BridgeError)?.code, provider: $0) }
            if let failed { failed(AppAlert(error, message: message)) } else { showError(error, message: message) }
            return nil
        }
        guard let reply = try? JSONDecoder().decode(TabCreateReply.self, from: data), let id = reply.tabId else { return nil }
        if isClaude, reply.trusted == false, let sid = reply.sessionId { link.trustPrompts.insert(sid) }
        if let agent, let dir = reply.cwd ?? cwd {
            let acct = reply.account ?? account
            recordRecent(cwd: dir, account: acct, label: accountLabel(acct, provider: agent, on: link), groupId: groupId,
                         provider: AgentProvider.clean(reply.provider) ?? agent, on: link)
        }
        if tab(id, on: link.slot) == nil { await refresh(link) }
        let opened = link.pendingCreate?.opened
        if let opened, opened != id {
            claudeBooting[TabRef(slot: link.slot, tabId: opened)] = nil
            bootingProvider[TabRef(slot: link.slot, tabId: opened)] = nil
        }
        if let agent, tab(id, on: link.slot)?.sessions.contains(where: { $0.agentProvider != nil }) != true {
            claudeBooting[TabRef(slot: link.slot, tabId: id)] = Date()
            bootingProvider[TabRef(slot: link.slot, tabId: id)] = agent
        }
        if opened != id { openTabRequest = TabRef(slot: link.slot, tabId: id) }
        return id
    }

    private func refresh(_ link: MachineLink) async {
        guard let bridge = link.bridge else { return }
        if let data = try? await bridge.request(.snapshot), let t = try? JSONDecoder().decode(Tree.self, from: data) {
            apply(t, to: link)
        }
    }

    /// The first tab that was not there when `tab.create` went out (in the asked group) is the new one:
    /// open it now, while Claude boots, instead of after the bridge's reply.
    private func openPendingCreate(_ t: Tree, on link: MachineLink) {
        guard let p = link.pendingCreate, p.opened == nil,
              let new = t.tabs.first(where: { !p.before.contains($0.id) && (p.groupId == nil || $0.groupId == p.groupId) }) else { return }
        link.pendingCreate?.opened = new.id
        let ref = TabRef(slot: link.slot, tabId: new.id)
        if p.claude && !new.sessions.contains(where: { $0.agentProvider != nil }) {
            claudeBooting[ref] = Date()
            bootingProvider[ref] = p.provider
        }
        openTabRequest = ref
    }

    /// Starts Claude Code in a tab that is not running it (`resume`: `claude --continue`). Throws the
    /// bridge's refusal (`E_ALREADY_CLAUDE` and others) so the terminal screen can show it inline.
    func startClaude(_ session: String, on slot: String?, account: String? = nil, resume: Bool = false) async throws {
        try await startAgent(session, provider: AgentProvider.claude, on: slot, account: account, resume: resume)
    }

    /// Starts an agent CLI in a tab that runs none (ROUND8 B). Claude goes out as `claude.start` (older
    /// bridges know only that), another provider as `agent.start {provider}`. Throws the bridge's refusal.
    func startAgent(_ session: String, provider: String, on slot: String?, account: String? = nil, resume: Bool = false) async throws {
        guard let link = link(slot: slot), let bridge = link.bridge else { throw BridgeError.notConnected }
        let p = AgentProvider.clean(provider) ?? AgentProvider.claude
        remember(provider: p, account: account, on: link)
        let req: ClientRequest = p == AgentProvider.claude
            ? .claudeStart(sessionId: session, account: account, resume: resume)
            : .agentStart(sessionId: session, provider: p, account: account, resume: resume)
        let reply = try await bridge.request(req, as: ClaudeStartReply.self)
        if p == AgentProvider.claude, reply.trusted == false { link.trustPrompts.insert(session) }
        let tab = link.tree.tabs.first { $0.sessions.contains { $0.id == session } }
        if let dir = reply.cwd ?? tab?.sessions.first(where: { $0.id == session })?.cwd {
            let acct = reply.account ?? account
            recordRecent(cwd: dir, account: acct, label: accountLabel(acct, provider: p, on: link), groupId: tab?.groupId,
                         provider: AgentProvider.clean(reply.provider) ?? p, on: link)
        }
    }

    // MARK: Claude shortcuts (ROUND4)

    /// Tabs that were just asked to start Claude, until the tree shows it (or 25 s passed).
    private(set) var claudeBooting: [TabRef: Date] = [:]
    /// Which agent CLI those tabs are booting (ROUND8 B), for "Starting Codex…".
    private(set) var bootingProvider: [TabRef: String] = [:]

    func bootingProvider(_ tabId: String, on slot: String) -> String? { bootingProvider[TabRef(slot: slot, tabId: tabId)] }

    func isClaudeBooting(_ tabId: String, on slot: String) -> Bool {
        guard let at = claudeBooting[TabRef(slot: slot, tabId: tabId)] else { return false }
        return Date().timeIntervalSince(at) < 25
    }

    /// The machine's recent Claude folders, newest first, at most 6 (tree Claude tabs plus starts from here).
    func claudeRecents(on slot: String?) -> [ClaudeRecent] { link(slot: slot)?.recents ?? [] }

    /// A recent's account, only when that machine still has it (else the bridge's default account).
    private func usableAccount(_ id: String?, provider: String = AgentProvider.claude, on slot: String?) -> String? {
        guard let id else { return nil }
        return agentAccounts(provider, on: slot).contains { $0.id == id } ? id : nil
    }

    /// One tap: a new tab with Claude in a recent folder, in its old group when that still exists, opened
    /// at once. Also what the watch's "New Claude" row and App Shortcuts end up calling.
    @discardableResult
    func newClaude(in recent: ClaudeRecent, on slot: String?, resume: Bool = false) async -> String? {
        await newAgent(in: recent, provider: recent.providerId, on: slot, resume: resume)
    }

    /// The + menu (ROUND8 B): a new tab with `provider` in a recent folder. The recent's own account when
    /// it was that provider's and still exists, else the provider's last account on that machine.
    @discardableResult
    func newAgent(in recent: ClaudeRecent, provider: String, on slot: String?, resume: Bool = false) async -> String? {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        let gid = recent.groupId.flatMap { g in group(g, on: slot)?.id }
        let own = recent.providerId == provider ? usableAccount(recent.account, provider: provider, on: slot) : nil
        return await createTab(groupId: gid, cwd: recent.cwd, command: nil, account: own ?? startAccount(for: provider, on: slot),
                               resume: resume, provider: provider, on: slot)
    }

    /// The watch names a recent by id only. Unknown ids do nothing.
    @discardableResult
    func newClaude(recentId: String, on slot: String?) async -> String? {
        guard let r = ClaudeRecents.claudeOnly(claudeRecents(on: slot)).first(where: { $0.id == recentId }) else { return nil }
        return await newClaude(in: r, on: slot)
    }

    /// "New Claude here": same folder, group and account as the tab it was asked from.
    @discardableResult
    func newClaudeBeside(_ tabId: String, session: TermSession?, on slot: String) async -> String? {
        let t = tab(tabId, on: slot)
        // The same agent as the tab (ROUND8 B), else the one used last on this machine.
        let provider = session?.agentProvider ?? lastProvider(on: slot) ?? AgentProvider.claude
        let acct = usableAccount(session?.account?.id, provider: provider, on: slot) ?? startAccount(for: provider, on: slot)
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        return await createTab(groupId: t?.groupId, cwd: session?.cwd, command: nil, account: acct, provider: provider, on: slot)
    }

    /// Exit Claude: `/exit` and Enter, leaving the shell. A working Claude is interrupted first and an
    /// open dialog is dismissed first (esc), so Enter never answers a permission prompt. Any unsent
    /// draft is cleared first, so Enter never sends it.
    func exitClaude(_ session: String, on slot: String?, interrupt: Bool) async {
        if interrupt {
            key(session, .esc, on: slot)
            try? await Task.sleep(for: .milliseconds(700))
        }
        await claudeCommand(session, "/exit", on: slot)
    }

    /// A slash command for Claude Code's prompt (chips, the actions sheet, Exit). The prompt may hold
    /// an unsent draft (typed directly, or an uploaded file's path): the command would append to it and
    /// Enter would send both. So the draft goes first.
    func claudeCommand(_ session: String, _ command: String, on slot: String?) async {
        await clearClaudeDraft(session, on: slot)
        submit(session, command, on: slot)
    }

    /// Ctrl+E (end of the line), then Ctrl+U three times: Claude Code's "delete from cursor to line
    /// start", which crosses lines when repeated (code.claude.com/docs/en/interactive-mode). On an empty
    /// prompt it does nothing. Not Ctrl+C: on an empty prompt that arms "press again to exit", and it
    /// interrupts a working Claude. Not Esc Esc: on an empty prompt that opens the rewind menu. The draft
    /// stays recoverable with Ctrl+Y. Sent as separate inputs, then a short pause before the command.
    func clearClaudeDraft(_ session: String, on slot: String?) async {
        for byte in Self.draftClearBytes { input(session, byte, on: slot) }
        try? await Task.sleep(for: .milliseconds(250))
    }

    nonisolated static let draftClearBytes = ["\u{05}", "\u{15}", "\u{15}", "\u{15}"]

    /// Claude tabs on a machine in Home's manual order (group order, then tab order), for header swipes.
    func claudeTabs(on slot: String) -> [TermTab] {
        guard let t = link(slot: slot)?.tree else { return [] }
        let groupPos = Dictionary(t.groups.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        return t.tabs.filter { $0.sessions.contains(where: \.isClaude) }
            .sorted { (groupPos[$0.groupId ?? ""] ?? Int.max, $0.index) < (groupPos[$1.groupId ?? ""] ?? Int.max, $1.index) }
    }

    private func loadRecents() {
        let book = ClaudeRecents.load()
        for l in links { l.recents = book.machines[l.machineId]?.items ?? [] }
    }

    private func saveRecents(_ link: MachineLink) {
        // Demo folders stay in memory: never in the store, Home Screen quick actions or App Shortcuts.
        guard !isDemo else { return }
        if link === primary { syncWatchRecents() }
        var book = ClaudeRecents.load()
        book.machines[link.machineId] = .init(name: label(for: link), items: link.recents)
        ClaudeRecents.save(book)
        if link === current { updateQuickActions() }
        PajamaShortcuts.updateAppShortcutParameters()
    }

    private func foldRecents(_ t: Tree, into link: MachineLink) {
        let merged = ClaudeRecents.merge(link.recents, ClaudeRecents.seen(in: t, activity: link.lastActivity))
        guard merged != link.recents else { return }
        link.recents = merged
        saveRecents(link)
    }

    private func recordRecent(cwd: String, account: String?, label: String?, groupId: String?, provider: String? = nil, on link: MachineLink) {
        let r = ClaudeRecent(cwd: cwd, account: account, accountLabel: label, groupId: groupId, at: Date().timeIntervalSince1970, provider: provider)
        let merged = ClaudeRecents.merge(link.recents, [r])
        guard merged != link.recents else { return }
        link.recents = merged
        saveRecents(link)
    }

    private func updateQuickActions() {
        guard !isDemo, !isMock || LaunchOptions.screen == nil else { return }
        let waiting = links.flatMap(\.tree.tabs).filter { $0.claude?.status == .waiting }.count
        QuickActions.update(lastFolder: current.flatMap { ClaudeRecents.claudeOnly($0.recents).first }?.folderName, waiting: waiting)
    }

    /// Carries out a Home Screen icon or App Shortcut once Face ID passed and the machine's tree is in.
    func runPendingShortcut() {
        let inbox = ShortcutInbox.shared
        guard let action = inbox.pending, gate.isUnlocked else { return }
        if Date().timeIntervalSince(inbox.since) > 60 {
            inbox.pending = nil
            notice = Notice(level: "info", text: "Your computer didn't answer in time, so the shortcut was skipped.")
            return
        }
        switch action {
        case .openWaiting:
            let ready = links.filter(\.hasSnapshot)
            guard !ready.isEmpty else { return }
            // The selected machine first, then the others. Within one, the longest-waiting tab.
            let ordered = ready.filter { $0 === current } + ready.filter { $0 !== current }
            for l in ordered {
                let waiting = l.tree.tabs.filter { $0.claude?.status == .waiting }
                    .sorted { (l.lastActivity[$0.id] ?? .distantPast) < (l.lastActivity[$1.id] ?? .distantPast) }
                if let t = waiting.first {
                    inbox.pending = nil
                    select(l)
                    openTabRequest = TabRef(slot: l.slot, tabId: t.id)
                    return
                }
            }
            guard ready.count == links.count else { return }
            inbox.pending = nil
            notice = Notice(level: "info", text: "No Claude is waiting on you.")
        case .newClaudeLast:
            guard let l = current, l.hasSnapshot, l.connection.isOnline else { return }
            inbox.pending = nil
            guard let r = ClaudeRecents.claudeOnly(l.recents).first else {
                notice = Notice(level: "info", text: "No recent Claude folder yet. Hold + to start one.")
                return
            }
            Task { await newClaude(in: r, on: l.slot) }
        case let .newClaude(machineId, recentId):
            guard let l = link(machineId: machineId) else {
                inbox.pending = nil
                notice = Notice(level: "info", text: "That folder belongs to a machine this iPhone no longer knows.")
                return
            }
            guard l.hasSnapshot, l.connection.isOnline else { return }
            inbox.pending = nil
            guard let r = ClaudeRecents.claudeOnly(l.recents).first(where: { $0.id == recentId }) else {
                notice = Notice(level: "info", text: "That folder is no longer in your recent Claude folders.")
                return
            }
            select(l)
            Task { await newClaude(in: r, on: l.slot) }
        }
    }

    // MARK: Briefing (ROUND5)

    /// The bridge builds the briefing (`agent.brief.get`) and pushes `agent.brief` when an item changes state.
    func supportsBrief(on slot: String?) -> Bool { link(slot: slot)?.features.contains(BridgeFeature.brief) ?? false }
    func brief(on slot: String?) -> Briefing? { link(slot: slot)?.brief }
    func briefError(on slot: String?) -> String? { link(slot: slot)?.briefError }

    /// On connect, on pull to refresh and when the Briefing opens. Pushes keep it current in between.
    func loadBrief(_ link: MachineLink) async {
        guard let bridge = link.bridge, link.features.contains(BridgeFeature.brief) else { return }
        do {
            let b = try await bridge.request(.agentBriefGet, as: Briefing.self)
            acceptBrief(b, on: link)
        } catch {
            link.briefError = error.localizedDescription
        }
    }

    /// A reply or push for this machine, unless it is older than the one shown: a slow `agent.brief.get` reply
    /// (the bridge waits up to 3 s for summaries) can land after a newer push and must not undo it.
    private func acceptBrief(_ b: Briefing, on link: MachineLink) {
        if let m = b.machine, m.id != link.machineId { return }
        if let new = b.generatedAt, let shown = link.brief?.generatedAt, new < shown { return }
        link.brief = b
        link.briefError = nil
    }

    func loadBrief(on slot: String?) async {
        guard let link = link(slot: slot) else { return }
        await loadBrief(link)
    }

    /// "Ask Yap Lord what's going on": the existing `agent.say` on the briefing's machine.
    func askYapLordBrief(on slot: String?) async -> Bool {
        await perform(.agentSay(text: "What's going on?", source: "phone"), on: slot) != nil
    }

    // MARK: Claude accounts and usage (ROUND3)

    /// The Claude accounts of a machine for the Start Claude picker. Empty for a bridge without
    /// accounts: then the picker is hidden and the bridge uses its default account.
    func claudeAccounts(on slot: String?) -> [AccountUsage] {
        guard let link = link(slot: slot), link.features.contains("accounts") else { return [] }
        return link.usage
    }

    /// The account the picker preselects on a machine: the last one used there, if it still exists.
    func lastAccount(on slot: String?) -> String? {
        guard let link = link(slot: slot) else { return nil }
        let id = UserDefaults.standard.string(forKey: Self.accountKey(link))
        return link.usage.contains { $0.id == id } ? id : link.usage.first?.id
    }

    private func rememberAccount(_ id: String?, on link: MachineLink) {
        guard let id else { return }
        UserDefaults.standard.set(id, forKey: Self.accountKey(link))
        if link === primary { syncWatchUsage() }
    }

    private static func accountKey(_ link: MachineLink) -> String { "claude.account.\(link.machineId)" }

    // MARK: Agent providers (ROUND8 B)

    /// The agent CLIs a machine can start, in the bridge's order. A bridge without "providers" starts Claude only.
    func providers(on slot: String?) -> [ProviderInfo] {
        guard let link = link(slot: slot) else { return [] }
        return link.providers ?? [ProviderInfo(id: AgentProvider.claude, label: "Claude", accounts: link.features.contains("accounts"))]
    }

    /// The provider Start and + use on a tap: the last one used on this machine while it is still
    /// installed, else Claude, else the first installed one. Nil when the machine has none.
    func lastProvider(on slot: String?) -> String? {
        let list = providers(on: slot).map(\.id)
        guard let link = link(slot: slot) else { return list.first }
        let stored = UserDefaults.standard.string(forKey: Self.providerKey(link))
        if let stored, list.contains(stored) { return stored }
        return list.contains(AgentProvider.claude) ? AgentProvider.claude : list.first
    }

    /// The accounts a provider can start on. Claude: the machine's registry with usage. Codex: Main plus
    /// every Codex account the tree or the recents showed (the bridge sends no Codex account list).
    /// Others have one login per machine: empty.
    func agentAccounts(_ provider: String, on slot: String?) -> [AgentAccountChoice] {
        guard let link = link(slot: slot) else { return [] }
        switch provider {
        case AgentProvider.claude:
            return claudeAccounts(on: slot).map { a in
                AgentAccountChoice(id: a.id, label: a.label, detail: a.fiveHour.map { "5h \(Int($0.pct.rounded()))%" })
            }
        case AgentProvider.codex:
            guard providers(on: slot).first(where: { $0.id == provider })?.accounts == true else { return [] }
            var out = [AgentAccountChoice(id: "main", label: "Main")]
            let seen = link.tree.tabs.flatMap(\.sessions).filter { $0.agentProvider == provider }
                .compactMap { s in s.account.flatMap { a in a.id.map { AgentAccountChoice(id: $0, label: a.label.isEmpty ? $0 : a.label) } } }
            let recent = link.recents.filter { $0.providerId == provider }
                .compactMap { r in r.account.map { AgentAccountChoice(id: $0, label: r.accountLabel ?? $0) } }
            for a in seen + recent where !out.contains(where: { $0.id == a.id }) { out.append(a) }
            return out
        default:
            return []
        }
    }

    /// The account a tap starts `provider` on: the last one used for it there, when the machine still has it.
    /// Nil (the bridge's main account) with fewer than two accounts.
    func startAccount(for provider: String, on slot: String?) -> String? {
        let list = agentAccounts(provider, on: slot)
        guard list.count > 1, let link = link(slot: slot) else { return nil }
        let key = provider == AgentProvider.claude ? Self.accountKey(link) : Self.agentAccountKey(link, provider)
        let id = UserDefaults.standard.string(forKey: key)
        return list.contains { $0.id == id } ? id : list.first?.id
    }

    /// Remembers the provider and, when given, its account on that machine (Start and + use them next).
    private func remember(provider: String, account: String?, on link: MachineLink) {
        UserDefaults.standard.set(provider, forKey: Self.providerKey(link))
        if provider == AgentProvider.claude {
            rememberAccount(account, on: link)
        } else if let account {
            UserDefaults.standard.set(account, forKey: Self.agentAccountKey(link, provider))
        }
    }

    private func accountLabel(_ id: String?, provider: String, on link: MachineLink) -> String? {
        guard let id else { return nil }
        if provider == AgentProvider.claude { return link.usage.first { $0.id == id }?.label }
        return agentAccounts(provider, on: link.slot).first { $0.id == id }?.label
    }

    private static func providerKey(_ link: MachineLink) -> String { "agent.provider.\(link.machineId)" }
    private static func agentAccountKey(_ link: MachineLink, _ provider: String) -> String { "agent.account.\(provider).\(link.machineId)" }

    // MARK: Yap Lord brain (ROUND8 C)

    /// The selected machine's brain: from hello, then every agent.status and agent.brain reply.
    var brain: BrainChoice? { current?.brain }
    /// True when the bridge reports a brain (it supports agent.brain.get and set).
    var brainSwitchable: Bool { current?.brainSupported ?? false }
    var brains: [BrainOption] { current?.brains ?? [] }
    var brainBusy: Bool { current?.brainBusy ?? false }

    func loadBrains() async {
        guard let link = current else { return }
        await loadBrains(link)
    }

    private func loadBrains(_ link: MachineLink) async {
        guard let bridge = link.bridge, link.brainSupported else { return }
        do {
            let r = try await bridge.request(.agentBrainGet, as: BrainReply.self)
            link.brain = r.current
            link.brains = r.available
        } catch let e as BridgeError where e.code == "E_NO_BRAIN" {
            link.brainSupported = false
        } catch {}
    }

    /// Switches Yap Lord's brain on the selected machine. The header shows the bridge's answer, never a guess.
    func setBrain(_ option: BrainOption) async {
        guard let link = current, let bridge = link.bridge, !option.needsKey, !link.brainBusy else { return }
        link.brainBusy = true
        defer { link.brainBusy = false }
        do {
            let r = try await bridge.request(.agentBrainSet(provider: option.provider, model: option.model), as: BrainReply.self)
            link.brain = r.current
            link.brains = r.available
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        } catch {
            let code = (error as? BridgeError)?.code
            errorMessage = BrainName.errorText(code: code) ?? error.localizedDescription
            if code == "E_NO_BRAIN" { link.brainSupported = false }
            await loadBrains(link)
        }
    }

    /// Usage of a machine's accounts, once on connect and on pull to refresh. Pushes keep it current.
    func loadUsage(_ link: MachineLink) async {
        guard let bridge = link.bridge, link.features.contains("usage") else { return }
        if let r = try? await bridge.request(.usageGet, as: UsageReport.self), r.machine == nil || r.machine?.id == link.machineId {
            link.usage = r.accounts
            link.usageLoaded = true
            if link === primary { syncWatchUsage() }
        }
    }

    func loadUsage(on slot: String?) async {
        guard let link = link(slot: slot) else { return }
        await loadUsage(link)
    }

    /// Server health of one machine: on connect, on pull to refresh, and when the Server tab opens. Pushes keep it current.
    /// Loads server health. Returns why it failed (for the Server tab's Retry), nil when it worked.
    @discardableResult
    func loadHealth(_ link: MachineLink) async -> String? {
        guard link.features.contains(BridgeFeature.health) else { return nil }
        guard let bridge = link.bridge, link.connection.isOnline else { return "Not connected to \(label(for: link))." }
        do {
            let r = try await bridge.request(.healthGet, as: HealthReport.self)
            guard r.machine == nil || r.machine?.id == link.machineId else { return "The answer came from another machine." }
            link.health = r
            syncWatchHealth()
            return nil
        } catch {
            return error.localizedDescription
        }
    }
    /// The watch shows the first machine that reports server health, whichever machine is primary.
    func syncWatchHealth() {
        guard let l = healthLinks.first, let r = l.health else { watch.updateHealth(nil); return }
        let failing = r.checks.filter { !$0.ok }
        var broken: [String] = []
        for c in failing where !broken.contains(c.service) { broken.append(c.service) }
        watch.updateHealth(WatchHealth(
            ok: failing.isEmpty, broken: broken,
            problems: failing.map { WatchHealthProblem(service: $0.service, check: $0.check, detail: $0.detail) },
            checkedAt: r.time.flatMap { ISO8601DateFormatter().date(from: $0) }, machine: l.name))
    }


    /// Some online machine can transcribe with OpenAI (`stt`): then voice asks for consent once.
    var canCloudTranscribe: Bool {
        links.contains { $0.connection.isOnline && $0.features.contains(BridgeFeature.stt) }
    }

    /// Machines whose bridge reports server health, in the order they were paired.
    var healthLinks: [MachineLink] { links.filter { $0.features.contains(BridgeFeature.health) } }

    /// Paired through the hosted relay (v2): no uploads, previews or screenshots yet.
    func isRelay(on slot: String?) -> Bool { link(slot: slot)?.paired.isRelay ?? false }
    func supportsScreenshot(on slot: String?) -> Bool { link(slot: slot)?.features.contains("mac.screenshot") ?? false }
    func supportsUsage(on slot: String?) -> Bool { link(slot: slot)?.features.contains("usage") ?? false }
    /// `hello.machine.features` of the selected machine (empty before its first hello).
    var features: Set<String> { current?.features ?? [] }
    /// Clipboard, open URL and screenshot: only a bridge on a Mac offers them (not Linux).
    func hasMacTools(on slot: String?) -> Bool { link(slot: slot)?.features.contains { $0.hasPrefix("mac.") } ?? false }
    /// The symbol for "Show on <machine>": a MacBook only for a bridge that says it runs on macOS.
    func machineSymbol(on slot: String?) -> String { link(slot: slot)?.os == "darwin" ? "macbook" : "desktopcomputer" }
    /// "Resume last" only where the bridge says it types `claude --continue` (an old one starts fresh).
    func supportsReplies(on slot: String?) -> Bool { link(slot: slot)?.features.contains(BridgeFeature.replies) ?? false }
    func supportsResume(on slot: String?) -> Bool { link(slot: slot)?.features.contains(BridgeFeature.resume) ?? false }
    func usageLoaded(on slot: String?) -> Bool { link(slot: slot)?.usageLoaded ?? false }
    func usage(on slot: String?) -> [AccountUsage] { link(slot: slot)?.usage ?? [] }

    /// The tab's account with its email, for tab details.
    func tabAccountDetails(_ session: String, on slot: String?) async -> TabAccountReply.Details? {
        guard let bridge = link(slot: slot)?.bridge else { return nil }
        return (try? await bridge.request(.tabAccount(sessionId: session), as: TabAccountReply.self))?.account
    }

    /// The visible rows of a session from a fresh frame. While the terminal screen is open the stream is
    /// live, so its latest frame is current. Otherwise subscribe just for one frame, then unsubscribe.
    func screenRows(_ session: String, on link: MachineLink) async throws -> [String] {
        guard let bridge = link.bridge else { throw BridgeError.notConnected }
        if link.frameSinks[session] != nil, let f = link.latestFrames[session] { return f.plainRows }
        link.latestFrames[session] = nil
        link.oneShotSubs[session, default: 0] += 1
        bridge.send(.subscribe(sessionId: session))
        defer {
            link.oneShotSubs[session, default: 1] -= 1
            if link.oneShotSubs[session] == 0 { link.oneShotSubs[session] = nil }
            // The terminal screen (or another one-shot read) may hold it now: then it stays.
            if link.frameSinks[session] == nil && link.oneShotSubs[session] == nil { link.bridge?.send(.unsubscribe(sessionId: session)) }
        }
        let timeout = Task { [weak link] in
            try await Task.sleep(for: .seconds(5))
            link?.frameWaiters.removeValue(forKey: session)?.forEach { $0.resume(throwing: BridgeError.timeout) }
        }
        defer { timeout.cancel() }
        let frame = try await withCheckedThrowingContinuation { link.frameWaiters[session, default: []].append($0) }
        return frame.plainRows
    }

    /// Claude's recent answers in a tab as source text (nil when the bridge has no `replies`).
    func replies(_ session: String, on slot: String?) async throws -> [ClaudeReply]? {
        guard let l = link(slot: slot), l.features.contains(BridgeFeature.replies), let bridge = l.bridge else { return nil }
        return try await bridge.request(.replies(sessionId: session), as: RepliesReply.self).replies
    }

    func scrollback(_ session: String, on slot: String?, lines: Int = 2000) async throws -> [String] {
        guard let bridge = link(slot: slot)?.bridge else { throw BridgeError.notConnected }
        return try await bridge.request(.scrollback(sessionId: session, lines: lines), as: ScrollbackReply.self).lines
    }

    /// A reply that names another machine than the one asked is refused (machine.id = its pinned cert).
    private func sameMachine(_ m: MachineRef?, _ link: MachineLink) throws {
        if let m, m.id != link.machineId { throw BridgeError.badResponse }
    }

    func ports(on slot: String?) async throws -> [PortInfo] {
        guard let link = link(slot: slot), let bridge = link.bridge else { throw BridgeError.notConnected }
        let r = try await bridge.request(.portsList, as: PortsReply.self)
        try sameMachine(r.machine, link)
        return r.ports
    }

    /// Whether this machine has a prompts folder (hello feature), so the composer shows the button.
    func hasPrompts(on slot: String?) -> Bool {
        guard let l = link(slot: slot) else { return false }
        return l.connection.isOnline && l.features.contains(BridgeFeature.prompts)
    }

    /// The machine's saved prompts, read fresh from its folder each time.
    func prompts(on slot: String?) async throws -> [SavedPrompt] {
        guard let link = link(slot: slot), let bridge = link.bridge else { throw BridgeError.notConnected }
        return try await bridge.request(.promptsList, as: PromptsReply.self).prompts
    }

    func openPort(_ port: Int, on slot: String?) async throws -> URL {
        guard let link = link(slot: slot), let bridge = link.bridge else { throw BridgeError.notConnected }
        let r = try await bridge.request(.portsOpen(port: port), as: OpenPortReply.self)
        try sameMachine(r.machine, link)
        guard let url = URL(string: r.url) else { throw BridgeError.badResponse }
        return url
    }

    // MARK: Mac actions (macOS bridges only, on the machine the panel was opened for)

    func macClipboardSet(_ text: String, on slot: String?) async throws {
        guard let bridge = link(slot: slot)?.bridge else { throw BridgeError.notConnected }
        _ = try await bridge.request(.macClipboardSet(text: text))
    }

    /// Face ID (that machine's approval key, fresh context) over a one-time bridge challenge.
    private func macSignature(_ action: String, reason: String, link: MachineLink) async throws -> (String, String) {
        guard let bridge = link.bridge else { throw BridgeError.notConnected }
        let ch = try await bridge.request(.macChallenge(action: action), as: MacChallenge.self)
        if isMock { return (ch.challengeId, "mock") }
        let sig = try await ApprovalSigner.signMac(challengeId: ch.challengeId, nonce: ch.nonce, action: action, reason: reason, slot: link.slot)
        return (ch.challengeId, sig)
    }

    func macClipboardGet(on slot: String?) async throws -> ClipboardReply {
        guard let link = link(slot: slot), let bridge = link.bridge else { throw BridgeError.notConnected }
        let (cid, sig) = try await macSignature("clipboard.get", reason: "Read \(label(for: link))'s clipboard", link: link)
        return try await bridge.request(.macClipboardGet(challengeId: cid, sig: sig), as: ClipboardReply.self)
    }

    func macOpen(_ url: String, on slot: String?) async throws -> String {
        guard let bridge = link(slot: slot)?.bridge else { throw BridgeError.notConnected }
        return try await bridge.request(.macOpen(url: url), as: MacOpenReply.self).url ?? url
    }

    func macScreenshot(on slot: String?) async throws -> UIImage {
        guard let link = link(slot: slot), let bridge = link.bridge else { throw BridgeError.notConnected }
        let (cid, sig) = try await macSignature("screenshot", reason: "Take a screenshot of \(label(for: link))", link: link)
        let r = try await bridge.request(.macScreenshot(challengeId: cid, sig: sig), as: ScreenshotReply.self)
        let data = try await bridge.fetch(path: "/v1/screenshot/\(r.screenshotId)")
        guard let img = UIImage(data: data) else { throw BridgeError.badResponse }
        return img
    }

    // MARK: Push

    /// Every machine gets the APNs token (each bridge sends its own alerts). The Live Activity token
    /// goes to the primary machine only, the one whose counts the activity shows.
    private func registerPush(_ link: MachineLink) {
        guard !isMock, link.connection.isOnline else { return }
        // A relay machine's pushes go through the relay (sealed by the bridge, opened by the Notification
        // Service Extension). The token goes to the relay, never to the bridge. No Live Activity there yet.
        if link.paired.isRelay {
            if let token = PushToken.current { (link.bridge as? BridgeClient)?.registerRelayPush(token: token) }
            return
        }
        // A direct machine gets this phone's push key pair for it, so it can seal the alert text (docs/attention.md section 3).
        if let token = PushToken.current {
            let seal = DirectPushKey.forMachine(machineId: link.machineId).map {
                PushSeal(key: RelayBytes.b64url($0.pushEncKey), room: RelayBytes.b64url($0.room))
            }
            link.bridge?.send(.pushRegister(token: token, kind: "alert", seal: seal))
        }
        if link === primary, let token = liveActivity.token { link.bridge?.send(.pushRegister(token: token, kind: "liveactivity")) }
    }

    /// Unpair: the relay room's push key, or the direct machine's derived one, unless another stored
    /// machine still uses that room (a duplicate slot of the same machine being merged away).
    private func removePushKey(of link: MachineLink) {
        let room = link.paired.relayRoom ?? DirectPushKey.room(machineId: link.machineId)
        let others = links.filter { $0 !== link }.map { $0.paired.relayRoom ?? DirectPushKey.room(machineId: $0.machineId) }
        if !others.contains(room) { RelayPushKeyStore.remove(room: room) }
    }

    private func registerPushEverywhere() {
        for l in links { registerPush(l) }
    }

    func upload(fileURL: URL, filename: String, on slot: String?) async throws -> UploadResult {
        guard let bridge = link(slot: slot)?.bridge else { throw BridgeError.notConnected }
        return try await bridge.upload(fileURL: fileURL, filename: filename)
    }

    // MARK: Lookups (selected machine)

    func group(_ id: String?, on slot: String? = nil) -> TabGroup? { id.flatMap { gid in link(slot: slot)?.tree.groups.first { $0.id == gid } } }
    func tab(_ id: String, on slot: String? = nil) -> TermTab? { link(slot: slot)?.tree.tabs.first { $0.id == id } }

    /// Distinct working directories seen in the tree, for the new-tab sheet.
    var knownDirectories: [String] {
        var seen = Set<String>()
        return tree.tabs.flatMap(\.sessions).compactMap(\.cwd).filter { seen.insert($0).inserted }.sorted()
    }
}

/// A tab on one machine. Tab ids are per bridge (tmux uses w0, w1, …), so a tab is never looked up
/// by its id alone.
struct TabRef: Hashable, Sendable {
    var slot: String
    var tabId: String
}

/// An approval with the machine it came from.
struct PendingApproval: Identifiable, Sendable {
    var slot: String
    var approval: AgentApproval
    var id: String { slot + "|" + approval.approvalId }
}
