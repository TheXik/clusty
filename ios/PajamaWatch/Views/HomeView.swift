import SwiftUI

enum WatchRoute: Hashable {
    case yapLord(autoStart: Bool)
    /// A tab of `machine` (the snapshot's machine id when it was opened). Its screen shows and acts
    /// on that machine only, so a primary switch on the iPhone can't swap the tab under the finger.
    case tab(String, machine: String)
    /// ROUND4: the recent Claude folders of `machine`.
    case newClaude(machine: String)
    /// ROUND4: a New Claude on its way. `requestId` nil = the intent's "last folder", which waits for
    /// the iPhone's list and gives a short undo window before it sends.
    case launch(requestId: String?)
    /// Server health of the machine that reports it (Devbox).
    case server
}

/// Home: a short summary, what needs him, then one section per top-level group. The Assistant and
/// New Claude shortcuts sit on top only while there are no tabs, otherwise in one compact row below.
struct HomeView: View {
    @Environment(WatchStore.self) private var store
    /// First run: after 10 s without any snapshot, stop saying "Syncing" and say what to set up.
    @State private var waitedForSync = false

    var body: some View {
        let snap = store.snapshot
        let showTabs = snap.machine != nil && !snap.tabs.isEmpty
        let waiting = showTabs ? snap.tabs.filter { $0.status == "waiting" } : []
        let sections = showTabs ? WatchHome.sections(groups: snap.groups, tabs: snap.tabs, hideWaiting: !waiting.isEmpty) : []
        let machineId = snap.machine?.id ?? ""
        List {
            if SummaryLine.isVisible(snapshot: snap, phoneReachable: store.phoneReachable) {
                SummaryLine(snapshot: snap, phoneReachable: store.phoneReachable)
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8))
            }
            // What needs him comes first: one tap from the wrist.
            if !waiting.isEmpty {
                Section {
                    ForEach(waiting) { tab in
                        NavigationLink(value: WatchRoute.tab(tab.id, machine: machineId)) {
                            TabRow(tab: tab)
                        }
                        .listRowBackground(WatchStatus.color("waiting").opacity(0.18).clipShape(.rect(cornerRadius: 12)))
                    }
                } header: {
                    Text("Needs you").foregroundStyle(WatchStatus.color("waiting"))
                }
            }
            // A broken server sits right under "Needs you". Healthy, it is one quiet row lower down.
            if let h = snap.health, !h.ok {
                Section {
                    NavigationLink(value: WatchRoute.server) { ServerHealthRow(health: h) }
                        .listRowBackground(ServerHealthColors.bad.opacity(0.18).clipShape(.rect(cornerRadius: 12)))
                }
            }

            if showTabs {
                ForEach(sections) { section in
                    Section {
                        ForEach(section.rows) { row in
                            NavigationLink(value: WatchRoute.tab(row.tab.id, machine: machineId)) {
                                TabRow(tab: row.tab, sub: row.sub)
                            }
                        }
                    } header: {
                        HStack(spacing: 5) {
                            Circle().fill(section.color.map { Color(watchHex: $0) } ?? WatchTheme.dim).frame(width: 7, height: 7)
                            Text(section.name).lineLimit(1)
                        }
                    }
                }
                Section {
                    ShortcutsRow(state: store.yap, machineId: snap.machine?.id) { store.openRoute = $0 }
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    if let h = snap.health, h.ok {
                        NavigationLink(value: WatchRoute.server) { ServerHealthRow(health: h) }
                    }
                }
            } else {
                Section {
                    NavigationLink(value: WatchRoute.yapLord(autoStart: false)) {
                        AssistantRow(state: store.yap, machineName: snap.machine?.name)
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets())
                    if let machine = snap.machine {
                        NavigationLink(value: WatchRoute.newClaude(machine: machine.id)) {
                            NewClaudeRow(recents: snap.recents, live: store.hasLiveContext, online: snap.bridgeOnline)
                        }
                        .listRowBackground(Color.clear)
                        .listRowInsets(EdgeInsets())
                    }
                    if let h = snap.health, h.ok {
                        NavigationLink(value: WatchRoute.server) { ServerHealthRow(health: h) }
                    }
                }
                Section {
                    EmptyTabs(hasEverSynced: snap.updatedAt != .distantPast, waitedForSync: waitedForSync,
                              hasMachine: snap.machine != nil)
                        .listRowBackground(Color.clear)
                }
            }
        }
        // The machine the iPhone picked for the watch ("Use with Apple Watch").
        .navigationTitle(snap.machine?.name ?? "Clusty")
        .refreshable { store.refresh() }
        .task {
            try? await Task.sleep(for: .seconds(10))
            if !Task.isCancelled { waitedForSync = true }
        }
    }
}

/// Assistant and New Claude side by side, one row, under the tabs.
private struct ShortcutsRow: View {
    let state: YapState
    let machineId: String?
    let open: (WatchRoute) -> Void

    var body: some View {
        HStack(spacing: 6) {
            shortcut("Assistant", symbol: state == .idle ? "mic.fill" : "waveform", color: WatchTheme.moon, active: state != .idle) {
                open(.yapLord(autoStart: false))
            }
            if let machineId {
                shortcut("New Claude", symbol: "plus", color: WatchTheme.claude, active: false) {
                    open(.newClaude(machine: machineId))
                }
            }
        }
        .padding(.top, 2)
    }

    private func shortcut(_ title: String, symbol: String, color: Color, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                ZStack {
                    Circle().fill(color)
                    Image(systemName: symbol)
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(.black)
                        .symbolEffect(.variableColor.iterative, isActive: active)
                }
                .frame(width: 32, height: 32)
                Text(title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(WatchTheme.text)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .background(color.opacity(0.14), in: .rect(cornerRadius: 14))
            .contentShape(.rect(cornerRadius: 14))
        }
        .buttonStyle(.plain)
    }
}

/// The big Assistant card, on top while there are no tabs.
private struct AssistantRow: View {
    let state: YapState
    let machineName: String?

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(WatchTheme.moon)
                Image(systemName: state == .idle ? "mic.fill" : "waveform")
                    .font(.system(size: 18, weight: .bold))
                    .foregroundStyle(.black)
                    .symbolEffect(.variableColor.iterative, isActive: state != .idle)
            }
            .frame(width: 40, height: 40)
            VStack(alignment: .leading, spacing: 1) {
                Text("Assistant").font(.headline).foregroundStyle(WatchTheme.text)
                Text(state == .idle ? "Talk to \(machineName ?? "your computer")" : YapCopy.title(state))
                    .lineLimit(1)
                    .font(.caption2)
                    .foregroundStyle(WatchTheme.dim)
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(WatchTheme.moon.opacity(0.14), in: .rect(cornerRadius: 16))
    }
}

/// "New Claude" on Home, right under the Assistant card: one tap to the folder list, one more to start.
private struct NewClaudeRow: View {
    let recents: [WatchRecent]?
    let live: Bool
    let online: Bool

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().fill(WatchTheme.claude.opacity(0.9))
                Image(systemName: "plus")
                    .font(.system(size: 19, weight: .heavy))
                    .foregroundStyle(.black)
            }
            .frame(width: 40, height: 40)
            VStack(alignment: .leading, spacing: 1) {
                Text("New Claude").font(.headline).foregroundStyle(WatchTheme.text)
                Text(subtitle)
                    .lineLimit(1)
                    .font(.caption2)
                    .foregroundStyle(WatchTheme.dim)
            }
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(WatchTheme.claude.opacity(0.14), in: .rect(cornerRadius: 16))
        .padding(.top, 4)
    }

    private var subtitle: String {
        guard let recents else { return live ? "Update Clusty on your iPhone" : "Waiting for your iPhone" }
        if !online { return "Computer offline" }
        return recents.first.map { "Last: \($0.name)" } ?? "No recent folders yet"
    }
}

/// The first row on Home: counts, and why nothing updates when the iPhone or the computer is away.
private struct SummaryLine: View {
    let snapshot: WatchSnapshot
    let phoneReachable: Bool

    static func isVisible(snapshot: WatchSnapshot, phoneReachable: Bool) -> Bool {
        snapshot.counts.total > 0 || !snapshot.bridgeOnline || !phoneReachable
    }

    var body: some View {
        let c = snapshot.counts
        VStack(alignment: .leading, spacing: 2) {
            if let text = WatchCopy.counts(waiting: c.waiting, working: c.working, total: c.total) {
                Text(text).foregroundStyle(c.waiting > 0 ? WatchStatus.color("waiting") : WatchTheme.dim)
            }
            if !snapshot.bridgeOnline || !phoneReachable {
                Label(offlineText, systemImage: "moon.zzz")
                    .foregroundStyle(WatchTheme.dim)
            }
        }
        .font(.caption2)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var offlineText: String {
        let age = snapshot.updatedAt == .distantPast ? "" : ", seen \(watchAge(snapshot.updatedAt))"
        if !phoneReachable { return "iPhone not reachable\(age)" }
        return "\(snapshot.machine?.name ?? "Computer") offline\(age)"
    }
}

private struct TabRow: View {
    let tab: WatchTab
    /// The sub-group this tab is in, shown as a small first line.
    var sub: WatchHomeSection.Sub? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            if let sub {
                HStack(spacing: 4) {
                    Circle().fill(Color(watchHex: sub.color)).frame(width: 5, height: 5)
                    Text(sub.name).lineLimit(1)
                }
                .font(.caption2)
                .foregroundStyle(WatchTheme.dim)
            }
            HStack(spacing: 8) {
                Image(systemName: WatchStatus.symbol(tab.status))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(WatchStatus.color(tab.status))
                    .frame(width: 18)
                VStack(alignment: .leading, spacing: 1) {
                    Text(tab.title).font(.system(size: 15, weight: .medium)).lineLimit(1)
                    if let remote = tab.remoteMachine {
                        // ssh into another machine (a label from the bridge's config).
                        Label(remote.uppercased(), systemImage: "arrow.right.circle")
                            .font(WatchTheme.mono(9, weight: .bold))
                            .foregroundStyle(WatchTheme.moon)
                            .lineLimit(1)
                    }
                    if let agent = tab.agent {
                        // ROUND8 B: which agent and model run here.
                        Text(agent).font(WatchTheme.mono(9, weight: .bold)).foregroundStyle(WatchTheme.dim).lineLimit(1)
                    }
                    if let status = WatchStatus.label(tab.status) {
                        Text(tab.detail ?? status)
                            .font(.system(size: 11))
                            .foregroundStyle(WatchStatus.color(tab.status).opacity(0.9))
                            .lineLimit(1)
                    }
                }
            }
        }
    }
}

private struct EmptyTabs: View {
    let hasEverSynced: Bool
    /// 10 s passed on Home without any snapshot from the iPhone.
    let waitedForSync: Bool
    let hasMachine: Bool

    var body: some View {
        VStack(spacing: 6) {
            Image(systemName: !hasEverSynced && waitedForSync ? "iphone" : "moon.stars.fill")
                .font(.title2)
                .foregroundStyle(WatchTheme.moon)
            Text(text)
                .font(.footnote)
                .multilineTextAlignment(.center)
                .foregroundStyle(WatchTheme.dim)
            if hasEverSynced && hasMachine {
                // The iPhone's empty state says the same: other terminals need the PTY holders setup installs.
                Text("Using Ghostty or Terminal? Run `clusty setup` on the computer.")
                    .font(.caption2)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(WatchTheme.dim)
                    .accessibilityIdentifier("watch-empty-setup-hint")
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 8)
    }

    private var text: String {
        if !hasEverSynced {
            return waitedForSync ? "Open Clusty on your iPhone and pair a computer to start." : "Syncing with your iPhone…"
        }
        return hasMachine ? "No terminals open" : "No machine on the watch. Pick one on your iPhone."
    }
}
