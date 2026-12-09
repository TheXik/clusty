import AppKit
import ServiceManagement
import SwiftUI

@main
struct PajamaBridgeApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @StateObject private var bridge = BridgeController.shared

    var body: some Scene {
        Window("Clusty", id: "main") {
            ContentView()
                .environmentObject(bridge)
        }
        .defaultSize(width: 760, height: 600)
        // With the island on, the app opens quietly. The island, the menu or a second launch open the window.
        .defaultLaunchBehavior(IslandController.shared.enabled ? .suppressed : .automatic)
        .restorationBehavior(.disabled)

        MenuBarExtra {
            MenuContent()
                .environmentObject(bridge)
        } label: {
            MenuBarLabel(bridge: bridge)
        }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        DockPolicy.apply()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        BridgeController.shared.appLaunched()
        IslandController.shared.refresh()
        // The attention bubble and desktop.json run whether the island is on or off.
        DesktopPresence.shared.start()
        AttentionWatcher.shared.start()
        // Roaming Clusty (UserDefaults `roam`, on by default).
        RoamerController.shared.start()
        PermissionsWindow.showOnFirstLaunch()
    }

    /// Opening the app again (Finder, Spotlight) shows the full window.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        WindowOpener.show()
        return false
    }

    /// Closing the window keeps the app (and the bridge) running in the menu bar.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// Quitting stops the bridge this app started before the app goes away.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        let bridge = BridgeController.shared
        guard bridge.ownsProcess else { return .terminateNow }
        bridge.stop { NSApp.reply(toApplicationShouldTerminate: true) }
        return .terminateLater
    }
}

/// The menu bar dot. It is always alive, so it also hands the window opener to the island.
struct MenuBarLabel: View {
    @ObservedObject var bridge: BridgeController
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Image(nsImage: StatusIcon.image(for: bridge.indicator))
            .onAppear { WindowOpener.open = { openWindow(id: "main") } }
    }
}

struct MenuContent: View {
    @EnvironmentObject var bridge: BridgeController
    @ObservedObject private var roamer = RoamerController.shared

    var body: some View {
        Text(bridge.statusTitle)
        Divider()
        Button("Open Window") { WindowOpener.show() }
        Button("Permissions…") { PermissionsWindow.show() }
        Button("Start") { bridge.start() }.disabled(!bridge.canStart)
        Button("Stop") { bridge.stop() }.disabled(!bridge.ownsProcess)
        Button("Restart") { bridge.restart() }.disabled(!bridge.ownsProcess)
        Divider()
        Toggle("Clusty flies around", isOn: Binding(get: { roamer.on }, set: { roamer.setEnabled($0) }))
        Divider()
        Button("Quit Clusty") { NSApp.terminate(nil) }
            .keyboardShortcut("q")
    }
}

enum StatusIcon {
    /// A coloured dot (not a template image, so the colour survives in the menu bar).
    /// Blue with a number while devices are connected.
    static func image(for indicator: Indicator) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let color: NSColor
        var label: String?
        switch indicator {
        case .stopped: color = .systemGray
        case .busy: color = .systemOrange
        case .listening: color = .systemGreen
        case .failed: color = .systemRed
        case .connected(let n): color = .systemBlue; label = n > 9 ? "9+" : "\(n)"
        }
        let image = NSImage(size: size, flipped: false) { rect in
            let d: CGFloat = label == nil ? 10 : 16
            let circle = NSRect(x: (rect.width - d) / 2, y: (rect.height - d) / 2, width: d, height: d)
            color.setFill()
            NSBezierPath(ovalIn: circle).fill()
            if let label {
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .bold),
                    .foregroundColor: NSColor.white,
                ]
                let s = NSAttributedString(string: label, attributes: attrs)
                let ts = s.size()
                s.draw(at: NSPoint(x: circle.midX - ts.width / 2, y: circle.midY - ts.height / 2))
            }
            return true
        }
        image.isTemplate = false
        return image
    }
}

enum LoginItem {
    static var isOn: Bool { SMAppService.mainApp.status == .enabled }

    static func set(_ on: Bool) -> String? {
        do {
            if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
            return nil
        } catch {
            return error.localizedDescription
        }
    }
}
