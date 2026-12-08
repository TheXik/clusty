import SwiftUI

extension View {
    /// A sheet's own alert for a request that failed while it stayed open.
    func failureAlert(_ failure: Binding<AppAlert?>) -> some View {
        alert(failure.wrappedValue?.title ?? AppAlert.defaultTitle,
              isPresented: Binding(get: { failure.wrappedValue != nil }, set: { if !$0 { failure.wrappedValue = nil } }),
              presenting: failure.wrappedValue) { _ in
            Button("OK", role: .cancel) {}
        } message: { f in
            Text(f.message)
        }
    }
}

// MARK: - Move to group

struct MoveToGroupSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var tab: TermTab
    @State private var newGroup = false
    @State private var busy = false
    @State private var failure: AppAlert?

    /// Only groups in the tab's own terminal: a tab never moves from iTerm2 to Ghostty or back.
    private var targets: [TabGroup] { GroupRules.moveTargets(for: tab, in: model.tree.groups) }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(targets) { g in
                        choice(name: g.name, color: Color(hex: g.color), selected: tab.groupId == g.id, id: g.id) { move(to: g.id) }
                    }
                    choice(name: "No group", color: Theme.dim, selected: tab.groupId == nil, id: "none") { move(to: nil) }
                } footer: {
                    if targets.count < model.tree.groups.count {
                        Text("Groups in other terminals are not listed. A tab stays in the terminal it runs in.")
                    }
                }
                Section {
                    Button { newGroup = true } label: {
                        Label("New group with this tab", systemImage: "folder.badge.plus").foregroundStyle(Theme.moon)
                    }
                    .listRowBackground(Theme.surface)
                }
            }
            .disabled(busy)
            .failureAlert($failure)
            .sheet(isPresented: $newGroup, onDismiss: { dismiss() }) { GroupEditorSheet(mode: .create, tabIds: [tab.id]) }
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle("Move “\(tab.title)”")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }

    private func choice(name: String, color: Color, selected: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Circle().fill(color).frame(width: 12, height: 12)
                Text(name).font(Theme.mono(15, weight: .semibold)).foregroundStyle(Theme.text)
                Spacer()
                if selected { Image(systemName: "checkmark").foregroundStyle(Theme.moon) }
            }
        }
        .listRowBackground(Theme.surface)
        .accessibilityIdentifier("move-target-\(id)")
    }

    /// Closes once the bridge moved it. A refusal stays here as an alert, so it is never lost behind the sheet.
    private func move(to groupId: String?) {
        busy = true
        Task {
            failure = await model.attempt(.tabMove(tabId: tab.id, groupId: groupId, index: nil))
            busy = false
            if failure == nil { dismiss() }
        }
    }
}

// MARK: - Group create / edit

struct ColorPalette: View {
    @Binding var selection: String

    var body: some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: 6), spacing: 12) {
            ForEach(Theme.groupPalette, id: \.hex) { c in
                Button {
                    selection = c.hex
                    UISelectionFeedbackGenerator().selectionChanged()
                } label: {
                    Circle()
                        .fill(Color(hex: c.hex))
                        .frame(width: 34, height: 34)
                        .overlay(Circle().stroke(.white, lineWidth: selection.lowercased() == c.hex.lowercased() ? 3 : 0).padding(-4))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(c.name)
                .accessibilityAddTraits(selection.lowercased() == c.hex.lowercased() ? .isSelected : [])
            }
        }
        .padding(.vertical, 8)
    }
}

struct GroupEditorSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var mode: GroupSheet
    /// Tabs to put in a new group. A terminal that can't hold an empty group (iTerm2) gets a fresh tab without these.
    var tabIds: [String]? = nil
    @State private var name = ""
    @State private var color = Theme.groupPalette[6].hex
    @FocusState private var focused: Bool
    @State private var busy = false
    @State private var failure: AppAlert?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 12) {
                        Circle().fill(Color(hex: color)).frame(width: 14, height: 14)
                        TextField("GROUP NAME", text: $name)
                            .font(Theme.mono(17, weight: .bold))
                            .textInputAutocapitalization(.characters)
                            .autocorrectionDisabled()
                            .focused($focused)
                    }
                }
                .listRowBackground(Theme.surface)
                Section("Color") {
                    ColorPalette(selection: $color)
                }
                .listRowBackground(Theme.surface)
                Section {
                    preview
                } header: {
                    Text("Preview")
                } footer: {
                    if isCreate && tabIds == nil {
                        Text("Some terminals can't keep an empty group. Then \(model.machineName) opens a fresh tab in it.")
                    }
                }
                .listRowBackground(Color.clear)
            }
            .disabled(busy)
            .failureAlert($failure)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle(isCreate ? "New group" : "Edit group")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isCreate ? "Create" : "Save", action: save)
                        .disabled(busy || name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
            .onAppear {
                if case let .edit(g) = mode { name = g.name; color = g.color }
                focused = isCreate
            }
        }
        .presentationDetents([.medium, .large])
    }

    private var preview: some View {
        HStack(spacing: 8) {
            Circle().fill(Color(hex: color)).frame(width: 9, height: 9)
            Text(name.isEmpty ? "GROUP" : name.uppercased())
                .font(Theme.mono(13, weight: .bold)).tracking(1.2)
                .foregroundStyle(Color(hex: color))
            Spacer()
        }
        .padding(10)
        .background(Color(hex: color).opacity(0.12), in: .rect(cornerRadius: 12))
    }

    private var isCreate: Bool { if case .create = mode { true } else { false } }

    /// Closes once the bridge did it. A refusal stays in this sheet as an alert, never lost behind it.
    private func save() {
        let n = name.trimmingCharacters(in: .whitespaces)
        var requests: [ClientRequest] = []
        switch mode {
        case .create:
            requests = [.groupCreate(name: n, color: color, tabIds: tabIds)]
        case let .edit(g):
            if n != g.name { requests.append(.groupRename(groupId: g.id, name: n)) }
            if color != g.color { requests.append(.groupColor(groupId: g.id, color: color)) }
        }
        busy = true
        Task {
            for r in requests {
                if let f = await model.attempt(r) { failure = f; busy = false; return }
            }
            busy = false
            dismiss()
        }
    }
}

// MARK: - New tab

struct NewTabSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    var initialGroup: String?
    @State private var groupId: String?
    @State private var cwd = ""
    /// The agent CLI the new tab starts (ROUND8 B), nil for a plain shell. Preselected with the one used last.
    @State private var agent: String? = AgentProvider.claude
    @State private var command = ""
    @State private var creating = false
    @State private var failure: AppAlert?
    /// The account for the new tab's agent (ROUND3, ROUND8 B). Preselected with the last one used on this machine.
    @State private var account: String?

    private let presets = ["", "claude --continue", "claude --resume"]
    private var withAgent: Bool { agent != nil }
    private var isClaude: Bool { agent == AgentProvider.claude }
    private var agentName: String { AgentProvider.label(agent ?? AgentProvider.claude) }
    private var accounts: [AccountUsage] { model.claudeAccounts(on: nil) }
    /// The accounts the picked agent can start on. Fewer than two: no picker, the bridge's main account.
    private var agentAccounts: [AgentAccountChoice] { agent.map { model.agentAccounts($0, on: nil) } ?? [] }

    var body: some View {
        NavigationStack {
            Form {
                Section("Group") {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            groupChip(id: nil, name: "None", color: Theme.dim)
                            ForEach(model.tree.groups) { g in groupChip(id: g.id, name: g.name, color: Color(hex: g.color)) }
                        }
                        .padding(.vertical, 4)
                    }
                }
                .listRowBackground(Theme.surface)

                Section {
                    TextField("~/code/project", text: $cwd)
                        .font(Theme.mono(15))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if !suggestions.isEmpty {
                        ForEach(suggestions, id: \.self) { dir in
                            Button { cwd = dir } label: {
                                Label(dir.abbreviatedPath, systemImage: "folder")
                                    .font(Theme.mono(13))
                                    .foregroundStyle(Theme.dim)
                            }
                        }
                    }
                } header: {
                    Text("Working directory")
                } footer: {
                    Text(isClaude
                         ? "Leave empty for your home folder. Claude skips its trust prompt only in a folder inside ~/code. Anywhere else you answer the prompt in the terminal."
                         : "Leave empty for your home folder.")
                }
                .listRowBackground(Theme.surface)

                Section {
                    Picker(selection: $agent) {
                        ForEach(model.providers(on: nil)) { p in Text(p.label).tag(Optional(p.id)) }
                        Text("None, plain shell").tag(String?.none)
                    } label: {
                        Label("Agent", systemImage: "sparkle")
                    }
                    .pickerStyle(.menu)
                    .tint(Theme.moon)
                    .accessibilityIdentifier("newtab-agent")
                } footer: {
                    if withAgent { Text("\(model.machineName) starts \(agentName) in the new tab.") }
                }
                .listRowBackground(Theme.surface)

                if isClaude && accounts.count > 1 {
                    Section {
                        AccountChips(accounts: accounts, selection: $account)
                    } header: {
                        Text("Claude account")
                    } footer: {
                        Text("Each account has its own login and limits. Tabs on different accounts run side by side.")
                    }
                    .listRowBackground(Theme.surface)
                } else if withAgent && !isClaude && agentAccounts.count > 1 {
                    Section {
                        Picker(selection: $account) {
                            ForEach(agentAccounts) { a in Text(a.label).tag(Optional(a.id)) }
                        } label: {
                            Label("Account", systemImage: "person.crop.circle")
                        }
                        .pickerStyle(.menu)
                        .tint(Theme.moon)
                        .accessibilityIdentifier("newtab-account")
                    } header: {
                        Text("\(agentName) account")
                    }
                    .listRowBackground(Theme.surface)
                }

                if !withAgent { commandSection }
            }
            .disabled(creating)
            .failureAlert($failure)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle("New tab")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if creating { ProgressView() } else { Button("Create", action: create) }
                }
            }
            .onAppear {
                groupId = initialGroup
                agent = model.lastProvider(on: nil)
                account = startAccount(for: agent)
            }
            .onChange(of: agent) { _, a in account = startAccount(for: a) }
        }
        .presentationDetents([.large])
    }

    private var commandSection: some View {
        Section {
            TextField("Command (optional)", text: $command)
                .font(Theme.mono(15))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(presets, id: \.self) { p in
                        Button(p.isEmpty ? "shell only" : p) { command = p }
                            .font(Theme.mono(12, weight: .medium))
                            .buttonStyle(.glass)
                            .tint(command == p ? Theme.moon : nil)
                    }
                }
            }
        } header: {
            Text("Run")
        }
        .listRowBackground(Theme.surface)
    }

    private var suggestions: [String] {
        // Recent Claude folders first (ROUND4), then every folder open in the tree.
        var seen = Set<String>()
        let all = (model.claudeRecents(on: nil).map(\.cwd) + model.knownDirectories).filter { seen.insert($0).inserted }
        let q = cwd.lowercased()
        return Array((q.isEmpty ? all : all.filter { $0.lowercased().contains(q) && $0 != cwd }).prefix(4))
    }

    private func groupChip(id: String?, name: String, color: Color) -> some View {
        let selected = groupId == id
        return Button {
            groupId = id
        } label: {
            HStack(spacing: 6) {
                Circle().fill(color).frame(width: 8, height: 8)
                Text(name.uppercased()).font(Theme.mono(12, weight: .bold))
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .foregroundStyle(selected ? .black : color)
            .background(selected ? color : color.opacity(0.14), in: .capsule)
        }
        .buttonStyle(.plain)
    }

    private func create() {
        creating = true
        let dir = cwd.trimmingCharacters(in: .whitespaces)
        let cmd = command.trimmingCharacters(in: .whitespaces)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        // Closes once the bridge answered, like Move and the group editor. A refusal stays in this sheet
        // as an alert, never lost behind it. The tab opens as soon as the tree shows it.
        Task {
            var failed: AppAlert?
            await model.createTab(groupId: groupId, cwd: dir.isEmpty ? nil : dir,
                                  command: withAgent || cmd.isEmpty ? nil : cmd, claude: isClaude,
                                  account: pickedAccount, provider: agent, failed: { failed = $0 })
            creating = false
            if let failed { failure = failed } else { dismiss() }
        }
    }

    /// The account the sheet preselects for `agent`: Claude's last one, else the provider's last one.
    private func startAccount(for agent: String?) -> String? {
        guard let agent else { return nil }
        return agent == AgentProvider.claude ? model.lastAccount(on: nil) : model.startAccount(for: agent, on: nil)
    }

    /// Sent only when the picked agent really has a choice of accounts.
    private var pickedAccount: String? {
        if isClaude { return accounts.count > 1 ? account : nil }
        return withAgent && agentAccounts.count > 1 && agentAccounts.contains(where: { $0.id == account }) ? account : nil
    }
}

// MARK: - Settings

struct SettingsSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var confirmUnpair = false
    @State private var addingMachine = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(model.links) { l in
                        Button { model.select(l) } label: {
                            HStack {
                                ConnectionPill(name: model.label(for: l), state: l.connection)
                                Spacer()
                                if l === model.current { Image(systemName: "checkmark").foregroundStyle(Theme.moon) }
                            }
                        }
                    }
                    if !model.isDemo {
                        Button { addingMachine = true } label: { Label("Pair another computer", systemImage: "plus.circle") }
                    }
                } header: {
                    Text("Machines")
                } footer: {
                    Text(model.isDemo ? "This is the demo with sample data. Leave it to pair your own computer."
                         : "Every machine has its own keys on this iPhone and stays connected. The one with the checkmark is on screen.")
                }
                .listRowBackground(Theme.surface)
                Section {
                    HStack(spacing: 14) {
                        Image(systemName: "desktopcomputer").font(.title2).foregroundStyle(Theme.moon)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(model.paired?.host ?? "Not paired").font(Theme.mono(14, weight: .semibold))
                            Text(model.connection.label).font(.caption).foregroundStyle(Theme.dim)
                        }
                    }
                    if let p = model.paired {
                        LabeledContent("Tailnet IP", value: p.ip ?? "none").font(Theme.mono(13))
                        LabeledContent("Port", value: "\(p.port)").font(Theme.mono(13))
                        LabeledContent("Device", value: String(p.deviceId.prefix(12))).font(Theme.mono(13))
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Certificate SHA-256").font(.caption).foregroundStyle(Theme.dim)
                            Text(p.fingerprint.chunked(4).joined(separator: " "))
                                .font(Theme.mono(11)).foregroundStyle(Theme.text).textSelection(.enabled)
                        }
                    }
                }
                .listRowBackground(Theme.surface)
                if !model.isDemo {
                Section {
                    Toggle("Answer Claude prompts from watch", isOn: Binding(
                        get: { model.watchPromptAnswers },
                        set: { on in Task { await model.setWatchPromptAnswers(on) } }
                    ))
                    .tint(ClaudeStatus.waiting.color)
                } header: {
                    Text("Apple Watch")
                } footer: {
                    Text("Off by default. When on, a tap on your watch, or Yes and No on a \"A terminal needs you\" notification, can answer Claude Code's own permission prompt, like letting it run a command or edit a file. No Face ID on the wrist: anyone wearing your unlocked watch could do it. The watch never offers \"don't ask again\", and your computer re-checks the prompt is the one you saw before typing. Turning it on needs Face ID.")
                }
                .listRowBackground(Theme.surface)
                }
                QuickRepliesSection()
                VoiceModelSection()
                #if DEBUG
                Section("Debug") {
                    NavigationLink("STT bench") { SttBenchView() }
                }
                .listRowBackground(Theme.surface)
                #endif
                if model.isDemo {
                    Section {
                        Button("Leave the demo") { model.leaveDemo(); dismiss() }
                    } footer: {
                        Text("Back to the pairing screen. The demo kept nothing on this iPhone.")
                    }
                    .listRowBackground(Theme.surface)
                } else {
                    Section {
                        Button("Lock now") { model.gate.lock(); dismiss() }
                        Button("Unpair from \(model.machineName)", role: .destructive) { confirmUnpair = true }
                    } footer: {
                        Text("Unpairing deletes this iPhone's keys for \(model.machineName) only. Other machines stay paired. Also remove this iPhone from the bridge's device list on \(model.machineName).")
                    }
                    .listRowBackground(Theme.surface)
                }
                AboutSection()
            }
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle(model.machineName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .confirmationDialog("Unpair from \(model.machineName)?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Unpair", role: .destructive) { model.unpair(); dismiss() }
            }
            .sheet(isPresented: $addingMachine) {
                PairingView(adding: true) { addingMachine = false; dismiss() }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// Settings, About: privacy, help, support and the version.
struct AboutSection: View {
    private var version: String {
        let info = Bundle.main.infoDictionary
        let v = info?["CFBundleShortVersionString"] as? String ?? "?"
        let b = info?["CFBundleVersion"] as? String ?? "?"
        return "\(v) (\(b))"
    }

    var body: some View {
        Section {
            Link(destination: ClustyLinks.privacy) { Label("Privacy policy", systemImage: "hand.raised") }
            Link(destination: ClustyLinks.docs) { Label("Help", systemImage: "questionmark.circle") }
            Link(destination: ClustyLinks.supportMail) {
                LabeledContent {
                    Text(ClustyLinks.supportEmail).textSelection(.enabled)
                } label: {
                    Label("Support", systemImage: "envelope")
                }
            }
            LabeledContent("Version", value: version)
        } header: {
            Text("About")
        }
        .listRowBackground(Theme.surface)
    }
}

/// Settings → Quick replies: the user's own one-line replies for a Claude tab, on the phone and the watch.
struct QuickRepliesSection: View {
    @Environment(AppModel.self) private var model
    @State private var draft = ""

    var body: some View {
        Section {
            ForEach(model.customReplies, id: \.self) { r in
                Text(r).font(Theme.mono(14))
            }
            .onDelete { idx in
                var list = model.customReplies
                list.remove(atOffsets: idx)
                model.setCustomReplies(list)
            }
            .onMove { from, to in
                var list = model.customReplies
                list.move(fromOffsets: from, toOffset: to)
                model.setCustomReplies(list)
            }
            if model.customReplies.count < CustomReplies.max {
                HStack {
                    TextField("Add a reply, e.g. run the tests", text: $draft)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit(add)
                    Button("Add", action: add)
                        .disabled(CustomReplies.clean(draft) == nil)
                }
            }
        } header: {
            Text("Quick replies")
        } footer: {
            Text("Up to \(CustomReplies.max), one line each. A tap types it into Claude and presses Enter, from the chip row here and from your watch. Swipe to delete.")
        }
        .listRowBackground(Theme.surface)
    }

    private func add() {
        guard let r = CustomReplies.clean(draft) else { return }
        model.setCustomReplies(model.customReplies + [r])
        draft = ""
    }
}
