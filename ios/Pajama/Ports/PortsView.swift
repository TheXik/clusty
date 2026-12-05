import SwiftUI
import WebKit

struct PortsView: View {
    @Environment(AppModel.self) private var model
    /// Captured when the screen opened: listing, opening and pinning all use this machine.
    let slot: String
    @State private var ports: [PortInfo] = []
    @State private var loading = true
    @State private var error: String?
    @State private var opening: Int?
    @State private var preview: PreviewTarget?

    struct PreviewTarget: Identifiable {
        let port: PortInfo
        let url: URL
        var id: Int { port.port }
    }

    var body: some View {
        Group {
            if loading && ports.isEmpty {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if ports.isEmpty {
                VStack(spacing: 14) {
                    ClustyMascot(mood: .calm, size: 88)
                    Text("Nothing listening on localhost.").font(.title3.weight(.semibold))
                    Text(error ?? "Run a dev server and it shows up here.")
                        .font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
                }
                .padding(32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                List {
                    ForEach(ports) { p in
                        Button { open(p) } label: { PortRow(port: p, opening: opening == p.port) }
                            .buttonStyle(.plain)
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                            .listRowInsets(EdgeInsets(top: 4, leading: 14, bottom: 4, trailing: 14))
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
            }
        }
        .background(NightBackground())
        .navigationTitle(model.hasSeveralMachines ? "Dev servers · \(model.machineName(on: slot))" : "Dev servers")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task { await load() }
        .fullScreenCover(item: $preview) { t in PreviewBrowser(target: t, fingerprint: model.fingerprint(on: slot)) }
    }

    private func load() async {
        loading = true
        do {
            ports = try await model.ports(on: slot).sorted { $0.port < $1.port }
            error = nil
        } catch {
            self.error = error.localizedDescription
        }
        loading = false
        if LaunchOptions.screen == "preview", let p = ports.first, preview == nil { open(p) }
    }

    private func open(_ p: PortInfo) {
        opening = p.port
        Task {
            defer { opening = nil }
            do {
                preview = PreviewTarget(port: p, url: try await model.openPort(p.port, on: slot))
            } catch {
                model.errorMessage = error.localizedDescription
            }
        }
    }
}

struct PortRow: View {
    var port: PortInfo
    var opening: Bool

    var body: some View {
        HStack(spacing: 14) {
            Text(":\(port.port)")
                .font(Theme.mono(17, weight: .bold))
                .foregroundStyle(Theme.moon)
                .frame(minWidth: 64, alignment: .leading)
            VStack(alignment: .leading, spacing: 3) {
                Text(port.title ?? port.process ?? "process")
                    .font(.body.weight(.semibold)).foregroundStyle(Theme.text).lineLimit(1)
                HStack(spacing: 6) {
                    if let proc = port.process { Text(proc).font(Theme.mono(12)).foregroundStyle(Theme.dim) }
                    if let pid = port.pid { Text("pid \(pid)").font(Theme.mono(12)).foregroundStyle(Theme.dim.opacity(0.7)) }
                }
                if let cwd = port.cwd {
                    Text(cwd.abbreviatedPath).font(Theme.mono(12)).foregroundStyle(Theme.dim).lineLimit(1).truncationMode(.head)
                }
            }
            Spacer()
            if opening { ProgressView() } else {
                Image(systemName: "safari").font(.title3).foregroundStyle(Theme.dim)
            }
        }
        .padding(14)
        .background(Theme.surface, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.hairline, lineWidth: 0.5))
        .contentShape(.rect(cornerRadius: 16))
    }
}

// MARK: - In-app browser

struct PreviewBrowser: View {
    @Environment(\.dismiss) private var dismiss
    let target: PortsView.PreviewTarget
    let fingerprint: String
    @State private var page = BrowserState()

    var body: some View {
        NavigationStack {
            WebView(url: target.url, fingerprint: fingerprint, state: page)
                .ignoresSafeArea(edges: .bottom)
                .overlay(alignment: .top) {
                    if page.progress < 1 {
                        ProgressView(value: page.progress).tint(Theme.moon).progressViewStyle(.linear)
                    }
                }
                .confirmationDialog("Open outside Clusty?", isPresented: Binding(get: { page.external != nil }, set: { if !$0 { page.external = nil } }),
                                    titleVisibility: .visible, presenting: page.external) { url in
                    Button("Open in Safari") { UIApplication.shared.open(url) }
                } message: { url in
                    Text(url.absoluteString)
                }
                .navigationTitle(page.title.isEmpty ? ":\(target.port.port)" : page.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button { dismiss() } label: { Image(systemName: "xmark") }
                    }
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button { page.command = .back } label: { Image(systemName: "chevron.backward") }.disabled(!page.canGoBack)
                        Button { page.command = .reload } label: { Image(systemName: "arrow.clockwise") }
                    }
                }
        }
    }
}

@Observable
final class BrowserState {
    enum Command { case back, reload }
    var title = ""
    var progress: Double = 0
    var canGoBack = false
    var command: Command?
    /// A link that leaves the preview origin, waiting for the user to confirm opening it in Safari.
    var external: URL?
}

struct WebView: UIViewRepresentable {
    let url: URL
    let fingerprint: String
    let state: BrowserState

    func makeCoordinator() -> Coordinator { Coordinator(fingerprint: fingerprint, state: state, origin: url) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.isOpaque = false
        web.backgroundColor = Theme.terminalBG
        web.allowsBackForwardNavigationGestures = true
        context.coordinator.observe(web)
        if url.scheme == MockBridge.previewScheme {
            web.loadHTMLString(MockBridge.previewHTML(port: Int(url.host() ?? "") ?? 3000), baseURL: nil)
        } else {
            web.load(URLRequest(url: url))
        }
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) {
        guard let cmd = state.command else { return }
        Task { @MainActor in state.command = nil }
        switch cmd {
        case .back: web.goBack()
        case .reload: web.reload()
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        let fingerprint: String
        let state: BrowserState
        let origin: URL
        private var observers: [NSKeyValueObservation] = []

        init(fingerprint: String, state: BrowserState, origin: URL) {
            self.fingerprint = fingerprint
            self.state = state
            self.origin = origin
        }

        /// Navigation stays on the preview's scheme, host and port. Anything else asks to open in Safari.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if ["about", "data", "blob"].contains(url.scheme ?? "") { return .allow }
            if url.scheme == origin.scheme, url.host() == origin.host(), url.port == origin.port { return .allow }
            // Subresource frames from elsewhere are blocked silently. Only main-frame clicks prompt.
            if action.targetFrame?.isMainFrame ?? true, ["http", "https"].contains(url.scheme ?? "") {
                state.external = url
            }
            return .cancel
        }

        func observe(_ web: WKWebView) {
            observers = [
                web.observe(\.title) { [state] w, _ in MainActor.assumeIsolated { state.title = w.title ?? "" } },
                web.observe(\.estimatedProgress) { [state] w, _ in MainActor.assumeIsolated { state.progress = w.estimatedProgress } },
                web.observe(\.canGoBack) { [state] w, _ in MainActor.assumeIsolated { state.canGoBack = w.canGoBack } },
            ]
        }

        /// The preview proxy may serve the bridge's self-signed cert. Trust only the paired one.
        func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
            PinningDelegate.evaluate(challenge, fingerprint: fingerprint)
        }
    }
}
