import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct TerminalScreen: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// The machine this terminal is on. Every read and write goes there, whatever is selected.
    let slot: String
    /// The tab it was opened on. A swipe on the header moves to another Claude tab of the same machine.
    private let openedTabId: String
    @State private var swipedTabId: String?
    /// Which way the header slides in after a swipe.
    @State private var swipeEdge: Edge = .trailing
    @State private var showActions = false
    @State private var container = TerminalContainer(frame: .zero)
    @State private var sessionId: String?
    @State private var directTyping = false
    @State private var showScrollback = false
    /// The history in place of the live mirror, opened by pulling the terminal down.
    @State private var showHistory = false
    /// The numbered menu on screen (Claude's question or permission prompt), shown as buttons.
    @State private var choices: [ScreenChoice] = []
    @State private var fontLabel: String?
    @State private var startingClaude = false
    /// The agent CLI asked to start here (ROUND8 B), for "Starting Codex…".
    @State private var startingProvider: String?
    /// When the last `claude.start` was accepted. The bar stays hidden while Claude boots.
    @State private var claudeStartedAt: Date?
    @State private var claudeStartError: String?
    /// Tab details: the account with its email, fetched only when asked.
    @State private var accountDetails: TabAccountReply.Details?
    /// Renaming: the pane (or the tab) and the text typed so far.
    /// Landscape with a split tab: both panes side by side, full screen. A tap on one opens it alone.
    @State private var splitView = true
    /// The second pane shown in the split, its own frames.
    @State private var companion = TerminalContainer(frame: .zero)
    @State private var renamingPane: TermSession?
    @State private var renamingTab = false
    @State private var newName = ""

    init(slot: String, tabId: String) {
        self.slot = slot
        openedTabId = tabId
    }

    private var tabId: String { swipedTabId ?? openedTabId }
    /// This tab's draft (text and attachments), kept in the model so it outlives this view.
    private var uploads: UploadQueue { model.draft(tabId, on: slot) }
    private var tab: TermTab? { model.tab(tabId, on: slot) }
    private var session: TermSession? {
        tab?.sessions.first { $0.id == sessionId } ?? tab?.primary
    }

    @Environment(\.verticalSizeClass) private var verticalSizeClass
    /// In landscape the keyboard leaves the side column little height, so its header steps aside.
    @State private var keyboardUp = false
    /// Phone on its side: terminal on the left at full height, controls in a column on the right.
    private var landscape: Bool { verticalSizeClass == .compact }

    /// The pane next to the open one in the split (the next in tab order, wrapping).
    private var companionId: String? {
        guard let list = tab?.sessions, list.count > 1 else { return nil }
        let i = list.firstIndex { $0.id == session?.id } ?? 0
        return list[(i + 1) % list.count].id
    }

    /// `-mock -split`: the split in portrait too, for simulator screenshots (a headless simulator can't turn).
    private var showSplit: Bool { (landscape || (LaunchOptions.mock && LaunchOptions.args.contains("-split"))) && splitView && companionId != nil }

    var body: some View {
        // One layout that changes axis, so the terminal view keeps its identity when the phone turns.
        let layout = landscape ? AnyLayout(HStackLayout(alignment: .top, spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        Group {
            if showSplit {
                splitArea
            } else {
                layout {
                    terminalArea
                        // The keyboard shrinks the side column, not the terminal's text.
                        .ignoresSafeArea(.keyboard, edges: landscape ? .all : [])
                    if landscape {
                        sidePanel
                    } else {
                        banners
                        controls
                    }
                }
            }
        }
        .onChange(of: showSplit ? companionId : nil, initial: true) { old, new in
            if let old, old != new, old != sessionId { model.detach(session: old, on: slot) }
            if let new { model.attach(session: new, on: slot) { [companion] f in companion.apply(f) } }
        }
        .toolbar(landscape ? .hidden : .automatic, for: .navigationBar)
        .statusBarHidden(landscape)
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in keyboardUp = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboardUp = false }
        .onChange(of: landscape, initial: true) { _, on in
            container.fitsHeight = on
            companion.fitsHeight = true
            // Turning the phone again starts with both panes.
            if on { splitView = true }
        }
        .background(Color(Theme.terminalBG))
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .alert(accountDetails?.label ?? "", isPresented: Binding(get: { accountDetails != nil }, set: { if !$0 { accountDetails = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text([accountDetails?.email, accountDetails?.plan, accountDetails?.organizationName].compactMap { $0 }.joined(separator: "\n"))
        }
        .toolbarBackground(Color(Theme.terminalBG), for: .navigationBar)
        .sheet(isPresented: $showScrollback) {
            if let sid = session?.id { ScrollbackSheet(slot: slot, sessionId: sid, title: tab?.title ?? "", screen: container.screenRows) }
        }
        .sheet(isPresented: $showActions) { actionsSheet }
        .alert("Rename pane", isPresented: Binding(get: { renamingPane != nil }, set: { if !$0 { renamingPane = nil } })) {
            TextField("Name", text: $newName)
            Button("Save") {
                if let s = renamingPane { Task { await model.perform(.sessionRename(sessionId: s.id, name: newName), on: slot) } }
            }
            if renamingPane?.name != nil {
                Button("Use its own title") {
                    if let s = renamingPane { Task { await model.perform(.sessionRename(sessionId: s.id, name: ""), on: slot) } }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Shown here and on your computer.")
        }
        .alert("Rename tab", isPresented: $renamingTab) {
            TextField("Title", text: $newName)
            Button("Save") {
                let id = tabId, title = newName
                if !title.trimmingCharacters(in: .whitespaces).isEmpty { Task { await model.perform(.tabRename(tabId: id, title: title), on: slot) } }
            }
            Button("Cancel", role: .cancel) {}
        }
        .onAppear {
            container.onSelectText = { showScrollback = true }
            container.onSwipePane = { step in stepPane(step) }
            container.onHistory = { withAnimation(.snappy) { showHistory = true } }
            container.onRows = { rows in
                let c = ScreenChoices.parse(rows)
                if c != choices { withAnimation(.snappy) { choices = c } }
            }
            container.onFontChange = { size, fit in
                flashFont(fit ? "Fit width · \(Int(size)) pt" : "\(String(format: "%g", size)) pt")
            }
            if sessionId == nil { sessionId = tab?.primary?.id }
        }
        .onChange(of: sessionId, initial: true) { old, new in
            showHistory = false
            // The old pane may now be the split's other half: then it stays subscribed.
            if let old, old != new, !(showSplit && old == companionId) { model.detach(session: old, on: slot) }
            if let new {
                model.attach(session: new, on: slot) { [container] f in container.apply(f) }
                // Direct typing goes to whichever pane is shown now.
                container.onSend = { [model] part in
                    switch part {
                    case let .key(k): model.key(new, k, on: slot)
                    case let .text(t): model.input(new, t, on: slot)
                    }
                }
            }
        }
        .onChange(of: session?.agentProvider) { _, agent in
            if agent != nil {
                claudeStartedAt = nil
                claudeStartError = nil
            }
        }
        .onDisappear {
            if let sid = sessionId {
                model.detach(session: sid, on: slot)
                model.clearTrustPrompt(sid, on: slot)
            }
            container.term.keyboardEnabled = false
            _ = container.term.resignFirstResponder()
        }
        .onChange(of: directTyping) { _, on in
            container.term.keyboardEnabled = on
            if on { _ = container.term.becomeFirstResponder() } else { _ = container.term.resignFirstResponder() }
        }
        .onChange(of: LaunchOptions.screen == "scrollback", initial: true) { _, open in
            if open { showScrollback = true }
        }
        .onChange(of: LaunchOptions.screen == "actions" && tab != nil, initial: true) { _, open in
            if open { showActions = true }
        }
        // Opened before the tree had this tab (a deep link, a push, a tab still being created): attach
        // as soon as it shows up.
        .onChange(of: tab?.primary?.id) { _, id in
            if sessionId == nil, let id { sessionId = id }
        }
    }

    /// Both panes of a split tab, side by side at full height. Glance view: a tap opens that pane alone
    /// with the keys and the composer, the split button brings this back.
    private var splitArea: some View {
        HStack(spacing: 2) {
            splitPane(container, id: session?.id, label: session?.displayName)
            splitPane(companion, id: companionId, label: tab?.sessions.first { $0.id == companionId }?.displayName)
        }
        .background(Theme.bg)
        .overlay(alignment: .topLeading) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left").font(.system(size: 16, weight: .semibold)).frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .capsule)
            .padding(8)
            .accessibilityLabel("Back")
        }
    }

    private func splitPane(_ c: TerminalContainer, id: String?, label: String?) -> some View {
        TerminalCanvas(container: c)
            .overlay {
                // Glance only: a tap anywhere opens this pane alone.
                Color.clear.contentShape(.rect).onTapGesture {
                    if let id { selectPane(id) }
                    withAnimation(.snappy) { splitView = false }
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if let label {
                    Text(label).font(Theme.mono(11, weight: .semibold)).lineLimit(1)
                        .padding(.horizontal, 8).padding(.vertical, 4)
                        .glassEffect(.regular, in: .capsule)
                        .padding(6)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(label ?? "Pane"). Opens it alone.")
            .accessibilityAddTraits(.isButton)
    }

    private var terminalArea: some View {
        VStack(spacing: 0) {
            if let tab, tab.sessions.count > 1 {
                PaneStrip(sessions: tab.sessions, selected: session?.id,
                          onSelect: selectPane,
                          onRename: { s in newName = s.name ?? s.displayName; renamingPane = s },
                          onClearName: { s in Task { await model.perform(.sessionRename(sessionId: s.id, name: ""), on: slot) } })
            }
            terminalCanvas
        }
    }

    private var terminalCanvas: some View {
        ZStack(alignment: .top) {
            TerminalCanvas(container: container)
                // In landscape the left edge holds the Dynamic Island, so text stays inside the safe area there.
                .ignoresSafeArea(.container, edges: landscape ? [] : .horizontal)
            if showHistory, let sid = session?.id {
                TerminalHistory(slot: slot, sessionId: sid, screen: container.screenRows, fontSize: container.fontSize) {
                    withAnimation(.snappy) { showHistory = false }
                }
                .ignoresSafeArea(.container, edges: landscape ? [] : .horizontal)
                .transition(.move(edge: .top).combined(with: .opacity))
            }
            if let fontLabel {
                Text(fontLabel)
                    .font(Theme.mono(12, weight: .semibold))
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.top, 10)
                    .transition(.opacity.combined(with: .scale(scale: 0.9)))
            }
            if !model.connection(on: slot).isOnline {
                Label(model.connection(on: slot).label, systemImage: "moon.zzz.fill")
                    .font(Theme.mono(12, weight: .semibold))
                    .padding(.horizontal, 12).padding(.vertical, 6)
                    .glassEffect(.regular.tint(.orange.opacity(0.2)), in: .capsule)
                    .padding(.top, 10)
            }
        }
    }

    @ViewBuilder private var banners: some View {
        if let detail = waitingDetail {
            WaitingBanner(detail: detail)
        }
        if let sid = session?.id, model.hasTrustPrompt(sid, on: slot) {
            TrustHintBanner { model.clearTrustPrompt(sid, on: slot) }
        }
    }

    private var controls: some View {
        VStack(spacing: 8) {
            ClaudeChipRow(state: chipState, enabled: model.connection(on: slot).isOnline && session != nil,
                          canResume: model.supportsResume(on: slot),
                          error: claudeStartError,
                          providers: model.providers(on: slot), selectedProvider: model.lastProvider(on: slot),
                          accounts: { model.agentAccounts($0, on: slot) },
                          selectedAccount: { model.startAccount(for: $0, on: slot) },
                          replies: model.customReplies,
                          onStop: { sendKey(.esc) },
                          onPlan: { sendKey(.shiftTab) },
                          onCommand: submit,
                          onStart: { p, a in startAgent(p, account: a ?? model.startAccount(for: p, on: slot)) },
                          onResume: { p in startAgent(p, account: model.startAccount(for: p, on: slot), resume: true) },
                          onMore: { showActions = true },
                          onDismissError: { withAnimation(.snappy) { claudeStartError = nil } })
            if waitingDetail != nil, !choices.isEmpty {
                ChoiceRow(choices: choices, wrap: landscape, pick: pick)
            }
            KeyBar(directTyping: $directTyping, wrap: landscape) { key in
                guard let sid = session?.id else { return }
                switch key {
                case let .key(k): model.key(sid, k, on: slot)
                case let .text(t): model.input(sid, t, on: slot)
                }
            }
            Composer(uploads: uploads, agent: AgentProvider.label(session?.agentProvider ?? AgentProvider.claude),
                     agentRunning: { if case .claude = chipState { true } else if case .agent = chipState { true } else { false } }(),
                     dialogOpen: chipState == .claude(working: false, waiting: true) || chipState == .claude(working: true, waiting: true),
                     online: model.connection(on: slot).isOnline && session != nil,
                     loadPrompts: model.hasPrompts(on: slot) ? { [model, slot] in try await model.prompts(on: slot) } : nil,
                     canAttach: !model.isRelay(on: slot)) { text in
                guard let sid = session?.id else { return }
                model.submit(sid, text, on: slot)
            }
        }
        .padding(.top, 8)
        .padding(.bottom, 6)
        .background(Theme.bg)
    }

    /// The landscape column: back, the tab header, banners, then the same controls as in portrait.
    private var sidePanel: some View {
        VStack(spacing: 0) {
            if !keyboardUp { panelHeader }
            banners
            Spacer(minLength: 0)
            controls
        }
        .frame(width: 330)
        .background(Theme.bg)
    }

    private var panelHeader: some View {
        HStack(spacing: 6) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left").font(.system(size: 16, weight: .semibold)).frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: .capsule)
            .accessibilityLabel("Back")
            header.frame(maxWidth: .infinity)
            if (tab?.sessions.count ?? 0) > 1 {
                Button { withAnimation(.snappy) { splitView = true } } label: {
                    Image(systemName: "rectangle.split.2x1").font(.system(size: 15, weight: .semibold)).frame(width: 44, height: 44)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
                .accessibilityLabel("Show both panes")
            }
            Menu { menuItems } label: {
                Image(systemName: "ellipsis").font(.system(size: 15, weight: .bold)).frame(width: 44, height: 44)
            }
            .glassEffect(.regular.interactive(), in: .capsule)
            .accessibilityLabel("Terminal menu")
        }
        .padding(.horizontal, 10)
        .padding(.top, 8)
    }

    // MARK: Chip row (ROUND4)

    /// Claude's own state for this pane, else a shell (or another program) without it.
    private var chipState: ChipRowState {
        if let s = session, s.isClaude {
            let st = s.claude?.status
            return .claude(working: st == .working, waiting: st == .waiting)
        }
        // Codex or Gemini runs here (ROUND8 B): no Claude chips, no Start. Checked before "Starting", so the
        // chip row flips as soon as the tree shows the agent.
        if let p = session?.agentProvider { return .agent(p) }
        let booting = AgentProvider.label(startingProvider ?? model.bootingProvider(tabId, on: slot) ?? model.lastProvider(on: slot) ?? AgentProvider.claude)
        if startingClaude || model.isClaudeBooting(tabId, on: slot) { return .starting(booting) }
        if let t = claudeStartedAt, Date().timeIntervalSince(t) < 20 { return .starting(booting) }
        if let s = session, s.kind == "other" { return .noClaude(busy: s.job.flatMap { $0.isEmpty ? nil : $0 } ?? "A program") }
        return .noClaude(busy: nil)
    }

    private func sendKey(_ k: TermKey) {
        guard let sid = session?.id else { return }
        model.key(sid, k, on: slot)
    }

    /// Picks a menu option: one arrow at a time toward it, then Enter, so it works in every Claude
    /// menu whether or not it takes digits. Each step waits for the screen to show the highlight one
    /// row further in the same menu, and Enter goes only once the live screen highlights exactly the
    /// tapped option. A menu that changed or vanished in between stops it, nothing gets confirmed.
    private func pick(_ c: ScreenChoice) {
        guard let sid = session?.id, let from = choices.first(where: \.selected)?.n else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        let labels = choices.map(\.text)
        let sameMenu = { choices.map(\.text) == labels }
        let highlighted = { choices.first(where: \.selected)?.n }
        Task {
            var at = from
            while at != c.n {
                let next = at + (c.n > at ? 1 : -1)
                model.key(sid, c.n > at ? .down : .up, on: slot)
                guard await waitFor({ sameMenu() && highlighted() == next }) else { return abandon() }
                at = next
            }
            guard sameMenu(), highlighted() == c.n else { return abandon() }
            model.key(sid, .enter, on: slot)
        }
    }

    /// Polls the screen state for up to 1.5 s.
    private func waitFor(_ ok: () -> Bool) async -> Bool {
        for _ in 0..<30 {
            if ok() { return true }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return ok()
    }

    private func abandon() {
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
    }

    /// A slash command from a chip or the sheet: clears an unsent draft in Claude's prompt first.
    private func submit(_ text: String) {
        guard let sid = session?.id else { return }
        Task { await model.claudeCommand(sid, text, on: slot) }
    }

    private var actionsSheet: some View {
        let s = session
        return ClaudeActionsSheet(
            tabTitle: tab?.title ?? "Tab",
            folder: s?.cwd.map { ClaudeRecents.abbreviate($0) },
            hasClaude: s?.isClaude ?? false,
            canResume: model.supportsResume(on: slot),
            status: s?.isClaude == true ? s?.claude?.status : nil,
            online: model.connection(on: slot).isOnline && tab != nil,
            onCommand: submit,
            onExit: {
                guard let sid = s?.id else { return }
                let st = s?.claude?.status
                Task { await model.exitClaude(sid, on: slot, interrupt: st == .working || st == .waiting) }
            },
            onStart: { startLast() },
            onResume: { startLast(resume: true) },
            onNewHere: { Task { await model.newClaudeBeside(tabId, session: s, on: slot) } },
            onClose: { closeTab() },
            // Hidden for a tab the bridge can't raise there (canFocus false, e.g. a PTY holder).
            onShowOnMac: tab?.focusable == false ? nil : { Task { await model.perform(.tabFocus(tabId: tabId), on: slot) } },
            machineName: model.machineName(on: slot),
            machineSymbol: model.machineSymbol(on: slot),
            startName: AgentProvider.label(model.lastProvider(on: slot) ?? AgentProvider.claude),
            runningAgent: s?.agentProvider.flatMap { $0 == AgentProvider.claude ? nil : AgentProvider.label($0) }
        )
    }

    private func closeTab() {
        let id = tabId
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        Task {
            guard await model.perform(.tabClose(tabId: id), on: slot) != nil else { return }
            // The sheet is still sliding away: pop after it.
            try? await Task.sleep(for: .milliseconds(350))
            if tabId == id { dismiss() }
        }
    }

    // MARK: Panes of a split tab

    private func selectPane(_ id: String) {
        guard id != sessionId else { return }
        if let sid = sessionId { model.clearTrustPrompt(sid, on: slot) }
        withAnimation(.snappy) { sessionId = id }
    }

    /// Swipe up on the terminal: next pane. Wraps around.
    private func stepPane(_ step: Int) {
        guard let list = tab?.sessions, list.count > 1 else { return }
        let i = list.firstIndex { $0.id == session?.id } ?? 0
        let next = list[(i + step + list.count) % list.count]
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        selectPane(next.id)
    }

    // MARK: Header swipe between Claude tabs (ROUND4 extra)

    /// The machine's Claude tabs in Home order, with this tab in its place even when it has no Claude.
    private var swipeTabs: [TermTab] {
        var list = model.claudeTabs(on: slot)
        if let t = tab, !list.contains(where: { $0.id == t.id }) {
            let i = list.firstIndex { ($0.index) > t.index } ?? list.endIndex
            list.insert(t, at: i)
        }
        return list
    }

    private func swipe(_ step: Int) {
        let list = swipeTabs
        guard list.count > 1, let i = list.firstIndex(where: { $0.id == tabId }) else { return }
        let j = i + step
        guard list.indices.contains(j) else {
            UIImpactFeedbackGenerator(style: .rigid).impactOccurred(intensity: 0.6)
            return
        }
        let next = list[j]
        UISelectionFeedbackGenerator().selectionChanged()
        swipeEdge = step > 0 ? .trailing : .leading
        if let sid = sessionId { model.clearTrustPrompt(sid, on: slot) }
        claudeStartError = nil
        claudeStartedAt = nil
        withAnimation(.snappy(duration: 0.3)) {
            swipedTabId = next.id
            sessionId = (next.sessions.first(where: \.isClaude) ?? next.primary)?.id
        }
    }

    /// The actions sheet's Start and Resume: the last used provider on its last account.
    private func startLast(resume: Bool = false) {
        let p = model.lastProvider(on: slot) ?? AgentProvider.claude
        startAgent(p, account: model.startAccount(for: p, on: slot), resume: resume)
    }

    private func startAgent(_ provider: String, account: String?, resume: Bool = false) {
        guard let sid = session?.id, !startingClaude else { return }
        withAnimation(.snappy) {
            startingClaude = true
            startingProvider = provider
            claudeStartError = nil
        }
        Task {
            do {
                try await model.startAgent(sid, provider: provider, on: slot, account: account, resume: resume)
                claudeStartedAt = Date()
                // The bridge re-checks the pane every 10 s. Show the bar again if the agent never shows up.
                try? await Task.sleep(for: .seconds(20))
                if session?.agentProvider == nil { claudeStartedAt = nil }
            } catch {
                claudeStartError = Self.startMessage(error, provider: provider)
            }
            startingClaude = false
        }
    }

    static func startMessage(_ error: Error, provider: String = AgentProvider.claude) -> String {
        AgentProvider.startError(code: (error as? BridgeError)?.code, provider: provider) ?? error.localizedDescription
    }

    private var waitingDetail: String? {
        guard let c = session?.claude ?? tab?.claude, c.status == .waiting else { return nil }
        return c.detail ?? "Claude is waiting for you"
    }

    /// Title, status and folder. Several Claude tabs: a small page indicator, and the whole header swipes.
    private var header: some View {
        VStack(spacing: 2) {
            HStack(spacing: 6) {
                if let g = model.group(tab?.groupId, on: slot) {
                    Circle().fill(Color(hex: g.color)).frame(width: 7, height: 7)
                }
                Text(tab?.title ?? "Closed").font(.subheadline.weight(.semibold)).lineLimit(1)
                if let s = (session?.claude ?? tab?.claude)?.status { StatusChip(status: s, compact: true) }
                if let a = session?.account { AccountBadge(account: a) }
            }
            HStack(spacing: 6) {
                // ROUND8 B: always say which agent CLI and model run here.
                session?.providerBadge
                if let cwd = session?.cwd {
                    Text(model.hasSeveralMachines ? "\(model.machineName(on: slot)) · \(cwd.abbreviatedPath)" : cwd.abbreviatedPath)
                        .font(Theme.mono(10)).foregroundStyle(Theme.dim).lineLimit(1).truncationMode(.head)
                } else if model.hasSeveralMachines {
                    Text(model.machineName(on: slot)).font(Theme.mono(10)).foregroundStyle(Theme.dim)
                }
                let list = swipeTabs
                if list.count > 1, let i = list.firstIndex(where: { $0.id == tabId }) {
                    Text("\(i + 1)/\(list.count)")
                        .font(Theme.mono(9, weight: .bold))
                        .foregroundStyle(Theme.dim)
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Theme.surfaceHi, in: .capsule)
                        .accessibilityLabel("Claude tab \(i + 1) of \(list.count)")
                }
            }
        }
        .frame(maxWidth: 260)
    }

    @ViewBuilder private var menuItems: some View {
        if let s = session {
            Button { newName = s.name ?? s.displayName; renamingPane = s } label: {
                Label(tab?.sessions.count ?? 0 > 1 ? "Rename pane" : "Rename", systemImage: "pencil")
            }
        }
        if let tab, tab.sessions.count > 1 {
            Button { newName = tab.title; renamingTab = true } label: { Label("Rename tab", systemImage: "rectangle.and.pencil.and.ellipsis") }
        }
        if let a = session?.account, let sid = session?.id {
            Button {
                Task { accountDetails = await model.tabAccountDetails(sid, on: slot) ?? .init(id: a.id, label: a.label, plan: a.plan) }
            } label: { Label("Claude account: \(a.label)", systemImage: "person.crop.circle") }
        }
        Button { showScrollback = true } label: { Label("Copy text", systemImage: "doc.on.doc") }
        Button { container.fitToWidth() } label: {
            Label(landscape ? "Fit to screen" : "Fit to width", systemImage: landscape ? "arrow.up.left.and.arrow.down.right" : "arrow.left.and.right")
        }
        if tab?.focusable != false {
            Button {
                Task { await model.perform(.tabFocus(tabId: tabId), on: slot) }
            } label: { Label("Show on \(model.machineName(on: slot))", systemImage: model.machineSymbol(on: slot)) }
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .principal) {
            header
                .id(tabId)
                .transition(.push(from: swipeEdge))
                .contentShape(.rect)
                .gesture(DragGesture(minimumDistance: 18).onEnded { v in
                    let dx = v.translation.width
                    guard abs(dx) > 36, abs(dx) > abs(v.translation.height) * 1.5 else { return }
                    swipe(dx < 0 ? 1 : -1)
                })
                .accessibilityElement(children: .combine)
                .accessibilityHint(swipeTabs.count > 1 ? "Swipe left or right for the next Claude tab" : "")
                .accessibilityAdjustableAction { dir in
                    switch dir {
                    case .increment: swipe(1)
                    case .decrement: swipe(-1)
                    @unknown default: break
                    }
                }
        }
        ToolbarItem(placement: .topBarTrailing) {
            Menu { menuItems } label: {
                Image(systemName: "ellipsis")
            }
        }
    }

    private func flashFont(_ s: String) {
        withAnimation(.snappy) { fontLabel = s }
        let current = s
        Task {
            try? await Task.sleep(for: .seconds(1.2))
            if fontLabel == current { withAnimation(.smooth) { fontLabel = nil } }
        }
    }

    /// Paths go into a shell or Claude prompt, so quote anything unusual.
    static func shellQuote(_ p: String) -> String {
        let safe = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "/._-+~@%"))
        if p.unicodeScalars.allSatisfy({ safe.contains($0) }) { return p }
        return "'" + p.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}

/// Claude started in a folder outside ~/code, so its own folder trust prompt waits in the terminal.
struct TrustHintBanner: View {
    var dismiss: () -> Void
    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "checkmark.shield").foregroundStyle(ClaudeStatus.waiting.color)
            Text("Answer Claude's trust prompt in the terminal")
                .font(.footnote.weight(.medium)).foregroundStyle(Theme.text).lineLimit(2)
            Spacer(minLength: 0)
            Button(action: dismiss) {
                Image(systemName: "xmark").font(.caption.weight(.bold)).foregroundStyle(Theme.dim)
                    .frame(width: 44, height: 44).contentShape(.rect)
            }
                .buttonStyle(.plain)
                .padding(.vertical, -12).padding(.trailing, -10)
                .accessibilityLabel("Dismiss")
        }
        .padding(.horizontal, 14).padding(.vertical, 9)
        .background(ClaudeStatus.waiting.color.opacity(0.12))
    }
}

struct WaitingBanner: View {
    var detail: String
    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "hand.raised.fill").foregroundStyle(ClaudeStatus.waiting.color)
            Text(detail).font(.footnote.weight(.medium)).foregroundStyle(Theme.text).lineLimit(2)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14).padding(.vertical, 9)
        .background(ClaudeStatus.waiting.color.opacity(0.12))
        .overlay(alignment: .top) { Rectangle().fill(ClaudeStatus.waiting.color.opacity(0.35)).frame(height: 0.5) }
    }
}

// MARK: - Menu answers

/// One numbered option of a menu Claude draws (" ❯ 1. Yes"), read off the screen.
struct ScreenChoice: Equatable, Identifiable {
    let n: Int
    let text: String
    let selected: Bool
    var id: Int { n }
}

enum ScreenChoices {
    /// " ❯ 1. Yes", "  2. No": a short indent, the cursor or a space, the number, the label.
    private static let option = /^ {0,4}([❯>]?) *(\d{1,2})\. +(\S.*)$/

    /// The last menu on screen: options numbered 1, 2, 3… in order, exactly one with the cursor.
    /// Deeper-indented rows (descriptions, wrapped labels) and blank rows may sit between options.
    /// Numbered lists in Claude's text have no cursor, so they never count.
    static func parse(_ rows: [String]) -> [ScreenChoice] {
        var best: [ScreenChoice] = []
        var run: [ScreenChoice] = []
        func close() {
            if run.count >= 2, run.filter(\.selected).count == 1 { best = run }
            run = []
        }
        for raw in rows {
            let row = unboxed(raw)
            if let m = row.wholeMatch(of: option), let n = Int(m.2) {
                let c = ScreenChoice(n: n, text: String(m.3).trimmingCharacters(in: .whitespaces), selected: !m.1.isEmpty)
                if n == (run.last?.n ?? 0) + 1 { run.append(c); continue }
                close()
                if n == 1 { run = [c] }
                continue
            }
            let indent = row.prefix { $0 == " " }.count
            if run.isEmpty || row.allSatisfy({ $0 == " " }) || indent >= 5 { continue }
            close()
        }
        close()
        return best
    }

    /// A row inside a drawn box ("│ ❯ 1. Yes   │") without its side borders and padding.
    private static func unboxed(_ row: String) -> String {
        var r = Substring(row)
        while r.last == " " { r = r.dropLast() }
        guard r.drop(while: { $0 == " " }).first == "│", r.last == "│" else { return String(r) }
        r = r.drop(while: { $0 == " " }).dropFirst().dropLast()
        while r.last == " " { r = r.dropLast() }
        return String(r)
    }
}

/// Claude's menu as buttons: a tap picks that option, no arrows needed.
struct ChoiceRow: View {
    var choices: [ScreenChoice]
    var wrap = false
    var pick: (ScreenChoice) -> Void

    var body: some View {
        if wrap {
            VStack(spacing: 6) { buttons }.padding(.horizontal, 10)
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) { buttons }.padding(.horizontal, 10)
            }
        }
    }

    @ViewBuilder private var buttons: some View {
        ForEach(choices) { c in
            Button { pick(c) } label: {
                HStack(spacing: 6) {
                    Text("\(c.n)").font(Theme.mono(12, weight: .bold)).foregroundStyle(Theme.dim)
                    Text(c.text).font(.subheadline.weight(.semibold)).lineLimit(1)
                        // A long option must not push the others off screen.
                        .frame(maxWidth: wrap ? nil : 150, alignment: .leading)
                }
                .padding(.horizontal, 14)
                .frame(maxWidth: wrap ? .infinity : nil, minHeight: 44, alignment: .leading)
            }
            .buttonStyle(.plain)
            .foregroundStyle(c.selected ? ClaudeStatus.waiting.color : Theme.text)
            .glassEffect(.regular.tint(c.selected ? ClaudeStatus.waiting.color.opacity(0.25) : nil).interactive(), in: .capsule)
            .accessibilityIdentifier("choice.\(c.n)")
            .accessibilityLabel("Answer \(c.n): \(c.text)")
        }
    }
}

// MARK: - Key bar

struct KeyBar: View {
    @Binding var directTyping: Bool
    /// The narrow landscape column: keys in a grid instead of one scrolling row.
    var wrap = false
    var send: (KeyTranslator.Either) -> Void

    private struct K: Identifiable {
        var id: String { label }
        let label: String
        /// What VoiceOver says.
        let spoken: String
        var symbol: String? = nil
        let action: KeyTranslator.Either
        var accent = false
        /// The key used most: wider and tinted.
        var primary = false
    }

    /// Most used first: Enter, then the arrows, the rare keys at the end of the row.
    private let keys: [K] = [
        K(label: "enter", spoken: "Return", symbol: "return", action: .key(.enter), primary: true),
        K(label: "up", spoken: "Up arrow", symbol: "arrow.up", action: .key(.up)),
        K(label: "down", spoken: "Down arrow", symbol: "arrow.down", action: .key(.down)),
        K(label: "esc", spoken: "Escape", action: .key(.esc)),
        K(label: "⇧tab", spoken: "Shift Tab", action: .key(.shiftTab)),
        K(label: "^C", spoken: "Control C", action: .key(.ctrlC), accent: true),
        K(label: "left", spoken: "Left arrow", symbol: "arrow.left", action: .key(.left)),
        K(label: "right", spoken: "Right arrow", symbol: "arrow.right", action: .key(.right)),
        K(label: "tab", spoken: "Tab", action: .key(.tab)),
        K(label: "/", spoken: "Slash", action: .text("/")),
        K(label: "!", spoken: "Exclamation mark", action: .text("!")),
    ]

    var body: some View {
        if wrap {
            GlassEffectContainer(spacing: 6) {
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 6), count: 6), spacing: 6) { buttons }
                    .padding(.horizontal, 10)
            }
        } else {
            ScrollView(.horizontal, showsIndicators: false) {
                GlassEffectContainer(spacing: 6) {
                    HStack(spacing: 6) { buttons }
                        .padding(.horizontal, 10)
                }
            }
        }
    }

    @ViewBuilder private var buttons: some View {
        Button {
            directTyping.toggle()
        } label: {
            Image(systemName: directTyping ? "keyboard.chevron.compact.down" : "keyboard")
                .font(.system(size: 15, weight: .semibold))
                .frame(width: 44, height: 44)
        }
        .buttonStyle(.plain)
        .foregroundStyle(directTyping ? Theme.moon : Theme.text)
        .glassEffect(.regular.tint(directTyping ? Theme.moon.opacity(0.25) : nil).interactive(), in: .capsule)
        .accessibilityLabel(directTyping ? "Hide keyboard" : "Type directly into the terminal")

        ForEach(keys) { k in
            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                send(k.action)
            } label: {
                Group {
                    if let s = k.symbol { Image(systemName: s).font(.system(size: 14, weight: .semibold)) }
                    else { Text(k.label).font(Theme.mono(14, weight: .semibold)) }
                }
                .frame(minWidth: wrap ? 0 : (k.primary ? 72 : 44), maxWidth: wrap ? .infinity : nil, minHeight: 44)
                .padding(.horizontal, wrap ? 0 : 4)
            }
            .buttonStyle(.plain)
            .foregroundStyle(k.primary ? Theme.moon : k.accent ? Color(red: 1, green: 0.5, blue: 0.5) : Theme.text)
            .glassEffect(.regular.tint(k.primary ? Theme.moon.opacity(0.3) : nil).interactive(), in: .capsule)
            .accessibilityLabel(k.spoken)
        }
    }
}

// MARK: - Composer

struct PendingFile: Identifiable, Equatable {
    let id = UUID()
    /// Nil while a picked photo still loads from the library.
    var url: URL?
    /// The name sent to the Mac.
    var name: String
    /// What the chip shows ("Photo 1", "Video", "notes.pdf").
    var label: String
    let isVideo: Bool

    init(url: URL?, name: String, isVideo: Bool, label: String? = nil) {
        self.url = url
        self.name = name
        self.isVideo = isVideo
        self.label = label ?? (isVideo ? "Video" : name)
    }
}

/// One tab's draft: the typed text and its attachments. Lives in AppModel per tab, so it survives a
/// rotation, the landscape split and leaving the screen, and never follows a swipe to another tab.
/// Uploads run strictly one after another (the bridge takes one per device, 429 otherwise).
@Observable
final class UploadQueue {
    enum State: Equatable {
        case preparing, queued, uploading
        case ready(paths: [String], note: String?)
        case failed(String)
    }

    var items: [PendingFile] = []
    var states: [UUID: State] = [:]
    var text = ""
    /// The user tapped Send while files were still on their way: send as soon as the last one lands.
    var sendWhenReady = false
    /// Plain shell in the tab: finished paths go into the text field, so the user decides the command.
    var inlinePaths = false
    @ObservationIgnored var uploader: ((URL, String) async throws -> UploadResult)?
    @ObservationIgnored private var draining = false
    @ObservationIgnored private var current: (id: UUID, task: Task<UploadResult, Error>)?

    var busy: Bool { states.values.contains { $0 == .preparing || $0 == .queued || $0 == .uploading } }
    var hasReady: Bool { states.values.contains { if case .ready = $0 { true } else { false } } }
    var pendingCount: Int { states.values.filter { $0 == .preparing || $0 == .queued || $0 == .uploading }.count }

    func add(_ files: [PendingFile]) {
        withAnimation(.snappy) { items.append(contentsOf: files) }
        for f in files { states[f.id] = f.url == nil ? .preparing : .queued }
        drain()
    }

    /// A photo finished loading from the library (or failed to).
    func loaded(_ id: UUID, url: URL?, name: String?) {
        guard let i = items.firstIndex(where: { $0.id == id }) else { if let url { try? FileManager.default.removeItem(at: url) }; return }
        if let url, let name {
            items[i].url = url
            items[i].name = name
            states[id] = .queued
            drain()
        } else {
            states[id] = .failed("Couldn't load this photo")
        }
    }

    func retry(_ id: UUID) {
        guard case .failed = states[id], items.first(where: { $0.id == id })?.url != nil else { return }
        states[id] = .queued
        drain()
    }

    func dismiss(_ id: UUID) {
        if current?.id == id { current?.task.cancel() }
        if let url = items.first(where: { $0.id == id })?.url { try? FileManager.default.removeItem(at: url) }
        states[id] = nil
        withAnimation(.snappy) { items.removeAll { $0.id == id } }
    }

    private func drain() {
        guard !draining, let uploader else { return }
        draining = true
        Task {
            while let f = items.first(where: { states[$0.id] == .queued }), let url = f.url {
                states[f.id] = .uploading
                do {
                    let send = try await ImageShrink.prepared(url, isVideo: f.isVideo)
                    let r = try await uploadRetrying(f.id, url: send.url, name: send.name, uploader)
                    if send.url != url { try? FileManager.default.removeItem(at: send.url) }
                    try? FileManager.default.removeItem(at: url)
                    guard states[f.id] == .uploading else { continue }
                    let frames = r.frames ?? []
                    // Claude can't open a video: its frames go instead. Without ffmpeg the chip says so.
                    let paths = f.isVideo && !frames.isEmpty ? frames : [r.path]
                    let note: String? = f.isVideo ? (frames.isEmpty ? "Claude can't watch video, no ffmpeg on your computer" : "\(frames.count) frames") : nil
                    UINotificationFeedbackGenerator().notificationOccurred(.success)
                    if inlinePaths {
                        let quoted = paths.map(TerminalScreen.shellQuote).joined(separator: " ")
                        text = text.isEmpty || text.hasSuffix(" ") ? text + quoted + " " : text + " " + quoted + " "
                        states[f.id] = nil
                        withAnimation(.snappy) { items.removeAll { $0.id == f.id } }
                    } else {
                        states[f.id] = .ready(paths: paths, note: note)
                    }
                } catch {
                    guard states[f.id] == .uploading else { continue }
                    UINotificationFeedbackGenerator().notificationOccurred(.warning)
                    states[f.id] = .failed(Task.isCancelled ? "Cancelled" : error.localizedDescription)
                }
            }
            draining = false
        }
    }

    /// Another upload of this device (the watch, a second phone screen) may hold the bridge: wait and retry.
    private func uploadRetrying(_ id: UUID, url: URL, name: String, _ up: @escaping (URL, String) async throws -> UploadResult) async throws -> UploadResult {
        var delay = 0.5
        for attempt in 0..<6 {
            let t = Task { try await up(url, name) }
            current = (id, t)
            defer { current = nil }
            do { return try await t.value } catch {
                let busy = error.localizedDescription.contains("already running")
                if !busy || attempt == 5 || states[id] != .uploading { throw error }
                try await Task.sleep(for: .seconds(delay))
                delay *= 2
            }
        }
        throw BridgeError.badResponse
    }

    /// The ready paths in the order the files were added, shell-quoted. Their chips go away.
    func take() -> [String] {
        let done = items.filter { if case .ready = states[$0.id] { true } else { false } }
        let paths = done.flatMap { f -> [String] in if case let .ready(p, _) = states[f.id] { p } else { [] } }.map(TerminalScreen.shellQuote)
        for f in done { states[f.id] = nil }
        withAnimation(.snappy) { items.removeAll { f in done.contains { $0.id == f.id } } }
        return paths
    }

    /// What one send types, as one line: the paths, then the text. A slash command stays in front.
    static func message(paths: [String], text: String) -> String {
        guard !paths.isEmpty else { return text }
        if text.isEmpty { return paths.joined(separator: " ") }
        if text.hasPrefix("/") { return ([text] + paths).joined(separator: " ") }
        return (paths + [text]).joined(separator: " ")
    }
}

/// Photos as JPEG at most 2048 px on the long side: HEIC is not something Claude can read, and a full
/// 12 MP image is slow over cellular and costs tokens for nothing. Videos, GIFs and other files pass as they are.
nonisolated enum ImageShrink {
    static let maxPixels = 2048

    static func prepared(_ url: URL, isVideo: Bool) async throws -> (url: URL, name: String) {
        let name = url.lastPathComponent.replacingOccurrences(of: #"^[0-9A-Fa-f]{8}-"#, with: "", options: .regularExpression)
        guard !isVideo, let type = UTType(filenameExtension: url.pathExtension), type.conforms(to: .image), !type.conforms(to: .gif) else { return (url, name) }
        return try await Task.detached(priority: .userInitiated) {
            guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let img = CGImageSourceCreateThumbnailAtIndex(src, 0, [
                      kCGImageSourceCreateThumbnailFromImageAlways: true,
                      kCGImageSourceCreateThumbnailWithTransform: true,
                      kCGImageSourceThumbnailMaxPixelSize: maxPixels,
                  ] as CFDictionary),
                  let data = UIImage(cgImage: img).jpegData(compressionQuality: 0.85) else { return (url, name) }
            let jpgName = (name as NSString).deletingPathExtension + ".jpg"
            let out = TempFiles.unique(name: jpgName)
            try data.write(to: out)
            return (out, jpgName)
        }.value
    }
}

struct Composer: View {
    @Bindable var uploads: UploadQueue
    /// The agent the text goes to ("Codex"), for the placeholder.
    var agent = "Claude"
    /// Claude or another agent CLI runs in the tab. False: a plain shell.
    var agentRunning = true
    /// A permission dialog is open: Enter would answer it.
    var dialogOpen = false
    var online = true
    /// Loads the machine's saved prompts. Nil hides the button (no prompts folder on that machine).
    var loadPrompts: (() async throws -> [SavedPrompt])? = nil
    /// Attachments upload over HTTPS to the machine, which only a direct (Tailscale) pairing has.
    var canAttach = true
    var onSend: (String) -> Void

    @State private var showPrompts = false
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var showCamera = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var notice: String?
    @FocusState private var focused: Bool

    private var hasContent: Bool { !uploads.text.isEmpty || uploads.hasReady || uploads.busy }

    var body: some View {
        VStack(spacing: 8) {
            if let n = notice ?? (uploads.sendWhenReady ? "Sends when \(uploads.pendingCount == 1 ? "the upload finishes" : "\(uploads.pendingCount) uploads finish")" : nil) {
                Text(n)
                    .font(.caption.weight(.medium)).foregroundStyle(Theme.dim)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 18)
                    .transition(.opacity)
            }
            if !uploads.items.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(uploads.items) { f in uploadChip(f) }
                    }
                    .padding(.horizontal, 12)
                }
            }
            HStack(alignment: .bottom, spacing: 8) {
                if canAttach {
                Menu {
                    if CameraPicker.isAvailable {
                        Button { showCamera = true } label: { Label("Camera", systemImage: "camera") }
                    }
                    Button { showPhotos = true } label: { Label("Photos & videos", systemImage: "photo.on.rectangle") }
                    Button { showFiles = true } label: { Label("Files", systemImage: "folder") }
                    // Always offered: hasImages read at render time goes stale after copying in another app.
                    Button { pasteImages() } label: { Label("Paste images", systemImage: "doc.on.clipboard") }
                } label: {
                    Image(systemName: "paperclip")
                        .font(.system(size: 17, weight: .semibold))
                        .frame(width: 42, height: 42)
                }
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Attach")
                }

                if loadPrompts != nil {
                    Button { showPrompts = true } label: {
                        Image(systemName: "text.quote")
                            .font(.system(size: 16, weight: .semibold))
                            .frame(width: 42, height: 42)
                    }
                    .glassEffect(.regular.interactive(), in: .circle)
                    .accessibilityLabel("Saved prompts")
                }

                HStack(alignment: .bottom, spacing: 6) {
                    // Plain (not secure) field so third-party keyboards like Wispr Flow work.
                    TextField("Message \(agent) or type a command", text: $uploads.text, axis: .vertical)
                        .font(Theme.mono(15))
                        .lineLimit(1...6)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focused)
                        .padding(.vertical, 11)
                        .padding(.leading, 16)
                    // On-device dictation into the field. The user still taps send.
                    DictationButton(text: $uploads.text)
                        .padding(.vertical, 4)
                    Button(action: send) {
                        Group {
                            if uploads.sendWhenReady { ProgressView().controlSize(.small).tint(.black) }
                            else { Image(systemName: hasContent ? "arrow.up" : "return") }
                        }
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(hasContent ? .black : Theme.text)
                        .frame(width: 34, height: 34)
                        .background(hasContent ? Theme.moon : Color.white.opacity(0.08), in: .circle)
                        // 44 pt to tap, 34 pt to see.
                        .padding(5)
                        .contentShape(.circle)
                    }
                    .accessibilityLabel(uploads.sendWhenReady ? "Sending when uploads finish, tap to cancel" : hasContent ? "Send" : "Send enter")
                }
                .glassEffect(.regular, in: .rect(cornerRadius: 22))
            }
            .padding(.horizontal, 10)
        }
        .onAppear { uploads.inlinePaths = !agentRunning }
        .onChange(of: agentRunning) { _, v in uploads.inlinePaths = !v }
        .onChange(of: uploads.busy) { _, busy in
            if !busy, uploads.sendWhenReady { uploads.sendWhenReady = false; send() }
        }
        .sheet(isPresented: $showPrompts) {
            if let loadPrompts {
                PromptsSheet(load: loadPrompts) { p in
                    // Into the field, not straight to the agent, so the prompt can be filled in first.
                    uploads.text = uploads.text.isEmpty ? p.text : uploads.text + "\n" + p.text
                    focused = true
                }
                .presentationDetents([.medium, .large])
            }
        }
        // .compatible: the library hands over JPEG, not HEIC.
        .photosPicker(isPresented: $showPhotos, selection: $picked, maxSelectionCount: 10, matching: .any(of: [.images, .videos]), preferredItemEncoding: .compatible)
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { uploads.add([$0]) }
                .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            guard case let .success(urls) = result else { return }
            uploads.add(urls.compactMap(Self.copyIn))
        }
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            attachPicked(items)
        }
    }

    /// A chip per item at once (it counts as busy), so Send can't leave before the photos are loaded.
    private func attachPicked(_ items: [PhotosPickerItem]) {
        let photos = items.filter { !Self.isVideo($0) }.count
        var n = 0
        var files: [PendingFile] = []
        for item in items {
            let video = Self.isVideo(item)
            if !video { n += 1 }
            files.append(PendingFile(url: nil, name: "", isVideo: video, label: video ? "Video" : (photos > 1 ? "Photo \(n)" : "Photo")))
        }
        uploads.add(files)
        for (item, f) in zip(items, files) {
            Task {
                let url = await Self.load(item, video: f.isVideo)
                uploads.loaded(f.id, url: url, name: url?.lastPathComponent)
            }
        }
    }

    private func say(_ s: String) {
        withAnimation(.snappy) { notice = s }
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
        Task {
            try? await Task.sleep(for: .seconds(3))
            if notice == s { withAnimation(.smooth) { notice = nil } }
        }
    }

    private func send() {
        if uploads.sendWhenReady { uploads.sendWhenReady = false; return }
        if !online { say("Not connected. Your message stays here."); return }
        let content = !uploads.text.isEmpty || uploads.hasReady || uploads.busy
        // Enter answers an open dialog (usually "Yes"): neither a message nor a stray tap may do that.
        // The enter key in the key row still answers it on purpose.
        if dialogOpen { say(content ? "Answer Claude's question first (the buttons above)" : "Use the buttons above to answer Claude"); return }
        // Files still on their way: send once they are all there, so text and pictures leave together.
        if uploads.busy { withAnimation(.snappy) { uploads.sendWhenReady = true }; return }
        let t = UploadQueue.message(paths: uploads.take(), text: uploads.text)
        uploads.text = ""
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        onSend(t)
    }

    private func pasteImages() {
        guard UIPasteboard.general.hasImages else { say("No image on the clipboard"); return }
        let images = UIPasteboard.general.images ?? []
        let files = images.enumerated().map { i, _ in
            PendingFile(url: nil, name: "", isVideo: false, label: images.count > 1 ? "Pasted \(i + 1)" : "Pasted image")
        }
        uploads.add(files)
        for (img, f) in zip(images, files) {
            Task.detached(priority: .userInitiated) {
                let data = img.jpegData(compressionQuality: 0.9)
                let name = TempFiles.stamp("paste", ext: "jpg")
                let dest = TempFiles.unique(name: name)
                let ok = (try? data?.write(to: dest)) != nil
                await MainActor.run { uploads.loaded(f.id, url: ok ? dest : nil, name: ok ? name : nil) }
            }
        }
    }

    private func uploadChip(_ f: PendingFile) -> some View {
        let state = uploads.states[f.id] ?? .queued
        var detail: String? = nil
        var a11y = ""
        switch state {
        case .preparing: a11y = "loading"
        case .queued: a11y = "waiting to upload"
        case .uploading: a11y = "uploading"
        case let .ready(_, note): detail = note; a11y = "ready" + (note.map { ", \($0)" } ?? "")
        case let .failed(msg): detail = msg; a11y = "failed, \(msg), tap to retry"
        }
        return HStack(spacing: 6) {
            switch state {
            case .failed: Image(systemName: "arrow.clockwise.circle.fill").foregroundStyle(.orange)
            case .ready: Image(systemName: "checkmark.circle.fill").foregroundStyle(.green)
            default: ProgressView().controlSize(.mini)
            }
            Image(systemName: Self.icon(f))
            VStack(alignment: .leading, spacing: 1) {
                Text(f.label).font(Theme.mono(11)).lineLimit(1)
                if let detail { Text(detail).font(.system(size: 10)).foregroundStyle(Theme.dim).lineLimit(1) }
            }
            .frame(maxWidth: 200, alignment: .leading)
            Button { uploads.dismiss(f.id) } label: {
                Image(systemName: "xmark").font(.caption.weight(.bold)).frame(width: 36, height: 36).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(f.label)")
        }
        .padding(.leading, 10).padding(.trailing, 4).padding(.vertical, 4)
        .glassEffect(.regular, in: .capsule)
        .contentShape(.capsule)
        .onTapGesture { if case .failed = state { uploads.retry(f.id) } }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(f.label), \(a11y)")
        .accessibilityAction(named: "Remove") { uploads.dismiss(f.id) }
    }

    private static func icon(_ f: PendingFile) -> String {
        if f.isVideo { return "film" }
        if f.url == nil { return "photo" }
        let t = UTType(filenameExtension: (f.name as NSString).pathExtension)
        if t?.conforms(to: .image) ?? false { return "photo" }
        if t?.conforms(to: .pdf) ?? false { return "doc.richtext" }
        return "doc"
    }

    // MARK: Loading picked media into temp files

    private static func isVideo(_ item: PhotosPickerItem) -> Bool {
        item.supportedContentTypes.contains { $0.conforms(to: .movie) }
    }

    private static func load(_ item: PhotosPickerItem, video: Bool) async -> URL? {
        do {
            if video, let m = try await item.loadTransferable(type: PickedMovie.self) { return m.url }
            if !video, let i = try await item.loadTransferable(type: PickedImage.self) { return i.url }
        } catch {}
        return nil
    }

    private static func copyIn(_ url: URL) -> PendingFile? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let dest = TempFiles.unique(name: url.lastPathComponent)
        do { try FileManager.default.copyItem(at: url, to: dest) } catch { return nil }
        let isVideo = UTType(filenameExtension: url.pathExtension)?.conforms(to: .movie) ?? false
        return PendingFile(url: dest, name: url.lastPathComponent, isVideo: isVideo, label: url.lastPathComponent)
    }
}

nonisolated enum TempFiles {
    static func unique(name: String) -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("uploads", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent(UUID().uuidString.prefix(8) + "-" + name)
    }

    static func stamp(_ prefix: String, ext: String) -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd-HHmmss"
        return "\(prefix)-\(f.string(from: Date())).\(ext.isEmpty ? "bin" : ext.lowercased())"
    }
}

nonisolated struct PickedMovie: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .movie) { SentTransferredFile($0.url) } importing: { received in
            let dest = TempFiles.unique(name: TempFiles.stamp("video", ext: received.file.pathExtension))
            try FileManager.default.copyItem(at: received.file, to: dest)
            return PickedMovie(url: dest)
        }
    }
}

nonisolated struct PickedImage: Transferable {
    let url: URL
    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(contentType: .image) { SentTransferredFile($0.url) } importing: { received in
            let dest = TempFiles.unique(name: TempFiles.stamp("photo", ext: received.file.pathExtension))
            try FileManager.default.copyItem(at: received.file, to: dest)
            return PickedImage(url: dest)
        }
    }
}
