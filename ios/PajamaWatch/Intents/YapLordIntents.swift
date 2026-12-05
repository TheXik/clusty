import AppIntents

/// Opens Yap Lord and starts listening right away (tap the orb to send).
/// Action Button: Settings > Action Button > Shortcut > "Start Assistant". Siri: "Start Assistant in Clusty".
struct StartYapLordIntent: AppIntent {
    static let title: LocalizedStringResource = "Start Assistant"
    static let description = IntentDescription("Opens the assistant on your watch and starts listening.")
    static let supportedModes: IntentModes = .foreground(.immediate)
    /// Opens the mic, so only on an unlocked watch.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @MainActor
    func perform() async throws -> some IntentResult {
        WatchStore.shared.pendingYap = true
        return .result()
    }
}

/// ROUND4: a new Claude tab in the folder used last, on the Mac the watch follows, with that folder's
/// account. Shows the folder for 2 s with Cancel first, so a stray Action button press sends nothing.
/// Action Button (Ultra): Settings > Action Button > Shortcut > "New Claude in last folder".
/// Siri: "New Claude in Clusty". Also suggested in the Smart Stack like every App Shortcut.
struct NewClaudeInLastFolderIntent: AppIntent {
    static let title: LocalizedStringResource = "New Claude in last folder"
    static let description = IntentDescription("Opens a new Claude tab on your computer in the folder you used last.")
    static let supportedModes: IntentModes = .foreground(.immediate)
    /// Opens a tab on the Mac, so only on an unlocked watch.
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @MainActor
    func perform() async throws -> some IntentResult {
        WatchStore.shared.pendingNewClaude = true
        return .result()
    }
}

struct PajamaShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: StartYapLordIntent(),
            phrases: [
                "Start Assistant in \(.applicationName)",
                "Yap with \(.applicationName)",
                "Talk to my Mac with \(.applicationName)",
            ],
            shortTitle: "Assistant",
            systemImageName: "waveform"
        )
        AppShortcut(
            intent: NewClaudeInLastFolderIntent(),
            phrases: [
                "New Claude in \(.applicationName)",
                "Start a new Claude in \(.applicationName)",
                "New Claude in my last folder with \(.applicationName)",
            ],
            shortTitle: "New Claude",
            systemImageName: "plus.bubble"
        )
    }

    static let shortcutTileColor: ShortcutTileColor = .navy
}
