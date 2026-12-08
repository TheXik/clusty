import SwiftUI

enum SortMode: String, CaseIterable, Identifiable {
    case manual, recent, status
    var id: String { rawValue }
    var label: String {
        switch self {
        case .manual: "Manual"
        case .recent: "Recent activity"
        case .status: "Status"
        }
    }
    var symbol: String {
        switch self {
        case .manual: "hand.draw"
        case .recent: "clock"
        case .status: "sparkle"
        }
    }
}

enum StatusFilter: String, CaseIterable, Identifiable {
    case all, waiting, working
    var id: String { rawValue }
    var label: String {
        switch self {
        case .all: "All tabs"
        case .waiting: "Waiting on me"
        case .working: "Working"
        }
    }
}

/// One rendered section: a group (or the ungrouped bucket) with its visible tabs.
struct HomeSection: Identifiable {
    var group: TabGroup?
    var tabs: [TermTab]
    /// The group this section is nested in (a sub-group), nil for top-level and ungrouped.
    var parent: TabGroup? = nil
    var id: String { group?.id ?? "_ungrouped" }
}

/// Where a new tab goes: a group, or ungrouped (the bridge then uses the first window).
struct NewTabTarget: Identifiable {
    var groupId: String?
    var id: String { groupId ?? "_ungrouped" }
}

enum GroupSheet: Identifiable {
    case create
    case edit(TabGroup)
    var id: String {
        switch self {
        case .create: "create"
        case let .edit(g): g.id
        }
    }
}

/// The Agents tab: the machine on screen, its waiting agents first, then every group.
struct HomeView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(AppNav.self) private var nav
    @State private var search = ""
    @AppStorage("home.sort") private var sort: SortMode = .manual
    @State private var filter: StatusFilter = .all
    /// Collapsed groups per machine (JSON `{machineId: [groupId]}`), so they stay collapsed across launches.
    @AppStorage("home.collapsed") private var collapsedStore = ""
    /// The notification primer card was answered or dismissed (it never shows again).
    @AppStorage("home.notifyPrimerDone") private var notifyPrimerDone = false
    /// The system prompt was never shown, so the primer card is worth showing.
    @State private var notifyNotAsked = false
    @State private var closing: TermTab?
    @State private var moving: TermTab?
    @State private var renaming: TermTab?
    @State private var renameText = ""
    @State private var deletingGroup: TabGroup?
    @State private var groupSheet: GroupSheet?
    @State private var newTab: NewTabTarget?
    @State private var showSettings = false
    /// `-screen move|move-error` ran (mock only).
    @State private var launchTreeDone = false
    /// The machine this screen shows right now: a pushed screen keeps it even if the selection changes.
    private var slotHere: String { model.current?.slot ?? "" }

    var body: some View {
        @Bindable var nav = nav
        NavigationStack(path: $nav.claudesPath) {
            content
                .background(NightBackground())
                // The machine name in the middle of the bar is the menu: switch machine, settings, sort and
                // filter. One explicit Menu, inline title only: nothing collapses or re-hosts on scroll.
                .navigationTitle(model.machineName)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search tabs, folders, groups")
                .navigationDestination(for: HomeRoute.self) { HomeRouteScreen(route: $0) }
        }
        .sheet(item: $moving) { tab in MoveToGroupSheet(tab: tab) }
        .sheet(item: $groupSheet) { s in GroupEditorSheet(mode: s) }
        .sheet(item: $newTab) { target in NewTabSheet(initialGroup: target.groupId) }
        .sheet(isPresented: $showSettings) { SettingsSheet() }
        .confirmationDialog("Close “\(closing?.title ?? "")”?", isPresented: Binding(get: { closing != nil }, set: { if !$0 { closing = nil } }), titleVisibility: .visible, presenting: closing) { tab in
            Button("Close tab", role: .destructive) { Task { await model.perform(.tabClose(tabId: tab.id)) } }
        } message: { _ in
            Text("The tab and anything running in it are closed on \(model.machineName).")
        }
        .confirmationDialog("Delete group “\(deletingGroup?.name ?? "")”?", isPresented: Binding(get: { deletingGroup != nil }, set: { if !$0 { deletingGroup = nil } }), titleVisibility: .visible, presenting: deletingGroup) { g in
            Button("Delete group", role: .destructive) { Task { await model.perform(.groupDelete(groupId: g.id)) } }
        } message: { _ in
            Text("Its tabs stay open, they just become ungrouped.")
        }
        .alert("Rename tab", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Title", text: $renameText)
            Button("Cancel", role: .cancel) {}
            Button("Rename") {
                if let t = renaming { Task { await model.perform(.tabRename(tabId: t.id, title: renameText)) } }
            }
        }
        .onAppear(perform: applyLaunchScreen)
        .task(id: model.hasSnapshot) { if model.hasSnapshot { applyLaunchTreeScreen() } }
        .task {
            guard !model.isMock, !notifyPrimerDone else { return }
            notifyNotAsked = await ApprovalNotifier.notAskedYet()
        }
    }

    // MARK: Collapsed groups (per machine, persisted)

    private var collapsedKey: String { model.current?.machineId ?? "" }

    private var collapsedBook: [String: [String]] {
        (try? JSONDecoder().decode([String: [String]].self, from: Data(collapsedStore.utf8))) ?? [:]
    }

    private var collapsed: Set<String> { Set(collapsedBook[collapsedKey] ?? []) }

    private func setCollapsed(_ ids: Set<String>) {
        var book = collapsedBook
        book[collapsedKey] = ids.isEmpty ? nil : ids.sorted()
        if let d = try? JSONEncoder().encode(book) { collapsedStore = String(decoding: d, as: UTF8.self) }
    }

    /// Under the machine name: its connection, and the filter when one hides tabs.
    private var subtitle: String {
        let state: String = switch model.connection {
        case .offline: "Offline"
        default: model.connection.label
        }
        return filter == .all ? state : "\(state) · \(filter.label)"
    }

    // MARK: Content

    @ViewBuilder
    private var content: some View {
        let sections = self.sections
        if !model.hasSnapshot {
            VStack(spacing: 18) {
                ClustyMascot(mood: loadingMood, size: 96)
                Text(model.connection.label).font(Theme.mono(14)).foregroundStyle(Theme.dim)
                if case let .offline(reason, _) = model.connection {
                    Text("\(model.machineName) stopped answering.").font(.title3.weight(.semibold)).foregroundStyle(Theme.text)
                    Text(reason).font(.footnote).foregroundStyle(Theme.dim).multilineTextAlignment(.center).padding(.horizontal, 40)
                    Button("Try again") { model.foregrounded() }.buttonStyle(.glass)
                }
                if case let .rejected(reason) = model.connection {
                    Text(reason).font(.footnote).foregroundStyle(.orange)
                    Button("Pair again") { model.unpair() }.buttonStyle(.glass)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if sections.isEmpty && !pinsWaiting {
            emptyState
        } else {
            List {
                if notifyNotAsked && !notifyPrimerDone && model.connection.isOnline { notifyPrimer }
                if !model.connection.isOnline { offlineBanner }
                if pinsWaiting {
                    Section {
                        ForEach(waitingTabs) { tab in row(tab, group: model.group(tab.groupId), pinned: true) }
                    } header: {
                        NeedsYouHeader(count: waitingTabs.count)
                    }
                }
                ForEach(sections.filter { s in s.parent.map { !collapsed.contains($0.id) || !search.isEmpty } ?? true }) { section in
                    Section {
                        if !collapsed.contains(section.id) || !search.isEmpty {
                            ForEach(section.tabs) { tab in row(tab, group: section.group) }
                        }
                    } header: {
                        GroupHeader(section: section,
                                    collapsed: collapsed.contains(section.id) && search.isEmpty,
                                    toggle: { toggle(section.id) },
                                    newTab: { newTab = NewTabTarget(groupId: section.group?.id) },
                                    edit: { if let g = section.group { groupSheet = .edit(g) } },
                                    delete: { deletingGroup = section.group },
                                    nestTargets: nestTargets(for: section),
                                    nest: { parent in if let g = section.group { Task { await model.perform(.groupParent(groupId: g.id, parentId: parent)) } } })
                    }
                }
                Color.clear.frame(height: 40).listRowBackground(Color.clear).listRowSeparator(.hidden)
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .listSectionSpacing(10)
            .refreshable { await model.refresh() }
        }
    }

    private func row(_ tab: TermTab, group: TabGroup?, pinned: Bool = false) -> some View {
        Button {
            if pinned { UIImpactFeedbackGenerator(style: .medium).impactOccurred() }
            nav.claudesPath.append(.terminal(slot: slotHere, tabId: tab.id))
        } label: {
            // This tab shows the selected machine only, so rows never repeat its name.
            TabRow(tab: tab, groupColor: group.map { Color(hex: $0.color) } ?? Theme.dim, answer: pinned,
                   terminal: TerminalSource.label(for: tab, in: model.tree.tabs))
        }
        .buttonStyle(.plain)
        .accessibilityHint(pinned ? "Opens the tab to answer Claude" : "")
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 3, leading: group?.parentId == nil || pinned ? 14 : 34, bottom: 3, trailing: 14))
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button { closing = tab } label: { Label("Close", systemImage: "xmark") }.tint(.red)
            Button { moving = tab } label: { Label("Move", systemImage: "folder") }.tint(.indigo)
        }
        .swipeActions(edge: .leading) {
            Button {
                renameText = tab.title
                renaming = tab
            } label: { Label("Rename", systemImage: "pencil") }.tint(.gray)
        }
        .contextMenu {
            Button { nav.claudesPath.append(.terminal(slot: slotHere, tabId: tab.id)) } label: { Label("Open", systemImage: "terminal") }
            if tab.focusable {
                Button { Task { await model.perform(.tabFocus(tabId: tab.id)) } } label: {
                    Label("Show on \(model.machineName)", systemImage: model.machineSymbol(on: slotHere))
                }
            }
            Button {
                renameText = tab.title
                renaming = tab
            } label: { Label("Rename", systemImage: "pencil") }
            Button { moving = tab } label: { Label("Move to group", systemImage: "folder") }
            Divider()
            Button(role: .destructive) { closing = tab } label: { Label("Close tab", systemImage: "xmark") }
        }
    }

    /// Mascot for the screen before the first tree: thinking while it connects, sleepy offline, angry refused.
    private var loadingMood: ClustyMascot.Mood {
        switch model.connection {
        case .offline: .sleepy
        case .rejected: .angry
        default: .thinking
        }
    }

    /// One-time card instead of a cold system prompt after pairing. The button asks iOS.
    private var notifyPrimer: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "bell.badge.fill").font(.title3).foregroundStyle(Theme.moon)
            VStack(alignment: .leading, spacing: 8) {
                Text("Get a ping when an agent needs you").font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                Text("Clusty tells you when an agent waits for an answer or an approval, even with the app closed.")
                    .font(.caption).foregroundStyle(Theme.dim)
                Button {
                    Task {
                        _ = await ApprovalNotifier.requestPermission()
                        notifyPrimerDone = true
                    }
                } label: {
                    Text("Turn on notifications").font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
            }
            Spacer(minLength: 0)
            Button { withAnimation(.snappy) { notifyPrimerDone = true } } label: {
                Image(systemName: "xmark").font(.caption.weight(.bold)).foregroundStyle(Theme.dim)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .padding(.top, -12).padding(.trailing, -12)
            .accessibilityLabel("Not now")
        }
        .padding(14)
        .background(Theme.surface, in: .rect(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.moon.opacity(0.3)))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
    }

    private var offlineBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "cloud.fill").foregroundStyle(Theme.moon)
            VStack(alignment: .leading, spacing: 2) {
                if case let .offline(reason, _) = model.connection {
                    Text("\(model.machineName) is offline").font(.subheadline.weight(.semibold))
                    Text(reason).font(.caption).foregroundStyle(Theme.dim)
                } else {
                    Text(model.connection.label).font(.subheadline.weight(.semibold))
                }
            }
            Spacer()
            Button("Retry") { model.foregrounded() }.buttonStyle(.glass).controlSize(.small)
        }
        .padding(12)
        .glassEffect(.regular.tint(.orange.opacity(0.15)), in: .rect(cornerRadius: 18))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 6, leading: 14, bottom: 6, trailing: 14))
    }

    /// Claude tabs waiting for an answer, the longest-waiting first.
    private var waitingTabs: [TermTab] {
        model.tree.tabs.filter { $0.claude?.status == .waiting }
            .sorted { (model.lastActivity[$0.id] ?? .distantPast) < (model.lastActivity[$1.id] ?? .distantPast) }
    }

    /// Waiting-first (ROUND4): in the plain list, waiting Claudes leave their group and sit on top with an
    /// Answer button. Filtering or searching shows them in their groups again.
    private var pinsWaiting: Bool { filter == .all && search.isEmpty && !waitingTabs.isEmpty }

    private var emptyState: some View {
        VStack(spacing: 18) {
            ClustyMascot(mood: .calm, size: 110)
            Text(filter == .all && search.isEmpty ? "Suspiciously quiet." : "Nothing by that name.")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Theme.text)
            Text(filter == .all && search.isEmpty ? "No terminals open on \(model.machineName). Start an agent below." : "Not even in scrollback.")
                .font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
            if filter == .all && search.isEmpty {
                // Agents in other terminals reach the bridge through the PTY holders that setup installs.
                Text("Agents in Ghostty, Terminal or another terminal show up here after you run `clusty setup` on \(model.machineName).")
                    .font(.footnote).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
                    .accessibilityIdentifier("empty-setup-hint")
                Button { newTab = NewTabTarget(groupId: nil) } label: { Label("Start an agent", systemImage: "plus") }
                    .buttonStyle(.glassProminent)
                    .tint(Theme.moon.opacity(0.9))
                    .foregroundStyle(.black)
                Button { nav.show(.yapLord) } label: { Label("Talk to the assistant", systemImage: "waveform") }
                    .buttonStyle(.glass)
            } else {
                Button("Show all tabs") { filter = .all; search = "" }.buttonStyle(.glass)
            }
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Toolbar

    /// The machine menu behind the title: switch machine, Machines and settings, sort and filter.
    @ViewBuilder
    private var machineMenu: some View {
        if model.hasSeveralMachines {
            // Every machine stays connected, this picks the one on screen.
            Section("Machines") {
                ForEach(model.links) { l in
                    Button { model.select(l) } label: {
                        Label {
                            Text(model.label(for: l))
                            Text(l.connection.label)
                        } icon: {
                            Image(systemName: l === model.current ? "checkmark" : "desktopcomputer")
                        }
                    }
                }
            }
        }
        Section {
            Picker(selection: $sort) {
                ForEach(SortMode.allCases) { Label($0.label, systemImage: $0.symbol).tag($0) }
            } label: {
                Label("Sort", systemImage: "arrow.up.arrow.down")
            }
            .pickerStyle(.menu)
            Picker(selection: $filter) {
                ForEach(StatusFilter.allCases) { Text($0.label).tag($0) }
            } label: {
                Label("Show", systemImage: "line.3.horizontal.decrease")
            }
            .pickerStyle(.menu)
        }
        Section {
            Button { showSettings = true } label: { Label("Machines and settings", systemImage: "gearshape") }
            if model.isDemo {
                Button { model.leaveDemo() } label: { Label("Leave the demo", systemImage: "rectangle.portrait.and.arrow.right") }
            }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            // Wrapped in a plain stack so the bar hosts it as a view (our type sizes), not as a bar button.
            HStack(spacing: 0) {
                Menu { machineMenu } label: {
                    MachineTitle(name: model.machineName, state: model.connection, detail: subtitle, demo: model.isDemo)
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .accessibilityIdentifier("machine-menu")
                .accessibilityLabel("Machine: \(model.machineName)\(model.isDemo ? ", demo" : ""), \(subtitle)")
                .accessibilityHint("Switch machine, settings, sort and filter")
            }
            // The bar has a fixed height: grow with Dynamic Type up to the size that still fits.
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        }
        ToolbarItem(placement: .topBarLeading) {
            Button { showSettings = true } label: { Image(systemName: "gearshape") }
                .accessibilityLabel("Settings")
                .accessibilityIdentifier("settings")
        }
        // A tap opens the New tab sheet. Holding it offers New Claude in a recent folder, a plain terminal or a new group.
        ToolbarItem(placement: .topBarTrailing) {
            // At accessibility text sizes holding a bar button shows the large content viewer and then
            // counts as a tap, so the hold menu is out of reach: a tap opens the menu there instead
            // ("Choose folder…" in it opens the New tab sheet).
            if typeSize.isAccessibilitySize {
                Menu { newClaudeMenu } label: { newLabel }
                    .accessibilityLabel("New tab")
                    .accessibilityHint("A new Claude, Codex or Gemini in a recent folder, a plain terminal or a new group")
                    .accessibilityIdentifier("new-menu")
            } else {
                Menu {
                    newClaudeMenu
                } label: {
                    newLabel
                } primaryAction: {
                    newTab = NewTabTarget(groupId: nil)
                }
                .accessibilityLabel("New tab")
                .accessibilityHint("Hold for a new Claude, Codex or Gemini in a recent folder, a plain terminal or a new group")
                .accessibilityIdentifier("new-menu")
            }
        }
    }

    private var newLabel: some View {
        HStack(spacing: 5) {
            Image(systemName: "plus")
            Text("New")
        }
        .font(.body.weight(.semibold))
    }

    /// Holding +: "New <agent> in…" with the machine's recent folders, newest first, for the provider used
    /// last. Every other installed provider is a submenu with the same folders (ROUND8 B). One tap creates
    /// the tab with that agent and opens it while it boots.
    @ViewBuilder
    private var newClaudeMenu: some View {
        let slot = slotHere
        let recents = model.claudeRecents(on: slot)
        let providers = model.providers(on: slot)
        let last = model.lastProvider(on: slot)
        if let last, let lead = providers.first(where: { $0.id == last }) {
            Section("New \(lead.label) in…") { folderButtons(for: last, recents: recents, slot: slot) }
            let others = providers.filter { $0.id != last }
            if !others.isEmpty {
                Section("Another agent") {
                    ForEach(others) { p in
                        Menu {
                            folderButtons(for: p.id, recents: recents, slot: slot)
                        } label: {
                            Label("New \(p.label) in…", systemImage: "sparkles")
                        }
                        .accessibilityIdentifier("new-agent-\(p.id)")
                    }
                }
            }
        }
        Section {
            Button {
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                Task { await model.createTab(groupId: nil, cwd: nil, command: nil, on: slot) }
            } label: { Label("Plain terminal", systemImage: "terminal") }
            Button { newTab = NewTabTarget(groupId: nil) } label: { Label("Choose folder…", systemImage: "folder") }
            Button { groupSheet = .create } label: { Label("New group", systemImage: "folder.badge.plus") }
        }
    }

    /// One provider's recent folders (its own first, then the folders other agents ran in).
    @ViewBuilder
    private func folderButtons(for provider: String, recents: [ClaudeRecent], slot: String?) -> some View {
        let list = ClaudeRecents.folders(for: provider, in: recents)
        let name = AgentProvider.label(provider)
        let showAccount = model.agentAccounts(provider, on: slot).count > 1
        ForEach(list) { r in
            Button {
                Task { await model.newAgent(in: r, provider: provider, on: slot) }
            } label: {
                Label {
                    // The account goes in the title: menus on iOS 27 drop the subtitle, and one folder on
                    // two accounts would show as two identical rows.
                    Text(showAccount ? [r.folderName, r.accountLabel].compactMap { $0 }.joined(separator: " · ") : r.folderName)
                    Text(Self.parent(r.cwd))
                } icon: {
                    Image(systemName: "sparkle")
                }
            }
            .accessibilityLabel("New \(name) in \(r.folderName)\(showAccount ? r.accountLabel.map { " on \($0)" } ?? "" : "")")
        }
        if list.isEmpty {
            Button {} label: { Label("Start \(name) once and its folder shows here", systemImage: "clock") }.disabled(true)
        }
    }

    /// "~/code/personal" for "/Users/x/code/personal/phone-agent".
    private static func parent(_ cwd: String) -> String {
        let short = ClaudeRecents.abbreviate(cwd)
        guard let i = short.lastIndex(of: "/"), i != short.startIndex else { return short == "~" ? "home" : "/" }
        return String(short[..<i])
    }

    // MARK: Data

    /// Where a group can be nested (GroupRules): top-level groups of its window and terminal, one level
    /// deep. Empty when its terminal cannot nest.
    private func nestTargets(for section: HomeSection) -> [TabGroup] {
        guard let g = section.group else { return [] }
        return GroupRules.nestTargets(for: g, in: model.tree.groups, features: model.features)
    }

    private var sections: [HomeSection] {
        let tree = model.tree
        let q = search.trimmingCharacters(in: .whitespaces).lowercased()
        let groupsById = Dictionary(uniqueKeysWithValues: tree.groups.map { ($0.id, $0) })

        let pinned = pinsWaiting
        func matches(_ t: TermTab) -> Bool {
            if pinned && t.claude?.status == .waiting { return false }
            switch filter {
            case .all: break
            case .waiting: if t.claude?.status != .waiting { return false }
            case .working: if t.claude?.status != .working { return false }
            }
            guard !q.isEmpty else { return true }
            let hay = [t.title, t.groupId.flatMap { groupsById[$0]?.name } ?? ""]
                + t.sessions.flatMap { [$0.title, $0.cwd ?? "", $0.job ?? "", $0.claude?.detail ?? ""] }
            return hay.contains { $0.lowercased().contains(q) }
        }

        func sorted(_ tabs: [TermTab], group: TabGroup?) -> [TermTab] {
            switch sort {
            case .manual:
                if let order = group?.tabIds {
                    let pos = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($1, $0) })
                    return tabs.sorted { (pos[$0.id] ?? Int.max, $0.index) < (pos[$1.id] ?? Int.max, $1.index) }
                }
                return tabs.sorted { ($0.windowId ?? "", $0.index) < ($1.windowId ?? "", $1.index) }
            case .recent:
                return tabs.sorted { (model.lastActivity[$0.id] ?? .distantPast) > (model.lastActivity[$1.id] ?? .distantPast) }
            case .status:
                return tabs.sorted { ($0.claude?.status?.priority ?? 0) > ($1.claude?.status?.priority ?? 0) }
            }
        }

        var out: [HomeSection] = []
        // Each top-level group, then its sub-groups right under it. A sub-group whose parent is
        // missing from the tree shows as top-level.
        let tops = tree.groups.filter { $0.parentId == nil || groupsById[$0.parentId!] == nil }
        for top in tops {
            let subs = tree.groups.filter { $0.parentId == top.id }
            let topTabs = tree.tabs.filter { $0.groupId == top.id && matches($0) }
            let subSections = subs.compactMap { g -> HomeSection? in
                let tabs = tree.tabs.filter { $0.groupId == g.id && matches($0) }
                return !tabs.isEmpty || (q.isEmpty && filter == .all) ? HomeSection(group: g, tabs: sorted(tabs, group: g), parent: top) : nil
            }
            if !topTabs.isEmpty || !subSections.isEmpty || (q.isEmpty && filter == .all) {
                out.append(HomeSection(group: top, tabs: sorted(topTabs, group: top)))
            }
            out += subSections
        }
        let loose = tree.tabs.filter { ($0.groupId == nil || groupsById[$0.groupId!] == nil) && matches($0) }
        if !loose.isEmpty { out.append(HomeSection(group: nil, tabs: sorted(loose, group: nil))) }
        if tree.tabs.isEmpty && tree.groups.isEmpty { return [] }
        if (!q.isEmpty || filter != .all) && out.allSatisfy({ $0.tabs.isEmpty }) { return [] }
        return out
    }

    private func toggle(_ id: String) {
        withAnimation(.snappy) {
            var c = collapsed
            if c.contains(id) { c.remove(id) } else { c.insert(id) }
            setCollapsed(c)
        }
    }

    /// `-screen` options that belong to this tab (MainTabs handles the ones that switch tabs or push).
    private func applyLaunchScreen() {
        switch LaunchOptions.screen {
        case "newtab": newTab = NewTabTarget(groupId: MockBridge.featuredGroupId)
        case "groups": groupSheet = .create
        case "waiting": filter = .waiting
        default: break
        }
    }

    /// `-screen move|move-error -tab <id>` once the first tree is here: Move to group for that tab, or a
    /// move into another terminal's group that the bridge refuses (the friendly alert).
    private func applyLaunchTreeScreen() {
        guard model.isMock, !launchTreeDone, let id = LaunchOptions.tab, let tab = model.tab(id, on: slotHere) else { return }
        launchTreeDone = true
        switch LaunchOptions.screen {
        case "move": moving = tab
        case "move-error":
            if let other = model.tree.groups.first(where: { !TerminalSource.same(tab.source, $0.source) }) {
                Task { await model.perform(.tabMove(tabId: tab.id, groupId: other.id, index: nil)) }
            }
        default: break
        }
    }
}

// MARK: - Rows

/// The Agents tab's title: the machine name with a chevron (it opens the machine menu) and its
/// connection under it. Never truncates below the name's first characters, never clips the bar.
struct MachineTitle: View {
    var name: String
    var state: ConnectionState
    var detail: String
    /// The demo runs: a "Demo" capsule next to the name, so sample data never passes for real.
    var demo = false

    var body: some View {
        VStack(spacing: 1) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(name)
                    .font(.title3.weight(.bold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                if demo {
                    Text("Demo")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(.black)
                        .padding(.horizontal, 7).padding(.vertical, 2)
                        .background(Theme.moon, in: .capsule)
                        .fixedSize()
                }
                Image(systemName: "chevron.down.circle.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.dim)
            }
            .foregroundStyle(Theme.text)
            HStack(spacing: 5) {
                Circle().fill(ConnectionPill(name: "", state: state).color).frame(width: 6, height: 6)
                Text(detail).font(.caption.weight(.medium)).foregroundStyle(Theme.dim).lineLimit(1)
            }
        }
        .padding(.horizontal, 12)
        .contentShape(.rect)
    }
}

struct TabRow: View {
    var tab: TermTab
    var groupColor: Color
    /// The machine the tab is on, for a view that mixes machines (none today). A small one-line tag.
    var machine: String? = nil
    /// Pinned on top because Claude waits: an Answer button instead of the status chip.
    var answer = false
    /// The tab's terminal ("iTerm2", "Terminal") on a machine with tabs from more than one, else nil.
    var terminal: String? = nil
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let session = tab.primary
        HStack(alignment: .center, spacing: 12) {
            RoundedRectangle(cornerRadius: 2)
                .fill(groupColor)
                .frame(width: 3)
                .padding(.vertical, 2)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Text(tab.title)
                        .font(.system(.body, design: .default, weight: .semibold))
                        .foregroundStyle(Theme.text)
                        // At accessibility sizes one line holds about eight letters next to the badges.
                        .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                    if let remote = tab.sessions.compactMap(\.remoteMachine).first {
                        // ssh from this machine into another one (label from the bridge's config).
                        Label(remote.uppercased(), systemImage: "arrow.right.circle")
                            .font(Theme.mono(10, weight: .bold))
                            .foregroundStyle(Theme.moon)
                            .labelStyle(.titleAndIcon)
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .background(Theme.surfaceHi, in: .capsule)
                    }
                    if let account = tab.account {
                        AccountBadge(account: account)
                    }
                    if tab.sessions.count > 1 {
                        Text("\(tab.sessions.count) panes")
                            .font(Theme.mono(10, weight: .medium))
                            .foregroundStyle(Theme.dim)
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .background(Theme.surfaceHi, in: .capsule)
                    }
                }
                HStack(spacing: 6) {
                    if let machine {
                        Text(machine)
                            .font(Theme.mono(10, weight: .bold))
                            .foregroundStyle(Theme.text.opacity(0.75))
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .background(Theme.surfaceHi, in: .capsule)
                    }
                    if let terminal {
                        // Quiet: it only explains why a tab can't move into another terminal's group.
                        Text(terminal)
                            .font(Theme.mono(10, weight: .medium))
                            .foregroundStyle(Theme.dim)
                            .lineLimit(1)
                            .fixedSize()
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .background(Theme.surfaceHi, in: .capsule)
                            .accessibilityLabel("in \(terminal)")
                    }
                    // ROUND8 B: the agent CLI and its model, always shown. Other programs keep their job name.
                    if let agent = tab.agentSession {
                        agent.providerBadge
                    } else if let job = session?.job, !job.isEmpty {
                        Text(job).font(Theme.mono(12, weight: .medium)).foregroundStyle(groupColor.opacity(0.9))
                    }
                    if let cwd = session?.cwd {
                        Text(cwd.abbreviatedPath)
                            .font(Theme.mono(12))
                            .foregroundStyle(Theme.dim)
                            .lineLimit(1)
                            .truncationMode(.head)
                    }
                }
                if let c = tab.claude, c.status == .waiting || c.status == .working, let detail = c.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(c.status == .waiting ? ClaudeStatus.waiting.color : Theme.dim)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: 8)
            if answer {
                // The whole row opens the tab, this is its visible call to action.
                HStack(spacing: 5) {
                    Image(systemName: "arrowshape.turn.up.left.fill").font(.system(size: 11, weight: .bold))
                    Text("Answer").font(.system(size: 14, weight: .semibold))
                }
                .foregroundStyle(.black)
                .padding(.horizontal, 13).padding(.vertical, 8)
                .glassEffect(.regular.tint(ClaudeStatus.waiting.color), in: .capsule)
                .accessibilityHidden(true)
            } else if let status = tab.claude?.status {
                StatusChip(status: status)
            }
        }
        .padding(.vertical, 11)
        .padding(.leading, 10)
        .padding(.trailing, 12)
        .background(answer ? ClaudeStatus.waiting.color.opacity(0.10) : Theme.surface, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(answer ? ClaudeStatus.waiting.color.opacity(0.35) : Theme.hairline, lineWidth: answer ? 0.75 : 0.5))
        .contentShape(.rect(cornerRadius: 16))
    }
}

/// The pinned "needs you" section on top of Home.
struct NeedsYouHeader: View {
    var count: Int

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "hand.raised.fill").font(.caption.weight(.bold)).foregroundStyle(ClaudeStatus.waiting.color)
            Text("NEEDS YOU").font(Theme.mono(13, weight: .bold)).tracking(1.2).foregroundStyle(ClaudeStatus.waiting.color)
            Text("\(count)").font(Theme.mono(11, weight: .semibold)).foregroundStyle(Theme.dim)
            Spacer()
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 8)
        .background(ClaudeStatus.waiting.color.opacity(0.12), in: .rect(cornerRadius: 12))
        .listRowInsets(EdgeInsets(top: 4, leading: 14, bottom: 2, trailing: 14))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(count == 1 ? "1 agent needs you" : "\(count) agents need you")
        .accessibilityAddTraits(.isHeader)
    }
}

struct GroupHeader: View {
    var section: HomeSection
    var collapsed: Bool
    var toggle: () -> Void
    var newTab: () -> Void
    var edit: () -> Void
    var delete: () -> Void
    var nestTargets: [TabGroup] = []
    /// Nest in that group, or nil = make top-level.
    var nest: (String?) -> Void = { _ in }

    var body: some View {
        let color = section.group.map { Color(hex: $0.color) } ?? Theme.dim
        HStack(spacing: 10) {
            if let p = section.parent {
                // A sub-group: indented under its parent, with the parent's colour as a rail.
                RoundedRectangle(cornerRadius: 1.5).fill(Color(hex: p.color)).frame(width: 3, height: 22)
                    .accessibilityHidden(true)
            }
            Button(action: toggle) {
                HStack(spacing: 8) {
                    Circle().fill(color).frame(width: 9, height: 9)
                        .shadow(color: color.opacity(0.7), radius: 4)
                    Text(section.group?.name.uppercased() ?? "UNGROUPED")
                        .font(Theme.mono(13, weight: .bold))
                        .tracking(1.2)
                        .foregroundStyle(color)
                    Text("\(section.tabs.count)")
                        .font(Theme.mono(11, weight: .semibold))
                        .foregroundStyle(Theme.dim)
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(Theme.dim)
                        .rotationEffect(.degrees(collapsed ? -90 : 0))
                }
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            Spacer()
            Button(action: newTab) {
                Image(systemName: "plus")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(color)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(section.group.map { "New tab in \($0.name)" } ?? "New tab")
            if section.group != nil {
                Menu {
                    Button(action: newTab) { Label("New tab here", systemImage: "plus") }
                    Button(action: edit) { Label("Rename or recolor", systemImage: "paintpalette") }
                    if !nestTargets.isEmpty {
                        Menu {
                            ForEach(nestTargets) { t in Button(t.name) { nest(t.id) } }
                        } label: { Label(section.parent == nil ? "Nest in group" : "Move to group", systemImage: "folder.badge.plus") }
                    }
                    if let p = section.parent {
                        Button { nest(nil) } label: { Label("Move out of \(p.name)", systemImage: "arrow.up.left") }
                    }
                    Divider()
                    Button(role: .destructive, action: delete) { Label("Delete group", systemImage: "trash") }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Theme.dim)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .accessibilityLabel("\(section.group?.name ?? "") options")
            }
        }
        .padding(.leading, 6)
        .background(color.opacity(0.12), in: .rect(cornerRadius: 12))
        .listRowInsets(EdgeInsets(top: 4, leading: section.parent == nil ? 14 : 34, bottom: 2, trailing: 14))
    }
}
