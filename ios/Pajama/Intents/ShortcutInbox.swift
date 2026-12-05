import Foundation
import Observation
import UIKit

/// A Claude shortcut asked for from outside the app's screens: the Home Screen icon menu or an App
/// Shortcut (Siri, Spotlight, Action button). It waits here until Face ID passed and the machine's
/// tree arrived, then AppModel.runPendingShortcut carries it out once.
nonisolated enum ShortcutAction: Equatable, Sendable {
    /// The selected machine's newest recent folder.
    case newClaudeLast
    /// A recent folder of one machine, by ids only (never a path from outside).
    case newClaude(machineId: String, recentId: String)
    case openWaiting
}

@MainActor
@Observable
final class ShortcutInbox {
    static let shared = ShortcutInbox()
    var pending: ShortcutAction?
    /// When `pending` was set. A shortcut that could not run for a minute is dropped with a notice.
    @ObservationIgnored var since = Date.distantPast

    func post(_ a: ShortcutAction) {
        since = Date()
        pending = a
    }
}

/// The Home Screen icon menu (UIApplicationShortcutItems), set at runtime so the subtitle can name the
/// folder. Titles stay fixed so the muscle memory holds.
@MainActor
enum QuickActions {
    static let newClaudeType = "com.lukashellesch.pajama.new-claude-last"
    static let openWaitingType = "com.lukashellesch.pajama.open-waiting"

    static func update(lastFolder: String?, waiting: Int) {
        UIApplication.shared.shortcutItems = [
            UIApplicationShortcutItem(type: openWaitingType, localizedTitle: "Open waiting Claude",
                                      localizedSubtitle: waiting > 0 ? (waiting == 1 ? "1 is waiting" : "\(waiting) are waiting") : nil,
                                      icon: UIApplicationShortcutIcon(systemImageName: "hand.raised.fill")),
            UIApplicationShortcutItem(type: newClaudeType, localizedTitle: "New Claude in last folder",
                                      localizedSubtitle: lastFolder, icon: UIApplicationShortcutIcon(systemImageName: "sparkle")),
        ]
    }

    /// True when the item is one of ours.
    @discardableResult
    static func handle(_ item: UIApplicationShortcutItem) -> Bool {
        switch item.type {
        case newClaudeType: ShortcutInbox.shared.post(.newClaudeLast)
        case openWaitingType: ShortcutInbox.shared.post(.openWaiting)
        default: return false
        }
        return true
    }
}

/// Receives the icon menu taps. SwiftUI has no hook of its own for them, so the app delegate hands
/// this class to every scene it configures.
final class PajamaSceneDelegate: NSObject, UIWindowSceneDelegate {
    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        if let item = connectionOptions.shortcutItem { QuickActions.handle(item) }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem) async -> Bool {
        QuickActions.handle(shortcutItem)
    }
}
