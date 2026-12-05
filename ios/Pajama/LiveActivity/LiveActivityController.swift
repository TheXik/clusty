import ActivityKit
import Foundation

/// Runs the one Pajama Live Activity. Starts it (foreground only, ActivityKit's rule) as soon as a
/// Claude session is working or waiting, updates it locally from every tree while the app runs, and
/// hands its push token to the bridge (`push.register kind "liveactivity"`) so the bridge keeps the
/// counts fresh while the app is suspended. Ends only on unpair, or when the system ends it.
final class LiveActivityController {
    /// Called with the hex push token whenever ActivityKit issues a new one.
    var onToken: ((String) -> Void)?
    /// The newest push token, resent by the app after every reconnect.
    private(set) var token: String?

    private var activity: Activity<PajamaActivityAttributes>?
    private var tokenTask: Task<Void, Never>?
    private var last: PajamaActivityAttributes.ContentState?

    /// Same rule as the bridge's `countStatuses`: every session's Claude status (null unless verified Claude).
    static func counts(_ tree: Tree) -> PajamaActivityAttributes.ContentState {
        var c = PajamaActivityAttributes.ContentState.zero
        for s in tree.tabs.flatMap(\.sessions) where s.kind == "claude" {
            switch s.claude?.status {
            case .working: c.working += 1
            case .waiting: c.waiting += 1
            case .done: c.done += 1
            default: break
            }
        }
        return c
    }

    func update(tree: Tree, macName: String) {
        let c = Self.counts(tree)
        adoptExisting()
        if let activity, activity.activityState == .active || activity.activityState == .stale {
            guard c != last else { return }
            last = c
            let id = activity.id
            // Activity is not Sendable: look it up again off the main actor by id.
            Task.detached {
                for a in Activity<PajamaActivityAttributes>.activities where a.id == id {
                    await a.update(ActivityContent(state: c, staleDate: nil))
                }
            }
            return
        }
        // Nothing worth a lock-screen card yet.
        guard c.working + c.waiting > 0, ActivityAuthorizationInfo().areActivitiesEnabled else { return }
        do {
            let a = try Activity.request(attributes: PajamaActivityAttributes(macName: macName),
                                         content: ActivityContent(state: c, staleDate: nil),
                                         pushType: .token)
            last = c
            watch(a)
        } catch {
            // Live Activities off for Pajama, or the system limit. Alerts still work.
        }
    }

    func end() {
        tokenTask?.cancel()
        tokenTask = nil
        token = nil
        last = nil
        activity = nil
        Task.detached {
            for a in Activity<PajamaActivityAttributes>.activities { await a.end(nil, dismissalPolicy: .immediate) }
        }
    }

    /// After a relaunch the activity the last run started is still on the lock screen.
    private func adoptExisting() {
        if let activity, activity.activityState != .ended, activity.activityState != .dismissed { return }
        activity = nil
        guard let a = Activity<PajamaActivityAttributes>.activities.first(where: { $0.activityState == .active || $0.activityState == .stale })
        else { return }
        watch(a)
    }

    private func watch(_ a: Activity<PajamaActivityAttributes>) {
        activity = a
        tokenTask?.cancel()
        tokenTask = Task { [weak self] in
            for await data in a.pushTokenUpdates {
                let hex = data.map { String(format: "%02x", $0) }.joined()
                self?.token = hex
                self?.onToken?(hex)
            }
        }
    }
}
