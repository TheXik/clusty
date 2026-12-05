import AppKit
import CoreGraphics
import CoreServices
import SwiftUI

/// The two macOS permissions the bridge needs. The bridge runs as a child of this app, so macOS asks on
/// behalf of "Clusty" and the grants belong to the app.
enum Permissions {
    static let itermBundleId = "com.googlecode.iterm2"

    enum Automation: Equatable {
        case granted, denied, notAsked, itermNotRunning, unknown(OSStatus)
    }

    /// Apple Events to iTerm2. `ask` shows the macOS prompt when it was never answered (blocks, call off the main thread).
    static func automation(ask: Bool) -> Automation {
        var target = AEAddressDesc()
        let made: OSErr = itermBundleId.withCString { ptr in
            AECreateDesc(DescType(typeApplicationBundleID), ptr, itermBundleId.utf8.count, &target)
        }
        guard made == noErr else { return .unknown(OSStatus(made)) }
        defer { AEDisposeDesc(&target) }
        let r = AEDeterminePermissionToAutomateTarget(&target, AEEventClass(typeWildCard), AEEventID(typeWildCard), ask)
        switch r {
        case noErr: return .granted
        case OSStatus(errAEEventNotPermitted): return .denied
        case OSStatus(errAEEventWouldRequireUserConsent): return .notAsked
        case OSStatus(procNotFound): return .itermNotRunning
        default: return .unknown(r)
        }
    }

    /// Screen Recording, for the phone's Face ID gated screenshot.
    static var screenRecording: Bool { CGPreflightScreenCaptureAccess() }

    static func openSettings(_ pane: String) {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)") {
            NSWorkspace.shared.open(url)
        }
    }
}

/// A plain window with the permissions screen. Shown once on first launch and from Settings.
@MainActor
enum PermissionsWindow {
    private static var window: NSWindow?
    static let seenKey = "permissionsSeen"

    static func showOnFirstLaunch() {
        guard !UserDefaults.standard.bool(forKey: seenKey) else { return }
        show()
    }

    static func show() {
        UserDefaults.standard.set(true, forKey: seenKey)
        if let w = window {
            w.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 420),
                         styleMask: [.titled, .closable], backing: .buffered, defer: false)
        w.title = "Clusty permissions"
        w.isReleasedWhenClosed = false
        w.contentView = NSHostingView(rootView: PermissionsView(close: { w.close() }))
        w.center()
        window = w
        w.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }
}

struct PermissionsView: View {
    let close: () -> Void
    @State private var automation: Permissions.Automation = .unknown(0)
    @State private var screen = Permissions.screenRecording
    @State private var asking = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("Clusty needs two permissions").font(.title2.bold())
            Text("The bridge runs inside Clusty, so macOS asks for \"Clusty\". Nothing leaves this Mac without your paired phone.")
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            row(title: "Automation: iTerm2",
                why: "Lets your phone see and control your iTerm2 tabs. Skip it if you do not use iTerm2.",
                state: automationText, ok: automation == .granted,
                ask: automation == .notAsked ? { askAutomation() } : nil,
                pane: "Privacy_Automation")

            row(title: "Screen Recording",
                why: "Only for the screenshot your phone asks for with Face ID. Skip it if you never use that.",
                state: screen ? "Allowed" : "Not allowed", ok: screen,
                ask: screen ? nil : { _ = CGRequestScreenCaptureAccess(); refresh() },
                pane: "Privacy_ScreenCapture")

            Text("After a change in System Settings, macOS may want Clusty restarted before it counts.")
                .font(.caption).foregroundStyle(.secondary)
            HStack {
                Button("Check again") { refresh() }
                Spacer()
                Button("Done") { close() }.keyboardShortcut(.defaultAction)
            }
        }
        .padding(22)
        .frame(width: 560)
        .onAppear { refresh() }
    }

    private var automationText: String {
        switch automation {
        case .granted: return "Allowed"
        case .denied: return "Denied: turn on Clusty under iTerm in System Settings"
        case .notAsked: return "Not asked yet"
        case .itermNotRunning: return "Open iTerm2 once to check"
        case .unknown(let s): return s == 0 ? "Checking…" : "Unknown (\(s))"
        }
    }

    private func row(title: String, why: String, state: String, ok: Bool, ask: (() -> Void)?, pane: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: ok ? "checkmark.circle.fill" : "exclamationmark.circle")
                .foregroundStyle(ok ? .green : .orange)
                .font(.title2)
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.headline)
                Text(why).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Text(state).font(.callout.weight(.medium))
                HStack {
                    if let ask { Button("Ask now", action: ask).disabled(asking) }
                    Button("Open System Settings") { Permissions.openSettings(pane) }
                }
            }
        }
    }

    private func refresh() {
        screen = Permissions.screenRecording
        Task.detached {
            let a = Permissions.automation(ask: false)
            await MainActor.run { automation = a }
        }
    }

    private func askAutomation() {
        asking = true
        Task.detached {
            let a = Permissions.automation(ask: true)
            await MainActor.run { automation = a; asking = false }
        }
    }
}
