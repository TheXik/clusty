import Foundation

// The watch relay reads the tree through these small protocols (see WatchRelay/README.md).
nonisolated extension TabGroup: WatchRelayGroup {}

nonisolated extension TermTab: WatchRelayTab {
    /// The pane that runs Claude: the bridge-verified `kind == "claude"` session with the most urgent
    /// status. Older bridges without `kind` fall back to "has a Claude status". Never just the first pane,
    /// so a watch "yes" or ctrl-c in a split tab can't reach a shell pane.
    var watchClaudeSession: TermSession? {
        sessions.filter { $0.kind.map { $0 == "claude" } ?? ($0.claude?.status != nil) }
            .max { ($0.claude?.status?.priority ?? 0) < ($1.claude?.status?.priority ?? 0) }
    }

    var watchSessionId: String? { watchClaudeSession?.id ?? primary?.id }
    /// From the Claude session only. No Claude session: nil, and the watch offers no quick replies.
    var watchStatus: String? { watchClaudeSession?.claude?.status?.rawValue }
    var watchDetail: String? { watchClaudeSession?.claude?.detail }
    /// Same badge as the iPhone tab row: the first pane that runs ssh to a machine the bridge knows.
    var watchRemoteMachine: String? { sessions.compactMap(\.remoteMachine).first }
    /// Same badge as the iPhone tab row (ROUND8 B).
    var watchAgent: String? { agentSession.flatMap { s in s.agentProvider.map { AgentProvider.badgeText($0, model: s.model) } } }
}
