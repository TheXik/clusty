import SwiftUI

/// Same night-sky palette as the phone app (ios/Pajama/Design/Theme.swift), watch-sized.
enum WatchTheme {
    static let bg = Color(red: 0.035, green: 0.039, blue: 0.055)
    static let surface = Color(red: 0.075, green: 0.082, blue: 0.11)
    static let surfaceHi = Color(red: 0.11, green: 0.12, blue: 0.16)
    static let text = Color(red: 0.92, green: 0.93, blue: 0.96)
    static let dim = Color(red: 0.56, green: 0.59, blue: 0.68)
    /// Moonlight, the accent.
    static let moon = Color(red: 0.98, green: 0.89, blue: 0.62)
    static let approve = Color(red: 0.35, green: 0.85, blue: 0.55)
    static let deny = Color(red: 1.0, green: 0.42, blue: 0.45)
    /// Claude shortcuts (ROUND4): Claude's own clay orange, so New/Start read as "Claude" at a glance.
    static let claude = Color(red: 0.85, green: 0.47, blue: 0.34)

    static func mono(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}

/// Status strings from the bridge: `working|idle|done|waiting|error`.
enum WatchStatus {
    static func color(_ s: String?) -> Color {
        switch s {
        case "working": Color(red: 0.38, green: 0.68, blue: 1.0)
        case "done": Color(red: 0.35, green: 0.85, blue: 0.55)
        case "waiting": Color(red: 1.0, green: 0.72, blue: 0.25)
        case "error": Color(red: 1.0, green: 0.42, blue: 0.45)
        case "idle": WatchTheme.dim
        default: WatchTheme.dim.opacity(0.5)
        }
    }

    static func symbol(_ s: String?) -> String {
        switch s {
        case "working": "sparkle"
        case "done": "checkmark"
        case "waiting": "hand.raised.fill"
        case "error": "exclamationmark.triangle.fill"
        case "idle": "moon.zzz"
        default: "terminal"
        }
    }

    /// Lower sorts first: what needs Lukáš goes on top.
    static func rank(_ s: String?) -> Int { WatchCopy.rank(s) }

    /// The status in plain words ("Needs you", "Working"). nil = no agent runs there.
    static func label(_ s: String?) -> String? { WatchCopy.status(s) }
}

extension Color {
    /// `#rrggbb` (the bridge always sends sRGB hex). Gray when unparsable.
    init(watchHex hex: String) {
        var h = hex.trimmingCharacters(in: .whitespaces)
        if h.hasPrefix("#") { h.removeFirst() }
        guard h.count == 6, let v = UInt32(h, radix: 16) else {
            self = WatchTheme.dim
            return
        }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

/// "just now", "3 min ago", "2 h ago".
func watchAge(_ date: Date, now: Date = Date()) -> String {
    let s = max(0, now.timeIntervalSince(date))
    if s < 60 { return "just now" }
    if s < 3600 { return "\(Int(s / 60)) min ago" }
    if s < 86_400 { return "\(Int(s / 3600)) h ago" }
    return "\(Int(s / 86_400)) d ago"
}
