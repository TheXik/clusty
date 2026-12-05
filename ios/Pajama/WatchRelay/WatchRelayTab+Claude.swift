import Foundation

// ROUND4 recents: the folder and account of a tab's Claude pane, for the recent folders the relay
// derives from the tree. Witnesses for `WatchRelayTab` (the conformance is in App/WatchConformances.swift).
// Same pane as `watchSessionId` and `watchStatus`: `watchClaudeSession`.
nonisolated extension TermTab {
    /// nil when the tab runs no Claude (bridge-verified `kind`), so a plain shell's folder never becomes a recent.
    var watchClaudeCwd: String? { watchClaudeSession?.cwd }
    var watchClaudeAccountId: String? { watchClaudeSession?.account?.id }
    var watchClaudeAccountLabel: String? { watchClaudeSession?.account?.label }
}
