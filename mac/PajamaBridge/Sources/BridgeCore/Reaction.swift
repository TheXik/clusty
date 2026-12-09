import Foundation

// Clusty's feelings, like the hackathon cloud (electron/emotion.js): a base mood that comes from the bridge,
// and short reactions on top that last a few seconds (a tap, a throw, a phone that connects).
// Generic over the mood type, so it needs no AppKit. Times are seconds on any monotonic clock.

public struct MoodReaction<Mood: Equatable>: Equatable {
    public static var shortest: Double { 0.2 }
    public static var longest: Double { 600 }

    public private(set) var mood: Mood?
    public private(set) var until: Double = 0

    public init() {}

    /// Shows `mood` for `seconds` (kept between 0.2 s and 10 min), replacing any reaction before it.
    public mutating func react(_ mood: Mood, seconds: Double, now: Double) {
        self.mood = mood
        until = now + min(max(seconds, Self.shortest), Self.longest)
    }

    public mutating func clear() {
        mood = nil
        until = 0
    }

    /// The reaction while it lasts, nil after.
    public func active(now: Double) -> Mood? {
        guard let mood, now < until else { return nil }
        return mood
    }

    /// The reaction while it lasts, otherwise the base mood.
    public func current(base: Mood, now: Double) -> Mood {
        active(now: now) ?? base
    }
}

/// Counts quick taps: how many landed within `window` seconds, this one included.
public struct TapCounter: Equatable {
    public let window: Double
    public private(set) var taps: [Double] = []

    public init(window: Double = 1.2) {
        self.window = window
    }

    public mutating func tap(at now: Double) -> Int {
        taps = taps.filter { now - $0 < window } + [now]
        return taps.count
    }

    public mutating func reset() {
        taps = []
    }
}

/// Small timing rules for the roaming Clusty.
public enum RoamTiming {
    /// No pointer movement for this long and Clusty dozes off.
    public static let dozeAfter: Double = 90
    /// He stays where he was put for this long before he roams again.
    public static let placedPause: Double = 8

    public static func dozes(lastMove: Double, now: Double, after: Double = dozeAfter) -> Bool {
        now - lastMove >= after
    }

    /// The rest after a walk: mostly 3 to 10 s, sometimes a long one of 14 to 20 s.
    public static func rest<R: RandomNumberGenerator>(using rng: inout R) -> Double {
        Double.random(in: 0...1, using: &rng) < 0.15
            ? Double.random(in: 14...20, using: &rng)
            : Double.random(in: 3...10, using: &rng)
    }
}
