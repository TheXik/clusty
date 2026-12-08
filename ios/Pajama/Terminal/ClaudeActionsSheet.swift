import SwiftUI

/// The `⋯` sheet of the chip row: every Claude and tab action, grouped (ROUND4 decisions 1 and 3).
/// Exit Claude and Close tab ask first only while Claude is working or waiting.
struct ClaudeActionsSheet: View {
    @Environment(\.dismiss) private var dismiss
    var tabTitle: String
    var folder: String?
    var hasClaude: Bool
    /// The bridge advertises "resume" (else Resume last is hidden).
    var canResume = false
    var status: ClaudeStatus?
    var online: Bool
    var onCommand: (String) -> Void
    var onExit: () -> Void
    var onStart: () -> Void
    var onResume: () -> Void
    var onNewHere: () -> Void
    var onClose: () -> Void
    /// Nil when the bridge can't raise this tab on the computer (`canFocus` false): no "Show on" row.
    var onShowOnMac: (() -> Void)?
    var machineName = "Mac"
    var machineSymbol = "macbook"
    /// ROUND8 B: the agent Start and New here use ("Codex"), and the non-Claude agent running here, if any.
    var startName = "Claude"
    var runningAgent: String? = nil

    @State private var confirmExit = false
    @State private var confirmClose = false

    private var busy: Bool { status == .working || status == .waiting }
    private var waiting: Bool { status == .waiting }

    private struct Command: Identifiable {
        var id: String { command }
        let command: String
        let title: String
        let symbol: String
    }

    private let commands = [
        Command(command: "/model", title: "Switch model", symbol: "cpu"),
        Command(command: "/resume", title: "Resume a conversation", symbol: "clock.arrow.circlepath"),
        Command(command: "/cost", title: "Cost of this session", symbol: "dollarsign.circle"),
        Command(command: "/context", title: "Context usage", symbol: "chart.bar.doc.horizontal"),
    ]

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if hasClaude {
                        ForEach(commands) { c in
                            row(c.title, detail: c.command, symbol: c.symbol, disabled: waiting) { run { onCommand(c.command) } }
                        }
                        row("Exit Claude", detail: "/exit", symbol: "rectangle.portrait.and.arrow.right", tint: .orange) {
                            if busy { confirmExit = true } else { run(onExit) }
                        }
                    } else if runningAgent == nil {
                        row("Start \(startName)", symbol: "sparkle", tint: Theme.moon) { run(onStart) }
                        if canResume {
                            row("Resume last", detail: "\(startName), last conversation here", symbol: "arrow.counterclockwise") { run(onResume) }
                        }
                    }
                } header: {
                    Text(hasClaude ? "Claude" : runningAgent ?? "Agent")
                } footer: {
                    if hasClaude && waiting {
                        Text("Claude is asking you something. Answer it in the terminal first, a command now would land in its prompt.")
                    } else if let runningAgent, !hasClaude {
                        Text("\(runningAgent) runs in this tab. Type to it below.")
                    }
                }
                .listRowBackground(Theme.surface)

                Section {
                    row("New \(runningAgent ?? (hasClaude ? "Claude" : startName)) here", detail: folder, symbol: "plus.rectangle.on.rectangle", tint: Theme.moon) { run(onNewHere) }
                    if let onShowOnMac {
                        row("Show on \(machineName)", symbol: machineSymbol) { run(onShowOnMac) }
                    }
                    row("Close tab", symbol: "xmark.rectangle", tint: Color(red: 1, green: 0.42, blue: 0.45)) {
                        if busy { confirmClose = true } else { run(onClose) }
                    }
                } header: {
                    Text("Tab")
                } footer: {
                    Text("Exit Claude leaves the shell open. Close tab ends everything in it.")
                }
                .listRowBackground(Theme.surface)
            }
            .disabled(!online)
            .scrollContentBackground(.hidden)
            .background(Theme.bg)
            .navigationTitle(tabTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .confirmationDialog(status == .waiting ? "Claude is waiting for your answer" : "Claude is still working",
                                isPresented: $confirmExit, titleVisibility: .visible) {
                Button("Stop and exit Claude", role: .destructive) { run(onExit) }
            } message: {
                Text(status == .waiting ? "Exiting declines its question, then ends Claude. The tab stays open." : "Exiting interrupts it, then ends Claude. The tab stays open.")
            }
            .confirmationDialog("Close “\(tabTitle)”?", isPresented: $confirmClose, titleVisibility: .visible) {
                Button("Close tab", role: .destructive) { run(onClose) }
            } message: {
                Text(status == .waiting ? "Claude is waiting for your answer. The tab and everything in it close on your computer." : "Claude is still working. The tab and everything in it close on your computer.")
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func run(_ action: @escaping () -> Void) {
        dismiss()
        action()
    }

    private func row(_ title: String, detail: String? = nil, symbol: String, tint: Color? = nil, disabled: Bool = false,
                     action: @escaping () -> Void) -> some View {
        Button {
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            action()
        } label: {
            HStack(spacing: 14) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(tint ?? Theme.text)
                    .frame(width: 24)
                Text(title).foregroundStyle(tint ?? Theme.text).lineLimit(1).layoutPriority(1)
                Spacer(minLength: 8)
                if let detail {
                    Text(detail).font(Theme.mono(12)).foregroundStyle(Theme.dim).lineLimit(1).truncationMode(.head)
                }
            }
            .contentShape(.rect)
        }
        .disabled(disabled)
        .opacity(disabled ? 0.4 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityAddTraits(.isButton)
    }
}
