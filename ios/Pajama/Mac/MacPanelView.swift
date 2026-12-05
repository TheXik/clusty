import SwiftUI

/// The Mac tab: Claude usage and dev servers on the machine on screen, then a small remote for the Mac
/// itself (clipboard both ways, open a URL, look at the screen). A machine without those tools
/// (Linux) shows only usage and dev servers. Reading the Mac (clipboard, screenshot) asks for Face ID every time.
struct MacPanelView: View {
    @Environment(AppModel.self) private var model
    /// The machine this panel is for (every action and its Face ID prompt name it).
    let slot: String
    @Environment(\.scenePhase) private var phase
    @State private var outgoing = ""
    @State private var urlText = ""
    @State private var fetched: ClipboardReply?
    @State private var screenshot: UIImage?
    @State private var busy: String?
    @State private var status: String?
    @State private var desktopHelp = false

    var body: some View {
        List {
            Section {
                NavigationLink(value: HomeRoute.usage(slot: slot)) {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Claude usage").foregroundStyle(Theme.text)
                            Text(usageLine).font(.caption).foregroundStyle(Theme.dim).lineLimit(2)
                        }
                    } icon: {
                        Image(systemName: "gauge.with.dots.needle.50percent").foregroundStyle(Theme.moon)
                    }
                }
                // Previews open the machine's tailnet address: only for a direct (Tailscale) pairing.
                if !model.isRelay(on: slot) {
                NavigationLink(value: HomeRoute.ports(slot: slot)) {
                    Label {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Dev servers").foregroundStyle(Theme.text)
                            Text("Open a localhost port on this iPhone").font(.caption).foregroundStyle(Theme.dim).lineLimit(2)
                        }
                    } icon: {
                        Image(systemName: "network").foregroundStyle(Theme.moon)
                    }
                }
                }
            } header: { Text(model.isRelay(on: slot) ? "Claude" : "Claude and dev servers") }
            .listRowBackground(Theme.surface)

            if model.hasMacTools(on: slot) || model.supportsTakeover(on: slot) || model.supportsDesktopTakeover(on: slot) {
                TakeoverSection(slot: slot, desktopHelp: $desktopHelp)
            }

            if model.hasMacTools(on: slot) { macSections }
        }
        .scrollContentBackground(.hidden)
        .background(NightBackground())
        .navigationTitle(model.machineName(on: slot))
        .navigationBarTitleDisplayMode(.inline)
        .overlay(alignment: .bottom) {
            if let status {
                Text(status)
                    .font(.footnote.weight(.medium))
                    .padding(.horizontal, 14).padding(.vertical, 9)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.bottom, 16)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
                    .task(id: status) {
                        try? await Task.sleep(for: .seconds(2.5))
                        withAnimation { self.status = nil }
                    }
            }
        }
        .overlay { if busy != nil { ProgressView().controlSize(.large) } }
        .alert("No screen sharing app", isPresented: $desktopHelp) {
            Button("OK", role: .cancel) {}
        } message: {
            Text("Nothing on this iPhone opened screens:// or vnc://. Install Screens 5 (or another VNC app), then turn on Screen Sharing on the Mac in System Settings, General, Sharing, and allow it only over Tailscale.")
        }
        .onChange(of: phase) { _, p in
            // Nothing read from the Mac survives into the background or the app switcher.
            if p == .background {
                fetched = nil
                screenshot = nil
                outgoing = ""
            }
        }
        // A tab stays alive: what was read from the Mac goes away when another tab or screen covers it.
        .onDisappear {
            fetched = nil
            screenshot = nil
        }
        .task {
            if LaunchOptions.screen == "mac" && model.isMock {
                fetched = ClipboardReply(text: "npm run dev -- --port 5173", truncated: false)
                screenshot = try? await model.macScreenshot(on: slot)
            }
        }
    }

    /// "Main 5h 42% · Work 5h 10%", or why there is nothing to show.
    private var usageLine: String {
        guard model.supportsUsage(on: slot) else { return "Update Clusty on \(model.machineName(on: slot)) to see limits" }
        let parts = model.usage(on: slot).compactMap { a in a.fiveHour.map { "\(a.label) 5h \(Int($0.pct.rounded()))%" } }
        return parts.isEmpty ? "5-hour and weekly limits per account" : parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var macSections: some View {
        Section {
            TextField("Text for the Mac clipboard", text: $outgoing, axis: .vertical)
                .font(Theme.mono(14))
                .lineLimit(1...5)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            HStack {
                Button("Paste from iPhone") { outgoing = UIPasteboard.general.string ?? outgoing }
                    .buttonStyle(.glass)
                Spacer()
                Button { run("send") { try await model.macClipboardSet(outgoing, on: slot); status = "Sent to the Mac clipboard." } } label: {
                    Label("Send", systemImage: "arrow.up.doc.on.clipboard")
                }
                .buttonStyle(.glassProminent)
                .disabled(outgoing.isEmpty || busy != nil)
            }
        } header: { Text("Send clipboard") }
        .listRowBackground(Theme.surface)

        Section {
            Button { run("get") { fetched = try await model.macClipboardGet(on: slot) } } label: {
                Label("Read Mac clipboard", systemImage: "faceid")
            }
            .disabled(busy != nil)
            if let fetched {
                Text(fetched.text)
                    .font(Theme.mono(13))
                    .textSelection(.enabled)
                    .lineLimit(12)
                HStack {
                    if fetched.truncated == true { Text("Truncated at 64 KB").font(.caption).foregroundStyle(Theme.dim) }
                    Spacer()
                    Button("Copy to iPhone") {
                        UIPasteboard.general.string = fetched.text
                        status = "Copied."
                    }
                    .buttonStyle(.glass)
                }
            }
        } header: { Text("Get clipboard") }
        .listRowBackground(Theme.surface)

        Section {
            TextField("https://", text: $urlText)
                .font(Theme.mono(14))
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button {
                run("open") {
                    let opened = try await model.macOpen(urlText.trimmingCharacters(in: .whitespacesAndNewlines), on: slot)
                    status = "Opened \(URL(string: opened)?.host() ?? opened) on the Mac."
                }
            } label: { Label("Open on Mac", systemImage: "safari") }
            .disabled(!validURL || busy != nil)
        } header: { Text("Open URL") }
        .listRowBackground(Theme.surface)

        // The screenshot comes back over a separate HTTPS request, which the relay does not carry yet.
        if model.supportsScreenshot(on: slot) {
        Section {
            Button { run("shot") { screenshot = try await model.macScreenshot(on: slot) } } label: {
                Label("Take screenshot", systemImage: "faceid")
            }
            .disabled(busy != nil)
            if let screenshot {
                ZoomableImage(image: screenshot)
                    .frame(height: 240)
                    .clipShape(.rect(cornerRadius: 12))
            }
        } header: { Text("Screen") } footer: {
            Text("The bridge needs Screen Recording permission on the Mac. Screenshots are deleted there after 5 minutes.")
        }
        .listRowBackground(Theme.surface)
        }
    }

    private var validURL: Bool {
        guard let u = URL(string: urlText.trimmingCharacters(in: .whitespacesAndNewlines)) else { return false }
        return ["http", "https"].contains(u.scheme?.lowercased() ?? "") && u.host() != nil
    }

    private func run(_ key: String, _ work: @escaping () async throws -> Void) {
        busy = key
        Task {
            defer { busy = nil }
            do { try await work() } catch { model.errorMessage = error.localizedDescription }
        }
    }
}

/// Taking over the Mac (ROUND7 Part B): the whole screen through Screens or VNC, and one Chrome tab when
/// Claude in Chrome waits for a sign-in. Explains the Chrome extension setup when the bridge lacks it.
struct TakeoverSection: View {
    @Environment(AppModel.self) private var model
    let slot: String
    @Binding var desktopHelp: Bool

    var body: some View {
        Section {
            if model.supportsDesktopTakeover(on: slot) {
                Button {
                    Task { if !(await model.openDesktop(on: slot)) { desktopHelp = true } }
                } label: {
                    row("Take over Mac screen", "Screens or VNC at \(model.desktopHost(on: slot) ?? "this Mac")", "display")
                }
                .accessibilityIdentifier("takeover-desktop")
            }
            if model.supportsTakeover(on: slot) {
                let offers = model.takeoverOffers(on: slot)
                if offers.isEmpty {
                    row("Chrome tab takeover is ready", "When Claude in Chrome needs you to sign in, Clusty asks here.", "person.badge.key")
                        .accessibilityIdentifier("takeover-ready")
                } else {
                    ForEach(offers) { p in
                        Button { model.showTakeoverOffer(p) } label: {
                            row(p.offer.headline, "Claude needs you. Tap to take over the tab.", "hand.raised.fill",
                                tint: ClaudeStatus.waiting.color)
                        }
                    }
                }
            } else {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 8) {
                        step(1, "On the Mac, run pajama takeover install.")
                        step(2, "In Chrome, open chrome://extensions, turn on Developer mode, choose Load unpacked and pick the chrome/clusty-takeover folder.")
                        step(3, "Restart the bridge. When Claude in Chrome needs you to sign in, Clusty asks here and you type it from this iPhone.")
                    }
                    .padding(.vertical, 4)
                } label: {
                    row("Takeover", "Sign in to a Chrome tab from here. Needs the Clusty Takeover extension.", "person.badge.key")
                }
                .accessibilityIdentifier("takeover-setup")
            }
        } header: { Text("Take over") }
        .listRowBackground(Theme.surface)
    }

    private func row(_ title: String, _ sub: String, _ symbol: String, tint: Color = Theme.moon) -> some View {
        Label {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).foregroundStyle(Theme.text)
                Text(sub).font(.caption).foregroundStyle(Theme.dim).lineLimit(3)
            }
        } icon: {
            Image(systemName: symbol).foregroundStyle(tint)
        }
    }

    private func step(_ n: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("\(n)").font(Theme.mono(12, weight: .bold)).foregroundStyle(Theme.moon)
            Text(text).font(.footnote).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Pinch and pan for a screenshot, full screen on tap.
struct ZoomableImage: View {
    let image: UIImage
    @State private var full = false

    var body: some View {
        Image(uiImage: image).resizable().scaledToFit()
            .onTapGesture { full = true }
            .fullScreenCover(isPresented: $full) {
                NavigationStack {
                    ScrollView([.horizontal, .vertical]) {
                        Image(uiImage: image).resizable().scaledToFit()
                            .frame(width: image.size.width / 2)
                    }
                    .background(Color.black)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Done") { full = false } }
                        ToolbarItem(placement: .primaryAction) {
                            ShareLink(item: Image(uiImage: image), preview: SharePreview("Mac screenshot", image: Image(uiImage: image)))
                        }
                    }
                }
            }
    }
}
