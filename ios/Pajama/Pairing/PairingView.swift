import AVFoundation
import SwiftUI

struct PairingView: View {
    @Environment(AppModel.self) private var model
    /// Pairing another machine from settings (a sheet), not the first one.
    var adding = false
    /// Called after a successful pairing (the sheet closes then).
    var onPaired: (() -> Void)? = nil
    @State private var scanning = false
    /// The camera is off for Clusty (denied in Settings, or restricted by Screen Time or a profile).
    @State private var cameraBlocked = false
    @State private var pasted = ""
    @State private var busy = false
    @State private var error: String?
    @FocusState private var pasteFocused: Bool
    @State private var pendingOffer: PairingCode?

    var body: some View {
        ZStack {
            NightBackground(stars: true)
            ScrollView {
                VStack(spacing: 24) {
                    Spacer(minLength: 24)
                    ClustyMascot(mood: .happy, size: 128)
                    VStack(spacing: 10) {
                        Text(adding ? "Pair another computer" : "Connect your computer")
                            .font(.system(size: 30, weight: .semibold))
                            .foregroundStyle(Theme.text)
                            .multilineTextAlignment(.center)
                        Text(adding ? "Run the pairing command on that computer. It gets its own keys on this iPhone."
                             : "Clusty runs your coding agents from this iPhone. It talks to a small bridge on your computer.")
                            .font(.callout)
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Theme.dim)
                    }
                    .padding(.horizontal, 24)

                    requirements
                    steps

                    VStack(spacing: 12) {
                        Button {
                            cameraBlocked = [.denied, .restricted].contains(AVCaptureDevice.authorizationStatus(for: .video))
                            scanning = true
                        } label: {
                            Label("Scan pairing code", systemImage: "qrcode.viewfinder")
                                .font(.headline)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 6)
                        }
                        .buttonStyle(.glassProminent)
                        .tint(Theme.moon.opacity(0.9))
                        .foregroundStyle(.black)
                        .disabled(busy)

                        #if DEBUG || targetEnvironment(simulator)
                        // Paste exists only in debug and simulator builds. Release pairs from the camera only.
                        pasteField
                        #endif
                    }
                    .padding(.horizontal, 24)

                    if BiometricGate.passcodeMissing {
                        PasscodeHint().padding(.horizontal, 24)
                    }
                    if busy {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Pairing…").foregroundStyle(Theme.dim)
                        }
                    }
                    if let error {
                        Label(error, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote)
                            .foregroundStyle(.orange)
                            .multilineTextAlignment(.leading)
                            .padding(.horizontal, 24)
                    }
                    if !adding { demo }
                    Spacer(minLength: 20)
                }
                .frame(maxWidth: 520)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .sheet(isPresented: $scanning) { scannerSheet }
        .sheet(item: $pendingOffer) { offer in
            PairConfirmSheet(offer: offer, busy: busy, error: error) { pair(offer) } cancel: {
                pendingOffer = nil
            }
            .interactiveDismissDisabled(busy)
        }
    }

    // MARK: Pieces

    /// What a stranger needs before the steps make sense.
    private var requirements: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("What you need").font(.footnote.weight(.semibold)).foregroundStyle(Theme.dim)
            requirement(symbol: "desktopcomputer",
                        title: "The Clusty bridge on your computer",
                        detail: "Mac, Linux or Windows, where your agents run.",
                        link: ("Install guide", ClustyLinks.install))
            requirement(symbol: "point.3.connected.trianglepath.dotted",
                        title: "Tailscale, only for a direct connection",
                        detail: "Without it, Clusty connects through its relay, end to end encrypted. The relay can't read anything.",
                        link: ("Get Tailscale", ClustyLinks.tailscaleAppStore))
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface.opacity(0.7), in: .rect(cornerRadius: 22))
        .overlay(RoundedRectangle(cornerRadius: 22).stroke(Theme.hairline))
        .padding(.horizontal, 24)
    }

    private func requirement(symbol: String, title: String, detail: String, link: (String, URL)) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: symbol)
                .font(.body.weight(.semibold))
                .foregroundStyle(Theme.moon)
                .frame(width: 26)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                Text(detail).font(.caption).foregroundStyle(Theme.dim)
                Link(destination: link.1) {
                    Label(link.0, systemImage: "arrow.up.right")
                        .font(.subheadline.weight(.semibold))
                        .labelStyle(.titleAndIcon)
                }
                .tint(Theme.moon)
                .frame(minHeight: 44)
            }
        }
    }

    private var steps: some View {
        VStack(alignment: .leading, spacing: 14) {
            step(1, "On your computer, run", code: ClustyLinks.pairCommand)
            step(2, "Scan the QR code it prints", code: nil)
            step(3, "Type the 6-digit code this iPhone shows into your computer", code: nil)
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.surface.opacity(0.7), in: .rect(cornerRadius: 22))
        .overlay(RoundedRectangle(cornerRadius: 22).stroke(Theme.hairline))
        .padding(.horizontal, 24)
    }

    private func step(_ n: Int, _ text: String, code: String?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(n)")
                .font(Theme.mono(13, weight: .bold))
                .foregroundStyle(.black)
                .frame(width: 22, height: 22)
                .background(Theme.moon, in: .circle)
                .accessibilityLabel("Step \(n)")
            VStack(alignment: .leading, spacing: 6) {
                Text(text).foregroundStyle(Theme.text).font(.subheadline)
                if let code {
                    Text("$ " + code)
                        .font(Theme.mono(14, weight: .medium))
                        .foregroundStyle(Theme.moon)
                        .padding(.horizontal, 10).padding(.vertical, 6)
                        .background(Color.black.opacity(0.5), in: .rect(cornerRadius: 8))
                        .textSelection(.enabled)
                        .accessibilityLabel(code)
                }
            }
        }
    }

    /// For App Review and anyone without a computer at hand: sample data, nothing real is touched.
    private var demo: some View {
        VStack(spacing: 8) {
            Text("No computer at hand?").font(.subheadline).foregroundStyle(Theme.dim)
            Button { model.startDemo() } label: {
                Label("Try the demo", systemImage: "play.circle")
                    .font(.headline)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
            }
            .buttonStyle(.glass)
            .disabled(busy)
            .accessibilityHint("Shows Clusty with sample terminals. Nothing is paired.")
        }
        .padding(.top, 4)
    }

    private var pasteField: some View {
        HStack(spacing: 8) {
            TextField("clusty://pair?…", text: $pasted)
                .font(Theme.mono(14))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .focused($pasteFocused)
                .submitLabel(.go)
                .onSubmit { handle(pasted) }
            Button {
                if pasted.isEmpty, let clip = UIPasteboard.general.string { pasted = clip }
                handle(pasted)
            } label: {
                Image(systemName: pasted.isEmpty ? "doc.on.clipboard" : "arrow.right")
                    .font(.body.weight(.semibold))
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(.glass)
            .accessibilityLabel(pasted.isEmpty ? "Paste link" : "Pair")
        }
        .padding(.leading, 16).padding(.trailing, 6).padding(.vertical, 6)
        .background(Theme.surface, in: .capsule)
        .overlay(Capsule().stroke(Theme.hairline))
        .disabled(busy)
    }

    private var scannerSheet: some View {
        NavigationStack {
            ZStack {
                if cameraBlocked {
                    NightBackground(stars: true)
                    CameraBlockedView()
                } else if QRScannerView.isAvailable {
                    QRScannerView { code in
                        scanning = false
                        handle(code)
                    } onDenied: {
                        cameraBlocked = true
                    }
                    .ignoresSafeArea()
                    RoundedRectangle(cornerRadius: 28)
                        .strokeBorder(Theme.moon.opacity(0.9), style: StrokeStyle(lineWidth: 3, dash: [26, 12]))
                        .frame(width: 250, height: 250)
                        .accessibilityHidden(true)
                } else {
                    NightBackground(stars: true)
                    ContentUnavailableView("No camera here",
                                           systemImage: "camera.metering.unknown",
                                           description: Text("This device has no camera to scan the pairing code with."))
                }
            }
            .navigationTitle(cameraBlocked ? "Camera is off" : "Looking for a QR code…")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { scanning = false } }
            }
        }
        .presentationDetents([.large])
    }

    private func handle(_ text: String) {
        error = nil
        let offer: PairingCode
        do {
            // clusty:// is the relay code (v2), pajama:// the direct Tailscale code (v1).
            if RelayPairOffer.isV2(text) {
                offer = .relay(try RelayPairOffer(string: text))
            } else {
                let direct = try PairingOffer(string: text)
                if direct.isExpired { throw PairingError.expired }
                offer = .direct(direct)
            }
        } catch {
            self.error = error.localizedDescription
            return
        }
        pasteFocused = false
        pendingOffer = offer
    }

    private func pair(_ offer: PairingCode) {
        busy = true
        Task {
            defer { busy = false }
            do {
                try await model.pair(with: offer)
                pendingOffer = nil
                UINotificationFeedbackGenerator().notificationOccurred(.success)
                onPaired?()
            } catch {
                self.error = error.localizedDescription
                UINotificationFeedbackGenerator().notificationOccurred(.error)
            }
        }
    }
}

/// The camera permission is denied or restricted: say so and offer Settings, never a black screen.
private struct CameraBlockedView: View {
    private var restricted: Bool { AVCaptureDevice.authorizationStatus(for: .video) == .restricted }

    var body: some View {
        VStack(spacing: 16) {
            Image(systemName: "camera.fill")
                .font(.system(size: 40))
                .foregroundStyle(Theme.moon)
                .accessibilityHidden(true)
            Text("Clusty can't use the camera")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Theme.text)
            Text(restricted
                 ? "The camera is restricted on this iPhone, for example by Screen Time. Allow it there to scan the pairing code."
                 : "Allow camera access for Clusty in Settings to scan the pairing code. It is used only for the code and for photos you send.")
                .font(.subheadline)
                .foregroundStyle(Theme.dim)
                .multilineTextAlignment(.center)
            Button {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            } label: {
                Text("Open Settings").font(.headline).padding(.horizontal, 12).padding(.vertical, 4)
            }
            .buttonStyle(.glassProminent)
            .tint(Theme.moon.opacity(0.9))
            .foregroundStyle(.black)
        }
        .padding(32)
    }
}

/// A scanned pairing code: direct over Tailscale (v1) or through the hosted relay (v2).
enum PairingCode: Identifiable {
    case direct(PairingOffer)
    case relay(RelayPairOffer)

    var id: String {
        switch self {
        case let .direct(o): o.fingerprint + o.host
        case let .relay(o): RelayBytes.hex(o.rs) + RelayBytes.hex(o.pid)
        }
    }

    /// What the confirm sheet and the Face ID prompt name.
    var displayHost: String {
        switch self {
        case let .direct(o): o.host
        case let .relay(o): "the computer with key \(o.shortKey)"
        }
    }
}

/// Confirm who we are pairing with, then show the SAS to type into the computer.
struct PairConfirmSheet: View {
    @Environment(AppModel.self) private var model
    let offer: PairingCode
    let busy: Bool
    let error: String?
    let confirm: () -> Void
    let cancel: () -> Void

    var body: some View {
        VStack(spacing: 22) {
            Image(systemName: "desktopcomputer")
                .font(.system(size: 44))
                .foregroundStyle(Theme.moon)
                .padding(.top, 28)
                .accessibilityHidden(true)
            if let sas = model.pairingSAS {
                VStack(spacing: 10) {
                    Text("Type this code into your computer").font(.title3.weight(.semibold))
                        .multilineTextAlignment(.center)
                    Text(sas.prefix(3) + " " + sas.suffix(3))
                        .font(Theme.mono(56, weight: .bold))
                        .foregroundStyle(Theme.moon)
                        .accessibilityLabel(sas.map(String.init).joined(separator: " "))
                    Text("`\(ClustyLinks.pairCommand)` is asking for it in the terminal.")
                        .font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
                    if model.typedOnMac {
                        HStack(spacing: 8) {
                            ProgressView()
                            Text("Waiting for your computer…").foregroundStyle(Theme.dim)
                        }
                        .padding(.top, 6)
                    }
                }
            } else {
                VStack(spacing: 8) {
                    Text("Pair with this computer?").font(.title2.weight(.semibold))
                        .multilineTextAlignment(.center)
                    Text(title).font(Theme.mono(15, weight: .semibold)).foregroundStyle(Theme.moon)
                        .multilineTextAlignment(.center).textSelection(.enabled)
                    Text("This iPhone will be able to type into every terminal on it.")
                        .font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
                }
                if busy {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text(isRelay ? "Connecting through the relay…" : "Connecting…").foregroundStyle(Theme.dim)
                    }
                }
                DisclosureGroup("Details") {
                    VStack(spacing: 0) {
                        switch offer {
                        case let .direct(o):
                            if let ip = o.ip { row("Tailnet IP", ip) }
                            row("Certificate", o.shortFingerprint + " …")
                        case let .relay(o):
                            row("Relay", o.relay.host() ?? o.relay.absoluteString)
                            row("Computer key", o.shortKey + " …")
                        }
                    }
                    .background(Theme.surface, in: .rect(cornerRadius: 16))
                    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.hairline))
                    .padding(.top, 8)
                }
                .font(.subheadline)
                .tint(Theme.dim)
            }
            if let error {
                Label(error, systemImage: "exclamationmark.triangle.fill")
                    .font(.footnote).foregroundStyle(.orange)
            }
            Spacer(minLength: 0)
            if model.pairingSAS != nil && !model.typedOnMac {
                Button { model.confirmTypedOnMac() } label: {
                    Text("I typed it on my computer").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
            }
            if model.pairingSAS == nil {
                VStack(spacing: 10) {
                    Button(action: confirm) {
                        Text("Pair").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                    }
                    .buttonStyle(.glassProminent)
                    .tint(Theme.moon.opacity(0.9))
                    .foregroundStyle(.black)
                    .disabled(busy)
                    Button("Cancel", action: cancel).disabled(busy)
                }
            }
        }
        .padding(.horizontal, 24)
        .padding(.bottom, 20)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bg)
    }

    private var isRelay: Bool { if case .relay = offer { true } else { false } }

    private var title: String {
        switch offer {
        case let .direct(o): o.host
        case .relay: "Through the Clusty relay"
        }
    }

    private func row(_ k: String, _ v: String) -> some View {
        HStack {
            Text(k).font(.subheadline).foregroundStyle(Theme.dim)
            Spacer()
            Text(v).font(Theme.mono(13, weight: .medium)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.middle)
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
    }
}
