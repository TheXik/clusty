import AppIntents
import Foundation

/// A recent Claude folder as Siri, Spotlight, Shortcuts and the Action button see it. The id carries
/// the machine and the recent's own id, never a path: the app resolves it against its own list.
nonisolated struct ClaudeFolderEntity: AppEntity, Identifiable, Sendable {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = TypeDisplayRepresentation(name: "Claude folder")
    static let defaultQuery = ClaudeFolderQuery()

    /// "<machineId>:<recentId>"
    var id: String
    var name: String
    var subtitle: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: "\(subtitle)", image: .init(systemName: "folder.fill"))
    }

    var machineId: String { String(id.split(separator: ":", maxSplits: 1).first ?? "") }
    var recentId: String { String(id.split(separator: ":", maxSplits: 1).last ?? "") }

    /// Every machine's recents, newest first across machines.
    static func all(_ book: ClaudeRecentsBook = ClaudeRecents.load()) -> [ClaudeFolderEntity] {
        let several = book.machines.count > 1
        return book.machines.flatMap { mid, m in
            // "New Claude" starts Claude: Codex and Gemini recents (ROUND8) are not Claude folders.
            ClaudeRecents.claudeOnly(m.items).map { r in
                let bits = [r.accountLabel, several ? m.name : nil, ClaudeRecents.abbreviate(r.cwd)].compactMap { $0 }
                return (r.at, ClaudeFolderEntity(id: "\(mid):\(r.id)", name: r.folderName, subtitle: bits.joined(separator: " · ")))
            }
        }
        .sorted { $0.0 > $1.0 }
        .map(\.1)
    }
}

nonisolated struct ClaudeFolderQuery: EntityQuery, EntityStringQuery {
    func entities(for identifiers: [ClaudeFolderEntity.ID]) async throws -> [ClaudeFolderEntity] {
        let all = ClaudeFolderEntity.all()
        return identifiers.compactMap { id in all.first { $0.id == id } }
    }

    func entities(matching string: String) async throws -> [ClaudeFolderEntity] {
        let q = string.lowercased()
        return ClaudeFolderEntity.all().filter { $0.name.lowercased().contains(q) || $0.subtitle.lowercased().contains(q) }
    }

    func suggestedEntities() async throws -> [ClaudeFolderEntity] { ClaudeFolderEntity.all() }
}

/// "New Claude in <folder>": a new tab on that folder's machine, Claude starting in it, opened on the
/// phone. Without a folder it uses the newest one (the Action button and Control Center case).
struct NewClaudeIntent: AppIntent {
    static let title: LocalizedStringResource = "New Claude"
    static let description = IntentDescription("Opens a new tab on your computer with Claude Code in a recent folder, then shows it here.")
    static let openAppWhenRun = true
    /// Folder names and paths stay behind the lock screen (Siri, Spotlight and Shortcuts suggestions too).
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Folder", description: "A folder Claude ran in lately. Leave empty for the last one.")
    var folder: ClaudeFolderEntity?

    static var parameterSummary: some ParameterSummary {
        Summary("New Claude in \(\.$folder)")
    }

    init() {}
    init(folder: ClaudeFolderEntity?) { self.folder = folder }

    func perform() async throws -> some IntentResult {
        let action: ShortcutAction = folder.map { .newClaude(machineId: $0.machineId, recentId: $0.recentId) } ?? .newClaudeLast
        await MainActor.run { ShortcutInbox.shared.post(action) }
        return .result()
    }
}

/// Opens the Claude tab that waits for an answer the longest.
struct OpenWaitingClaudeIntent: AppIntent {
    static let title: LocalizedStringResource = "Open Waiting Claude"
    static let description = IntentDescription("Opens the Claude tab that is waiting for your answer.")
    static let openAppWhenRun = true
    /// Folder names and paths stay behind the lock screen (Siri, Spotlight and Shortcuts suggestions too).
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    func perform() async throws -> some IntentResult {
        await MainActor.run { ShortcutInbox.shared.post(.openWaiting) }
        return .result()
    }
}

struct PajamaShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: NewClaudeIntent(), phrases: [
            "New Claude in \(\.$folder) with \(.applicationName)",
            "Start Claude in \(\.$folder) with \(.applicationName)",
            "New Claude with \(.applicationName)",
            "New \(.applicationName) Claude",
        ], shortTitle: "New Claude", systemImageName: "sparkle")
        AppShortcut(intent: OpenWaitingClaudeIntent(), phrases: [
            "Open waiting Claude in \(.applicationName)",
            "What does Claude need in \(.applicationName)",
        ], shortTitle: "Waiting Claude", systemImageName: "hand.raised.fill")
    }

    static let shortcutTileColor: ShortcutTileColor = .navy
}
