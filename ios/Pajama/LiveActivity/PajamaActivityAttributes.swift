import ActivityKit
import Foundation

/// The Live Activity shared by the app and PajamaWidgets. The bridge pushes
/// `{aps:{event:"update", "content-state":{working, waiting, done}}}` (PLAN "Push"), so ContentState
/// must stay exactly these three Ints with these names.
nonisolated struct PajamaActivityAttributes: ActivityAttributes {
    nonisolated struct ContentState: Codable, Hashable, Sendable {
        /// Claude Code sessions per status, counted like the bridge's `countStatuses`.
        var working: Int
        var waiting: Int
        var done: Int

        static let zero = ContentState(working: 0, waiting: 0, done: 0)
    }

    /// Short Mac name, fixed for the activity's lifetime. Never a tab title (program-settable).
    var macName: String
}
