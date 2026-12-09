import AppKit
import BridgeCore
import SwiftUI

struct ContentView: View {
    @EnvironmentObject var bridge: BridgeController
    @ObservedObject private var roamer = RoamerController.shared
    @AppStorage("repoPath") private var repoPath = BridgeController.defaultRepo
    @AppStorage("bridgeSource") private var bridgeSource = ""
    @AppStorage("autoStart") private var autoStart = false
    @AppStorage("showIsland") private var showIsland = true
    @AppStorage("hideDock") private var hideDock = true
    @State private var loginOn = LoginItem.isOn
    @State private var loginError: String?
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            facts
            buttons
            log
            settings
        }
        .padding(18)
        .frame(minWidth: 620, minHeight: 480)
        .onAppear { DockPolicy.windowOpen = true }
        .onDisappear { DockPolicy.windowOpen = false }
    }

    private var dotColor: Color {
        switch bridge.indicator {
        case .stopped: return .gray
        case .busy: return .orange
        case .listening: return .green
        case .connected: return .blue
        case .failed: return .red
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Circle().fill(dotColor).frame(width: 16, height: 16)
            VStack(alignment: .leading, spacing: 3) {
                Text(bridge.statusTitle)
                    .font(.title2.weight(.semibold))
                    .textSelection(.enabled)
                    .lineLimit(2)
                if bridge.phase == .listening, bridge.clients > 0, let url = bridge.url {
                    Text(url).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if let name = bridge.pairingName {
                    Text("Pairing request from \"\(name)\" is waiting for confirmation on the Mac.")
                        .font(.callout).foregroundStyle(.orange)
                }
                if case .external = bridge.phase {
                    Text("Stop it in the terminal where it runs (Ctrl-C), then press Start here.")
                        .font(.callout).foregroundStyle(.secondary)
                }
            }
        }
    }

    private var facts: some View {
        HStack(spacing: 28) {
            fact("Uptime") {
                TimelineView(.periodic(from: .now, by: 1)) { ctx in
                    Text(bridge.startedAt.map { uptime(since: $0, now: ctx.date) } ?? "-")
                }
            }
            fact("Clients") { Text(bridge.ownsProcess ? "\(bridge.clients)" : "-") }
            fact("Fingerprint") { Text(bridge.fingerprint.map(LogParser.shortFingerprint) ?? "-").textSelection(.enabled) }
            fact("Port") { Text(verbatim: String(bridge.port)) }
        }
        .font(.system(.body, design: .monospaced))
    }

    private func fact<V: View>(_ title: String, @ViewBuilder _ value: () -> V) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.caption).foregroundStyle(.secondary)
            value()
        }
    }

    private var buttons: some View {
        HStack {
            Button("Start") { bridge.start() }
                .buttonStyle(.borderedProminent)
                .disabled(!bridge.canStart)
            Button("Stop") { bridge.stop() }.disabled(!bridge.ownsProcess)
            Button("Restart") { bridge.restart() }.disabled(!bridge.ownsProcess)
            Spacer()
            Button(copied ? "Copied" : "Copy Log") {
                bridge.copyLog()
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
            }
        }
        .controlSize(.large)
    }

    private var log: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 1) {
                    ForEach(bridge.lines) { line in
                        Text(line.text)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(color(for: line))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .id(line.id)
                    }
                }
                .textSelection(.enabled)
                .padding(8)
            }
            .background(Color(nsColor: .textBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.25)))
            .onChange(of: bridge.lines.last?.id) { _, id in
                if let id { proxy.scrollTo(id, anchor: .bottom) }
            }
        }
    }

    private func color(for line: LogEntry) -> Color {
        if line.fromApp && line.level == .plain { return .secondary }
        switch line.level {
        case .warn: return .orange
        case .error: return .red
        default: return .primary
        }
    }

    private var settings: some View {
        DisclosureGroup("Settings") {
            VStack(alignment: .leading, spacing: 8) {
                Picker("Bridge", selection: $bridgeSource) {
                    Text("Automatic").tag("")
                    Text("Built-in (this app)").tag(BridgeSource.embedded.rawValue)
                    Text("Repo checkout (developer)").tag(BridgeSource.repo.rawValue)
                }
                .pickerStyle(.menu)
                .fixedSize()
                Text("Runs: \(bridge.sourceDescription). Applies at the next start.")
                    .font(.caption).foregroundStyle(.secondary)
                if bridge.source == .repo {
                    HStack {
                        Text("Repo folder")
                        TextField("", text: $repoPath)
                            .textFieldStyle(.roundedBorder)
                            .font(.system(.body, design: .monospaced))
                        Button("Choose…") { chooseRepo() }
                    }
                    if !FileManager.default.fileExists(atPath: (bridge.repoPath as NSString).appendingPathComponent("bridge/src/cli.ts")) {
                        Text("No bridge/src/cli.ts in this folder.").font(.caption).foregroundStyle(.red)
                    }
                }
                Button("Permissions…") { PermissionsWindow.show() }
                Toggle("Open Clusty at login", isOn: Binding(
                    get: { loginOn },
                    set: { on in
                        loginError = LoginItem.set(on)
                        loginOn = LoginItem.isOn
                    }))
                Toggle("Start the bridge when the app opens", isOn: $autoStart)
                Toggle("Show island", isOn: $showIsland)
                    .onChange(of: showIsland) { _, _ in IslandController.shared.refresh() }
                Toggle("Clusty flies around", isOn: Binding(get: { roamer.on }, set: { roamer.setEnabled($0) }))
                Toggle("Hide the Dock icon", isOn: $hideDock)
                    .onChange(of: hideDock) { _, _ in DockPolicy.apply() }
                if let loginError { Text(loginError).font(.caption).foregroundStyle(.red) }
                if let node = bridge.nodePath {
                    Text("Node: \(node)").font(.caption).foregroundStyle(.secondary)
                }
            }
            .padding(.top, 6)
        }
    }

    private func chooseRepo() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.directoryURL = URL(fileURLWithPath: bridge.repoPath)
        if panel.runModal() == .OK, let url = panel.url { repoPath = url.path }
    }

    private func uptime(since start: Date, now: Date) -> String {
        let s = max(0, Int(now.timeIntervalSince(start)))
        let h = s / 3600, m = (s % 3600) / 60, sec = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, sec) : String(format: "%d:%02d", m, sec)
    }
}
