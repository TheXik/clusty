import Foundation
import Observation

/// One paired machine (a Mac, a Linux box, …) and everything its bridge connection owns: the client, the
/// tab tree, pending approvals and the Yap Lord thread. AppModel holds one per machine, all connected
/// in parallel. Keys and the pairing record live under `slot` (see MachineStore, KeyRole.account).
@Observable
final class MachineLink: Identifiable {
    let slot: String
    private(set) var paired: PairedMac
    var bridge: (any BridgeService)?

    var connection: ConnectionState = .idle
    var tree: Tree = .empty
    var lastActivity: [String: Date] = [:]
    var hasSnapshot = false

    /// Pending `agent.approval` requests from THIS machine, oldest first. Signed with this slot's key.
    var approvals: [AgentApproval] = []

    /// This machine's Yap Lord thread (one per bridge), cached in memory only.
    var yap = YapThread()
    var yapLoadingOlder = false
    var yapError: String?
    var agentStatus: AgentStatus?
    @ObservationIgnored var yapRefetches = 0
    /// A newest-page load was asked for while one was in flight: run exactly one more after it (Y8).
    @ObservationIgnored var yapReloadPending = false

    /// Open `takeover.offer`s from this machine (ROUND7 Part B), newest last. Memory only.
    var takeoverOffers: [TakeoverOffer] = []
    /// Offers answered with "Not now": no banner again, still listed on the Mac tab.
    var takeoverSnoozed: Set<String> = []
    /// `hello.machine.desktopHost`: where screens:// and vnc:// go (nil: the paired host).
    var desktopHost: String?

    /// Sessions where Claude shows its own folder trust prompt (started outside ~/code).
    var trustPrompts: Set<String> = []

    /// `hello.machine.features` of the connected bridge ("accounts", "usage", …).
    var features: Set<String> = []
    /// `hello.machine.os` ("darwin", "linux", "win32"). Nil before the first hello and from older bridges.
    var os: String?
    /// ROUND8 B: `hello.machine.providers`, the agent CLIs installed there. Nil from an older bridge (Claude only).
    var providers: [ProviderInfo]?
    /// ROUND8 C: Yap Lord's brain on this machine (hello, agent.status, agent.brain replies) and the brains it offers.
    var brain: BrainChoice?
    var brains: [BrainOption] = []
    /// The bridge reported a brain, so agent.brain.get and set exist.
    var brainSupported = false
    var brainBusy = false
    /// Every Claude account of this machine with its usage (ROUND3), from `usage.get` and `usage` pushes.
    var usage: [AccountUsage] = []
    var usageLoaded = false
    /// Server health (feature `health`), from `health.get` and `health` pushes. Nil until loaded.
    var health: HealthReport?

    /// The briefing (ROUND5): nil until the first `agent.brief.get` reply or `agent.brief` push.
    var brief: Briefing?
    var briefError: String?

    /// Recent Claude folders on this machine (ROUND4), newest first. Mirrors ClaudeRecents' book on disk.
    var recents: [ClaudeRecent] = []
    /// A `tab.create` in flight: its tab opens as soon as the tree shows it, before the bridge's reply
    /// (which with Claude waits 3 to 20 s for the new shell).
    @ObservationIgnored var pendingCreate: PendingCreate?

    @ObservationIgnored var frameSinks: [String: (ScreenFrame) -> Void] = [:]
    @ObservationIgnored var latestFrames: [String: ScreenFrame] = [:]
    @ObservationIgnored var frameWaiters: [String: [CheckedContinuation<ScreenFrame, Error>]] = [:]
    @ObservationIgnored var oneShotSubs: [String: Int] = [:]

    init(slot: String, paired: PairedMac) {
        self.slot = slot
        self.paired = paired
    }

    var id: String { slot }
    /// Same as the bridge's `machine.id`: push payloads and trees route by it.
    var machineId: String { paired.machineId }
    var name: String { paired.displayName }

    /// Name from `hello.machine.name` (sanitized). Persisted so the label is right before connecting.
    func learnName(_ raw: String?, persist: Bool) {
        guard let n = MachineName.clean(raw), n != paired.machineName else { return }
        paired.machineName = n
        if persist { try? MachineStore.save(paired, slot: slot) }
    }

    func resetLiveState() {
        tree = .empty
        hasSnapshot = false
        connection = .idle
        approvals = []
        yap.clear()
        agentStatus = nil
        brain = nil
        brains = []
        brainSupported = false
        providers = nil
        trustPrompts = []
        usage = []
        usageLoaded = false
        brief = nil
        briefError = nil
        takeoverOffers = []
        takeoverSnoozed = []
        frameSinks = [:]
        latestFrames = [:]
    }
}

/// The tabs that existed when a `tab.create` was sent: the first new one (in the asked group) is it.
struct PendingCreate {
    let token = UUID()
    var before: Set<String>
    var groupId: String?
    var claude: Bool
    /// The agent CLI it starts (ROUND8 B), nil for a plain terminal.
    var provider: String? = nil
    /// The tab already opened for this request.
    var opened: String?
}

/// One account a provider can start on, for the Start chip and + menus.
struct AgentAccountChoice: Identifiable, Hashable {
    var id: String
    var label: String
    /// "5h 42%" for a Claude account with usage.
    var detail: String? = nil
}
