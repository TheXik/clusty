import SwiftUI
import WatchKit

/// ROUND4 "New Claude": the iPhone's recent Claude folders on this machine, newest first. One tap starts
/// Claude in a new tab there and follows it to the tab. Big rows, Crown scrolls, no typing.
struct NewClaudeView: View {
    @Environment(WatchStore.self) private var store
    /// The machine Home showed. Everything sent from here names it.
    let machineId: String

    var body: some View {
        let snap = store.snapshot
        List {
            if snap.machine?.id != machineId {
                Text("The iPhone switched the watch to another machine").foregroundStyle(WatchTheme.dim)
            } else if let recents = snap.recents {
                if recents.isEmpty {
                    Section {
                        Label("No recent Claude folders. Start Claude once on your iPhone or Mac.", systemImage: "folder")
                            .font(.footnote)
                            .foregroundStyle(WatchTheme.dim)
                            .listRowBackground(Color.clear)
                    }
                }
                Section {
                    ForEach(recents) { recent in
                        Button {
                            let id = store.newClaude(recent, machineId: machineId)
                            store.openRoute = .launch(requestId: id)
                        } label: {
                            RecentRow(recent: recent)
                        }
                        .disabled(!snap.bridgeOnline)
                    }
                } header: {
                    if !recents.isEmpty {
                        Text(snap.bridgeOnline ? "On \(snap.machine?.name ?? "your computer")" : "\(snap.machine?.name ?? "Computer") offline")
                    }
                }
            } else {
                Text(store.hasLiveContext ? "Update Clusty on your iPhone to start Claude from the watch."
                                          : "Waiting for your iPhone…")
                    .font(.footnote)
                    .foregroundStyle(WatchTheme.dim)
                    .listRowBackground(Color.clear)
            }
        }
        .navigationTitle("New Claude")
    }
}

private struct RecentRow: View {
    let recent: WatchRecent

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "folder.fill")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(WatchTheme.claude)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                Text(recent.name)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(WatchTheme.text)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
                Text(recent.accountLabel ?? "default account")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(recent.accountLabel == nil ? WatchTheme.dim : WatchTheme.moon)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .frame(minHeight: 46)
    }
}

/// A New Claude on its way, then the new tab. From the intent (no request yet) it first waits for the
/// iPhone's recent list and counts down a short undo window, so a stray Action button press can be
/// taken back before anything reaches the Mac.
struct LaunchView: View {
    @Environment(WatchStore.self) private var store
    @State private var requestId: String?
    @State private var countdown: Double = 0
    @State private var cancelled = false

    static let undoSeconds: Double = 2

    init(requestId: String?) {
        _requestId = State(initialValue: requestId)
    }

    private var state: ClaudeOpState? { requestId.flatMap { store.claudeOps[$0] } }
    private var last: WatchRecent? { store.snapshot.recents?.first }

    var body: some View {
        VStack(spacing: 10) {
            if cancelled {
                Image(systemName: "xmark.circle").font(.system(size: 34)).foregroundStyle(WatchTheme.dim)
                Text("Cancelled, nothing was sent").font(.footnote).foregroundStyle(WatchTheme.dim)
            } else if let state {
                progress(state)
            } else if let last, store.snapshot.bridgeOnline {
                undo(last)
            } else {
                ProgressView()
                Text(waitingText).font(.footnote).multilineTextAlignment(.center).foregroundStyle(WatchTheme.dim)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle("New Claude")
        .task(id: last?.id) { await runUndoWindow() }
        .onChange(of: state?.phase, initial: true) { _, phase in
            if case .done(let tabId?) = phase, let s = state {
                store.openRoute = .tab(tabId, machine: s.machineId)
            }
        }
    }

    private var waitingText: String {
        if store.snapshot.machine == nil { return WatchStore.noMachineText }
        if store.snapshot.recents == nil { return store.hasLiveContext ? "Update Clusty on your iPhone" : "Waiting for your iPhone…" }
        if !store.snapshot.bridgeOnline { return "\(store.snapshot.machine?.name ?? "Your computer") is offline. Nothing was sent." }
        return "No recent Claude folder yet"
    }

    /// Only for the intent: shows the folder, sends when the ring runs out unless Cancel was tapped.
    private func runUndoWindow() async {
        guard requestId == nil, !cancelled, let recent = last, let machine = store.snapshot.machine,
              store.snapshot.bridgeOnline else { return }
        countdown = 0
        WKInterfaceDevice.current().play(.click)
        withAnimation(.linear(duration: Self.undoSeconds)) { countdown = 1 }
        // `-mock -screen undo` holds the window open for its screenshot.
        try? await Task.sleep(for: .seconds(MockData.enabled && MockData.screen == "undo" ? 600 : Self.undoSeconds))
        guard !Task.isCancelled, !cancelled, requestId == nil,
              store.snapshot.machine?.id == machine.id, store.snapshot.recents?.first?.id == recent.id else { return }
        requestId = store.newClaude(recent, machineId: machine.id)
    }

    private func undo(_ recent: WatchRecent) -> some View {
        VStack(spacing: 8) {
            ZStack {
                Circle().stroke(WatchTheme.surfaceHi, lineWidth: 5)
                Circle().trim(from: 0, to: countdown)
                    .stroke(WatchTheme.claude, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                Image(systemName: "plus").font(.system(size: 20, weight: .heavy)).foregroundStyle(WatchTheme.claude)
            }
            .frame(width: 52, height: 52)
            Text(recent.name).font(.headline).lineLimit(1)
            if let account = recent.accountLabel {
                Text(account).font(.caption2).foregroundStyle(WatchTheme.moon)
            }
            Button(role: .cancel) {
                cancelled = true
                WKInterfaceDevice.current().play(.directionDown)
            } label: {
                Text("Cancel").frame(maxWidth: .infinity)
            }
        }
    }

    @ViewBuilder private func progress(_ s: ClaudeOpState) -> some View {
        switch s.phase {
        case .sending:
            ProgressView()
            Text("Starting Claude in \(s.recent?.name ?? "the folder")…")
                .font(.footnote).multilineTextAlignment(.center)
            if let account = s.recent?.accountLabel {
                Text(account).font(.caption2).foregroundStyle(WatchTheme.moon)
            }
        case .done:
            // No tab id (an older bridge): the tab shows up in the list.
            Image(systemName: "checkmark.circle.fill").font(.system(size: 34)).foregroundStyle(WatchTheme.approve)
            Text("Claude is starting. It shows up in the list.").font(.footnote).multilineTextAlignment(.center)
        case .failed(let text):
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 30)).foregroundStyle(WatchTheme.deny)
            Text(text).font(.footnote).multilineTextAlignment(.center)
        }
    }
}
