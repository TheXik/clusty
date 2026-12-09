import Foundation

// Clusty's base mood from real signals, so his face says something true (and he is rarely angry).
// The most important signal wins:
//   1. the bridge crashed 3 or more times in a row and is not running: angry (the only angry)
//   2. the bridge failed: confused for the first minute, disappointed after
//   3. the bridge is stopped: sleepy, starting or restarting: thinking
//   4. an agent waits for the user: surprised, scared after 2 minutes, confused with 3 or more waiting
//   5. the user is idle for 90 s or it is late at night (01:00 to 05:59): sleepy
//   6. agents are working: thinking
//   7. an agent finished in the last minute: happy, excited when several did
//   8. Claude 5h usage above 80 %: scared, above 95 %: sad
//   9. a phone is connected: happy, otherwise calm
// Short reactions (a click, a throw) are drawn on top of this by the roaming Clusty.

public enum MoodName: String, CaseIterable, Sendable {
    case calm, happy, excited, thinking, sleepy, surprised, scared, confused, sad, disappointed, angry
}

public struct MoodSignals: Equatable, Sendable {
    public enum Bridge: Equatable, Sendable {
        case stopped
        case starting
        case running
        /// Seconds since it failed.
        case failed(seconds: Double)
    }

    public var waitingCount: Int
    /// Seconds the oldest waiting item has waited.
    public var oldestWaitingAge: Double
    /// Done items from the last 60 s.
    public var recentDone: Int
    public var busy: Bool
    /// Highest 5h usage in percent, nil when unknown.
    public var usage5h: Double?
    public var phoneConnected: Bool
    public var bridge: Bridge
    public var crashStreak: Int
    public var idleSeconds: Double
    /// Local hour, 0 to 23.
    public var hour: Int

    public init(waitingCount: Int = 0, oldestWaitingAge: Double = 0, recentDone: Int = 0, busy: Bool = false,
                usage5h: Double? = nil, phoneConnected: Bool = false, bridge: Bridge = .running, crashStreak: Int = 0,
                idleSeconds: Double = 0, hour: Int = 12) {
        self.waitingCount = waitingCount
        self.oldestWaitingAge = oldestWaitingAge
        self.recentDone = recentDone
        self.busy = busy
        self.usage5h = usage5h
        self.phoneConnected = phoneConnected
        self.bridge = bridge
        self.crashStreak = crashStreak
        self.idleSeconds = idleSeconds
        self.hour = hour
    }
}

public enum BaseMood {
    public static let idleAfter: Double = 90
    public static let waitingScaredAfter: Double = 120
    public static let failedConfusedFor: Double = 60
    public static let recentDoneWindow: Double = 60

    public static func isLate(hour: Int) -> Bool {
        (1..<6).contains(hour)
    }

    public static func choose(_ s: MoodSignals) -> MoodName {
        if s.crashStreak >= 3, s.bridge != .running { return .angry }
        switch s.bridge {
        case .failed(let seconds): return seconds < failedConfusedFor ? .confused : .disappointed
        case .stopped: return .sleepy
        case .starting: return .thinking
        case .running: break
        }
        if s.waitingCount >= 3 { return .confused }
        if s.waitingCount > 0 { return s.oldestWaitingAge > waitingScaredAfter ? .scared : .surprised }
        if s.idleSeconds >= idleAfter || isLate(hour: s.hour) { return .sleepy }
        if s.busy { return .thinking }
        if s.recentDone >= 2 { return .excited }
        if s.recentDone == 1 { return .happy }
        if let u = s.usage5h {
            if u > 95 { return .sad }
            if u > 80 { return .scared }
        }
        return s.phoneConnected ? .happy : .calm
    }

    /// Counts from the attention items: how many wait, how long the oldest has waited (seconds),
    /// and how many finished within the last minute. `nowMs` and `since` are epoch milliseconds.
    public static func attention(_ items: [AttentionItem], nowMs: Double)
        -> (waiting: Int, oldestWaitingAge: Double, recentDone: Int) {
        let waiting = items.filter { $0.kind == .waiting }
        let oldest = waiting.map(\.since).min().map { max(0, (nowMs - $0) / 1000) } ?? 0
        let done = items.filter { $0.kind == .done && nowMs - $0.since <= recentDoneWindow * 1000 }.count
        return (waiting.count, oldest, done)
    }
}

extension UsageSnapshot {
    /// The highest 5h usage among the accounts, in percent. A window that already reset, or a file older than
    /// `staleAfter`, does not count. Nil when nothing counts.
    public static func worstFiveHour(_ snapshots: [UsageSnapshot], now: Date, staleAfter: TimeInterval = 6 * 3600) -> Double? {
        snapshots.compactMap { s -> Double? in
            guard let f = s.fiveHour else { return nil }
            if let r = f.resetsAt, r <= now { return nil }
            if let u = s.updatedAt, now.timeIntervalSince(u) > staleAfter { return nil }
            return f.pct
        }.max()
    }
}
