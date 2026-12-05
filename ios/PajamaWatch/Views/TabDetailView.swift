import SwiftUI
import WatchKit

/// One tab: status, the last few lines of output (plain text relayed by the phone) and quick replies.
/// A waiting pane shows Claude Code's permission prompt with its numbered options. Every button
/// carries the state shown here (`expect`), and the bridge refuses it if the pane changed meanwhile.
struct TabDetailView: View {
    @Environment(WatchStore.self) private var store
    let tabId: String
    /// The machine the tab was opened on. Everything sent from here names it.
    let machineId: String

    @State private var lines: [String]?
    @State private var loading = false
    /// Buttons go live 1 s after what they act on (status, detail, lines) last changed.
    @State private var armed = false
    /// Exit Claude asked while Claude works or waits: the status and dialog it was asked for. Confirming
    /// sends exactly these, so the iPhone refuses if the pane changed while the sheet was up.
    @State private var exitAsk: ExitAsk?

    private struct ExitAsk: Identifiable, Equatable {
        let status: String
        let dialogHash: String?
        var id: String { status + (dialogHash ?? "") }
    }

    /// nil once the iPhone switched the watch to another machine (tab ids repeat across machines).
    private var tab: WatchTab? {
        guard store.snapshot.machine?.id == machineId else { return nil }
        return store.snapshot.tabs.first { $0.id == tabId }
    }

    var body: some View {
        ScrollView {
            if let tab {
                VStack(alignment: .leading, spacing: 10) {
                    header(tab)
                    // The one thing to do now goes on top, full width, thumb-sized.
                    if tab.status == "working" {
                        stopButton(tab)
                    } else if tab.status == nil {
                        startButton(tab)
                    }
                    opStatus(tab)
                    if let n = store.notice, n.sessionId == nil || n.sessionId == tab.sessionId {
                        Label(n.text, systemImage: "exclamationmark.triangle.fill")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(WatchTheme.deny)
                    }
                    // The thing to tap comes right under the header, what Claude printed comes after.
                    if tab.status == "waiting" {
                        if store.snapshot.allowPromptAnswers == true {
                            prompt(tab)
                        } else {
                            // The iPhone setting that lets the watch answer prompts is off (default).
                            Label("Answering from the watch is off. Turn on in Clusty on iPhone: Settings, Apple Watch.", systemImage: "iphone")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(WatchStatus.color("waiting"))
                            output
                        }
                    } else {
                        if tab.status != nil { replies(tab) }
                        output
                    }
                    // No free-text reply on purpose: the phone forwards only these quick replies.
                    // Anything else goes through Yap Lord and signed approvals.
                    if tab.status != nil {
                        exitButton(tab)
                    }
                }
            } else if store.isOpening(tabId), store.snapshot.machine?.id == machineId {
                // New Claude just made it, the iPhone's tree has not shown it yet.
                VStack(spacing: 8) {
                    ProgressView()
                    Text("Opening the new tab…").font(.footnote).foregroundStyle(WatchTheme.dim)
                }
                .frame(maxWidth: .infinity)
            } else {
                Text(store.snapshot.machine?.id == machineId ? "This tab is gone" : "The iPhone switched the watch to another machine")
                    .foregroundStyle(WatchTheme.dim)
            }
        }
        .confirmationDialog("Exit \(agentName)?", isPresented: Binding(get: { exitAsk != nil }, set: { if !$0 { exitAsk = nil } }),
                            titleVisibility: .visible, presenting: exitAsk) { ask in
            Button("Exit \(agentName)", role: .destructive) {
                if let tab { store.exitClaude(tab, shown: ask.status, dialogHash: ask.dialogHash, machineId: machineId) }
                exitAsk = nil
            }
            Button("Keep it", role: .cancel) { exitAsk = nil }
        } message: { ask in
            Text(ask.status == "working" ? "\(agentName) is working. Esc stops it, then /exit."
                                         : "\(agentName) is asking for permission. Esc declines it, then /exit.")
        }
        // A changed pane cancels the question: what it described is no longer true.
        .onChange(of: tab?.status) { _, now in
            if let ask = exitAsk, ask.status != now { exitAsk = nil }
        }
        .navigationTitle(tab?.title ?? "Tab")
        // Load on open and on every status change. While waiting, poll so the menu shown is current.
        .task(id: tab?.status) {
            await reload()
            while !Task.isCancelled, tab?.status == "waiting" {
                try? await Task.sleep(for: .seconds(3))
                await reload()
            }
        }
        .task(id: armKey) {
            armed = false
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { armed = true }
        }
        .task {
            // Simulator screenshot of the Exit question (`-mock -screen confirm`).
            guard MockData.enabled, MockData.screen == "confirm", let status = tab?.status else { return }
            try? await Task.sleep(for: .seconds(1.5))
            exitAsk = ExitAsk(status: status, dialogHash: nil)
        }
    }

    /// Everything a tap acts on. Any change re-arms the buttons.
    private var armKey: String {
        [tab?.status ?? "", tab?.detail ?? "", (lines ?? []).joined(separator: "\n")].joined(separator: "|")
    }

    /// The agent in this tab ("Codex"), from its badge. "Claude" when the tab has no badge.
    private var agentName: String { WatchCopy.agentName(tab?.agent) }

    private func header(_ tab: WatchTab) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: WatchStatus.symbol(tab.status))
                .foregroundStyle(WatchStatus.color(tab.status))
            VStack(alignment: .leading, spacing: 2) {
                Text(WatchStatus.label(tab.status) ?? "No \(agentName) here")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(WatchStatus.color(tab.status))
                if let detail = tab.detail {
                    Text(detail).font(.system(size: 12)).foregroundStyle(WatchTheme.text)
                }
            }
        }
    }

    @ViewBuilder private var output: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let shown = lastLines, !shown.isEmpty {
                ForEach(Array(shown.enumerated()), id: \.offset) { _, line in
                    Text(line.isEmpty ? " " : line)
                        .font(WatchTheme.mono(11))
                        .foregroundStyle(WatchTheme.text.opacity(0.85))
                        .lineLimit(1)
                }
            } else if loading {
                ProgressView().frame(maxWidth: .infinity)
            } else {
                Text(store.phoneReachable ? "No output yet" : "iPhone not reachable")
                    .font(.system(size: 11))
                    .foregroundStyle(WatchTheme.dim)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(8)
        .background(WatchTheme.surface, in: .rect(cornerRadius: 10))
        .onTapGesture { Task { await reload() } }
    }

    /// The last non-blank lines, trailing blank rows dropped. A watch shows a glance, not a terminal.
    private var lastLines: [String]? {
        guard var l = lines else { return nil }
        while let last = l.last, last.trimmingCharacters(in: .whitespaces).isEmpty { l.removeLast() }
        return Array(l.suffix(8))
    }

    /// Rows asked for on a waiting pane: at least the screen height (the provider caps at the real
    /// rows and returns the bottom ones), so the dialog's header border is included.
    private static let waitingRows = WatchWire.Limits.maxRows

    /// Claude Code's permission prompt, parsed exactly like the bridge does (`PromptMenu`): the
    /// hashed rows in full, the answerable options ("Yes", "No", "No, and tell Claude...") and Esc.
    /// No dialog parsed = nothing to answer here.
    @ViewBuilder private func prompt(_ tab: WatchTab) -> some View {
        let dialog = lines.flatMap(PromptMenu.parseDialog)
        VStack(alignment: .leading, spacing: 6) {
            if let dialog {
                ForEach(dialog.answerable) { opt in
                    Button {
                        store.menuChoice(opt.number, dialogHash: dialog.hash, on: tab, machineId: machineId)
                        Task { await reload(after: .milliseconds(700)) }
                    } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text("\(opt.number)").font(WatchTheme.mono(14, weight: .bold))
                            Text(opt.text).font(.system(size: 13, weight: .semibold)).lineLimit(3)
                            Spacer(minLength: 0)
                        }
                    }
                    .tint(choiceTint(opt.text))
                }
                if dialog.answerable.isEmpty {
                    Text("Only Esc from the watch. Answer the rest on your iPhone.")
                        .font(.system(size: 11))
                        .foregroundStyle(WatchTheme.dim)
                }
                // The bridge needs the hash on Esc too, so Esc exists only with a parsed dialog.
                Button {
                    store.escapePrompt(on: tab, dialogHash: dialog.hash, machineId: machineId)
                    Task { await reload(after: .milliseconds(700)) }
                } label: {
                    Text("esc").font(.system(size: 14, weight: .semibold, design: .monospaced)).frame(maxWidth: .infinity)
                }
                .tint(WatchTheme.dim)
                // The whole dialog under the buttons, for when the header line is not enough.
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(dialog.rows.enumerated()), id: \.offset) { _, row in
                        Text(row.isEmpty ? " " : row)
                            .font(WatchTheme.mono(10.5))
                            .foregroundStyle(WatchTheme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(6)
                .background(WatchTheme.surfaceHi, in: .rect(cornerRadius: 8))
            } else {
                Text(lines == nil ? "Loading the prompt…" : "Can't show this whole prompt on the watch. Answer on your iPhone.")
                    .font(.system(size: 11))
                    .foregroundStyle(WatchTheme.dim)
                // What the pane shows, so the screen is never empty.
                if lines != nil { output }
            }
        }
        .disabled(!armed || tab.sessionId == nil)
        .opacity(armed ? 1 : 0.5)
    }

    /// The fixed replies in a 2-column grid, his own replies under it, one per row in full.
    private func replies(_ tab: WatchTab) -> some View {
        let cols = [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)]
        return VStack(spacing: 6) {
            LazyVGrid(columns: cols, spacing: 6) {
                ForEach(WatchWire.quickReplies) { r in
                    Button {
                        store.quickReply(r, to: tab, machineId: machineId)
                        Task { await reload(after: .milliseconds(700)) }
                    } label: {
                        Text(r.label)
                            .font(.system(size: 14, weight: .semibold, design: r.key == nil ? .default : .monospaced))
                            .frame(maxWidth: .infinity)
                    }
                    .tint(tint(r))
                }
            }
            // His own replies from the iPhone settings.
            ForEach(store.snapshot.replies ?? [], id: \.self) { text in
                Button {
                    store.customReply(text, to: tab, machineId: machineId)
                    Task { await reload(after: .milliseconds(700)) }
                } label: {
                    Text(text)
                        .font(.footnote.weight(.semibold))
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .tint(WatchTheme.moon)
            }
        }
        .disabled(!armed || tab.sessionId == nil)
        .opacity(armed ? 1 : 0.5)
    }

    // MARK: Claude shortcuts (ROUND4)

    /// Esc while Claude works. One tap, the iPhone sends it only while the pane is still working.
    private func stopButton(_ tab: WatchTab) -> some View {
        Button {
            store.stop(tab, machineId: machineId)
            Task { await reload(after: .milliseconds(700)) }
        } label: {
            Label("Stop", systemImage: "stop.fill")
                .font(.system(size: 17, weight: .bold))
                .frame(maxWidth: .infinity, minHeight: 34)
        }
        .tint(WatchTheme.deny)
        .disabled(!armed || tab.sessionId == nil || busy(tab))
        .opacity(armed ? 1 : 0.5)
    }

    /// No Claude in this pane: start it with the iPhone's last used account on this machine.
    @ViewBuilder private func startButton(_ tab: WatchTab) -> some View {
        if let remote = tab.remoteMachine {
            Label("On \(remote). Start Claude there from your iPhone.", systemImage: "arrow.right.circle")
                .font(.system(size: 11)).foregroundStyle(WatchTheme.dim)
        } else {
            Button {
                store.startClaude(tab, machineId: machineId)
            } label: {
                VStack(spacing: 1) {
                    Label("Start Claude", systemImage: "sparkle")
                        .font(.system(size: 17, weight: .bold))
                    if let account = store.snapshot.usage?.accountLabel {
                        Text(account).font(.system(size: 11, weight: .medium)).opacity(0.8)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 34)
            }
            .tint(WatchTheme.claude)
            .disabled(!armed || tab.sessionId == nil || busy(tab))
            .opacity(armed ? 1 : 0.5)
        }
    }

    /// Exit Claude. Asks first only while Claude works or waits. On a waiting pane it needs the
    /// dialog on screen (Esc declines it first, the same rule as answering it).
    @ViewBuilder private func exitButton(_ tab: WatchTab) -> some View {
        let status = tab.status ?? ""
        let dialog = status == "waiting" ? lines.flatMap(PromptMenu.parseDialog) : nil
        let blocked = status == "waiting" && (store.snapshot.allowPromptAnswers != true || dialog == nil)
        VStack(spacing: 4) {
            Button {
                if status == "working" || status == "waiting" {
                    WKInterfaceDevice.current().play(.click)
                    exitAsk = ExitAsk(status: status, dialogHash: dialog?.hash)
                } else {
                    store.exitClaude(tab, shown: status, dialogHash: nil, machineId: machineId)
                }
            } label: {
                Label("Exit \(agentName)", systemImage: "rectangle.portrait.and.arrow.right")
                    .font(.system(size: 15, weight: .semibold))
                    .frame(maxWidth: .infinity, minHeight: 30)
            }
            .tint(WatchTheme.dim)
            .disabled(!armed || tab.sessionId == nil || blocked || busy(tab))
            .opacity(armed && !blocked ? 1 : 0.5)
            if blocked {
                Text("Answer the prompt on your iPhone first.")
                    .font(.system(size: 10)).foregroundStyle(WatchTheme.dim)
            }
        }
        .padding(.top, 4)
    }

    /// A shortcut for this tab is still on its way.
    private func busy(_ tab: WatchTab) -> Bool {
        store.claudeOp(forTab: tab.id)?.phase == .sending
    }

    /// The last Exit or Start for this tab: on its way, failed, or done (a few seconds).
    @ViewBuilder private func opStatus(_ tab: WatchTab) -> some View {
        if let op = store.claudeOp(forTab: tab.id) {
            let verb = op.op == .start ? "Starting Claude" : "Exiting \(agentName)"
            switch op.phase {
            case .sending:
                HStack(spacing: 6) {
                    ProgressView().frame(width: 18, height: 18)
                    Text("\(verb)…").font(.system(size: 12, weight: .semibold))
                }
            case .failed(let text) where op.updatedAt > Date().addingTimeInterval(-20):
                Label(text, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(WatchTheme.deny)
            case .done where op.updatedAt > Date().addingTimeInterval(-6):
                Label(op.op == .start ? "Claude is starting" : "\(agentName) exited", systemImage: "checkmark.circle.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(WatchTheme.approve)
            default:
                EmptyView()
            }
        }
    }

    /// "Yes..." approves (green), "No..." denies (red), anything else is neutral.
    private func choiceTint(_ text: String) -> Color {
        switch WatchCopy.choice(text) {
        case .approve: WatchTheme.approve
        case .deny: WatchTheme.deny
        case .other: WatchTheme.dim
        }
    }

    private func tint(_ r: WatchQuickReply) -> Color {
        switch r {
        case .yes, .continue: WatchTheme.approve
        case .no, .ctrlC: WatchTheme.deny
        case .esc: WatchTheme.dim
        }
    }

    private func reload(after delay: Duration = .zero) async {
        guard let tab else { return }
        if delay > .zero { try? await Task.sleep(for: delay) }
        loading = true
        // Waiting panes get the most lines the relay allows, so the whole dialog fits more often.
        let fresh = await store.lines(for: tab, count: tab.status == "waiting" ? Self.waitingRows : 14, machineId: machineId)
        loading = false
        if let fresh, fresh != lines { lines = fresh }
    }
}
