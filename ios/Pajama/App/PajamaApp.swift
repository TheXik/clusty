import SwiftUI

@main
struct PajamaApp: App {
    @UIApplicationDelegateAdaptor(PajamaAppDelegate.self) private var appDelegate
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .preferredColorScheme(.dark)
                .tint(Theme.moon)
        }
        .onChange(of: phase) { _, p in
            switch p {
            case .active:
                // The demo has no keys to protect: it never locks (a phone without a passcode could not wake it).
                if model.isDemo { model.gate.forceUnlock() } else { model.gate.expireIfNeeded() }
                model.foregrounded()
            case .background:
                model.backgrounded()
            default: break
            }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var phase

    var body: some View {
        Group {
            #if DEBUG
            // STT bench started from the Mac (-STTBench 1). Debug builds only. It reads bundled test
            // clips and nothing else, so it skips the Face ID gate that nobody is there to pass.
            if UserDefaults.standard.bool(forKey: "STTBench") {
                NavigationStack { SttBenchView(autoRun: true) }
            } else {
                gatedRoot
            }
            #else
            gatedRoot
            #endif
        }
        .overlay {
            // Privacy cover for the app switcher snapshot: terminals, clipboard and screenshots stay hidden.
            if phase != .active && !LaunchOptions.mock {
                ZStack {
                    NightBackground(stars: true)
                    ClustyMascot(mood: .sleepy, size: 130)
                }
                .transition(.opacity)
            }
        }
        .overlay(alignment: .top) {
            // Bridge notices and shortcut outcomes ("No Claude is waiting on you"), a few seconds each.
            if let n = model.notice, model.gate.isUnlocked {
                NoticeToast(notice: n) { withAnimation(.snappy) { model.notice = nil } }
                    .padding(.top, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .id(n.id)
            }
        }
        .overlay(alignment: .top) {
            // Claude paused at a sign-in page (ROUND7 Part B). Stays until answered or expired. Below the
            // navigation bar: its glass buttons draw above overlays and would catch the tap.
            if model.gate.isUnlocked, model.paired != nil, let p = model.takeoverBanner {
                TakeoverBanner(pending: p)
                    .padding(.top, model.notice == nil ? 58 : 118)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .id(p.id)
            }
        }
        .animation(.snappy, value: model.notice?.id)
        .animation(.snappy, value: model.takeoverBanner?.id)
        .task(id: model.notice?.id) {
            guard model.notice != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { model.notice = nil }
        }
        .task { model.connectIfReady() }
        // Home Screen icon menu and App Shortcuts: run once Face ID passed (the tree arriving retries too).
        .onChange(of: ShortcutInbox.shared.pending, initial: true) { _, _ in model.runPendingShortcut() }
        .onChange(of: model.gate.isUnlocked) { _, _ in model.runPendingShortcut() }
        .animation(.smooth, value: model.gate.isUnlocked)
        .animation(.smooth, value: model.paired == nil)
        .sheet(item: Binding(get: { model.gate.isUnlocked ? model.currentApproval : nil }, set: { _ in })) { a in
            ApprovalSheet(approval: a.approval, slot: a.slot)
        }
        .alert(model.errorTitle ?? AppAlert.defaultTitle, isPresented: Binding(
            get: { model.errorMessage != nil },
            set: { if !$0 { model.errorMessage = nil; model.errorTitle = nil } }
        )) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(model.errorMessage ?? "")
        }
    }

    /// The app, plus the takeover offer sheet and the full-screen takeover (on their own view, so they
    /// never fight the approval sheet above for one presentation slot).
    private var gatedRoot: some View {
        gatedContent
            .sheet(item: Binding(get: { model.gate.isUnlocked ? model.takeoverSheet : nil },
                                 set: { if $0 == nil { model.takeoverSheet = nil } }),
                   onDismiss: { model.takeoverSheetDismissed() }) { p in
                TakeoverOfferSheet(pending: p)
            }
            .fullScreenCover(isPresented: Binding(get: { model.takeoverShown && model.takeover != nil },
                                                  set: { if !$0 { model.closeTakeover() } })) {
                if let t = model.takeover { TakeoverView(session: t) }
            }
    }

    /// Face ID guards the keys of a paired machine. With nothing paired there is nothing to unlock: the
    /// pairing screen shows right away and pairing itself asks for Face ID. A Keychain that could not be
    /// read yet counts as paired, so a locked launch never skips the lock.
    private var needsLock: Bool {
        !model.isDemo && !model.gate.isUnlocked && (!model.links.isEmpty || model.machinesUnreadable)
    }

    @ViewBuilder private var gatedContent: some View {
        if needsLock {
            LockView()
        } else if model.paired == nil && model.machinesUnreadable {
            // The Keychain was locked when the app woke: the machines load in a moment, never re-pair.
            ZStack {
                NightBackground(stars: true)
                ProgressView().tint(Theme.dim)
            }
        } else if model.paired == nil {
            PairingView()
        } else {
            MainTabs()
        }
    }
}

struct LockView: View {
    @Environment(AppModel.self) private var model
    @State private var trying = false

    var body: some View {
        ZStack {
            NightBackground(stars: true)
            VStack(spacing: 26) {
                Spacer()
                ClustyMascot(mood: .sleepy, size: 150)
                Text("Clusty is asleep")
                    .font(.system(size: 28, weight: .bold, design: .rounded))
                    .foregroundStyle(Theme.text)
                Text("Wake it with Face ID.")
                    .foregroundStyle(Theme.dim)
                if BiometricGate.passcodeMissing {
                    PasscodeHint().padding(.horizontal, 32)
                } else if let err = model.gate.lastError {
                    Text(err).font(.footnote).foregroundStyle(.orange).multilineTextAlignment(.center).padding(.horizontal, 32)
                }
                Spacer()
                Button {
                    unlock()
                } label: {
                    Label("Unlock", systemImage: "faceid")
                        .font(.headline)
                        .frame(maxWidth: 260)
                        .padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
                .disabled(trying)
                .padding(.bottom, 40)
            }
        }
        .task {
            if LaunchOptions.screen != "lock" { unlock() }
        }
    }

    private func unlock() {
        trying = true
        Task {
            if await model.gate.unlock(reason: "Unlock Clusty to talk to your computer.") { model.connectIfReady() }
            trying = false
        }
    }
}

/// Shown when the iPhone has no passcode: Face ID and the Secure Enclave keys need one.
struct PasscodeHint: View {
    var body: some View {
        VStack(spacing: 10) {
            Label("Set a passcode in Settings", systemImage: "lock.trianglebadge.exclamationmark")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.orange)
            Text("Clusty keeps its keys behind Face ID, which needs a passcode. Settings, Face ID & Passcode.")
                .font(.footnote)
                .foregroundStyle(Theme.dim)
                .multilineTextAlignment(.center)
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
            }
            .buttonStyle(.glass)
        }
    }
}

/// A short glass banner on top of every screen. Tap to dismiss.
struct NoticeToast: View {
    var notice: Notice
    var dismiss: () -> Void

    var body: some View {
        Button(action: dismiss) {
            HStack(spacing: 10) {
                Image(systemName: notice.level == "error" ? "exclamationmark.triangle.fill" : "cloud.fill")
                    .foregroundStyle(notice.level == "error" ? .orange : Theme.moon)
                Text(notice.text)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Theme.text)
                    .multilineTextAlignment(.leading)
                    .lineLimit(3)
            }
            .padding(.horizontal, 16).padding(.vertical, 11)
            .frame(maxWidth: 420)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 20))
        .padding(.horizontal, 16)
        .accessibilityLabel(notice.text)
        .accessibilityHint("Dismiss")
        .accessibilityAddTraits(.isStaticText)
    }
}
