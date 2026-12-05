import SwiftUI
import UIKit

enum Theme {
    // Deep night blue-black, not pure black, so glass has something to refract.
    static let bg = Color(red: 0.035, green: 0.039, blue: 0.055)
    static let surface = Color(red: 0.075, green: 0.082, blue: 0.11)
    static let surfaceHi = Color(red: 0.11, green: 0.12, blue: 0.16)
    static let hairline = Color.white.opacity(0.08)
    static let text = Color(red: 0.92, green: 0.93, blue: 0.96)
    static let dim = Color(red: 0.56, green: 0.59, blue: 0.68)
    /// The accent: the sky blue of the Clusty icon, lifted a little so it reads on the night background.
    /// (Still named `moon` from the Pajama days, it is used everywhere.)
    static let moon = Color(red: 0.553, green: 0.765, blue: 0.980)

    static let terminalBG = UIColor(red: 0.035, green: 0.039, blue: 0.055, alpha: 1)
    static let terminalFG = UIColor(red: 0.86, green: 0.88, blue: 0.92, alpha: 1)

    static func mono(_ size: CGFloat, weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }

    /// iTerm2-ish tab colors offered when creating or recoloring a group.
    static let groupPalette: [(name: String, hex: String)] = [
        ("Red", "#ff5f57"), ("Orange", "#ff9f0a"), ("Yellow", "#ffd60a"), ("Green", "#32d74b"),
        ("Mint", "#63e6be"), ("Teal", "#40c8e0"), ("Blue", "#0a84ff"), ("Indigo", "#5e5ce6"),
        ("Purple", "#bf5af2"), ("Pink", "#ff375f"), ("Brown", "#ac8e68"), ("Gray", "#8e8e93"),
    ]
}

extension ClaudeStatus {
    var color: Color {
        switch self {
        case .working: Color(red: 0.38, green: 0.68, blue: 1.0)
        case .idle: Color(red: 0.56, green: 0.59, blue: 0.68)
        case .done: Color(red: 0.35, green: 0.85, blue: 0.55)
        case .waiting: Color(red: 1.0, green: 0.72, blue: 0.25)
        case .error: Color(red: 1.0, green: 0.42, blue: 0.45)
        }
    }

    var label: String {
        switch self {
        case .working: "working"
        case .idle: "idle"
        case .done: "done"
        case .waiting: "needs you"
        case .error: "error"
        }
    }

    var symbol: String {
        switch self {
        case .working: "sparkle"
        case .idle: "moon.zzz"
        case .done: "checkmark"
        case .waiting: "hand.raised.fill"
        case .error: "exclamationmark.triangle.fill"
        }
    }
}

extension Color {
    /// Parses `#RRGGBB`, `RRGGBB`, `#RGB` or `rgb(r,g,b)`. Falls back to gray.
    init(hex: String) {
        let s = hex.trimmingCharacters(in: .whitespaces).lowercased()
        if s.hasPrefix("rgb") {
            let nums = s.split(whereSeparator: { !$0.isNumber && $0 != "." }).compactMap { Double($0) }
            if nums.count >= 3 {
                let scale = nums.prefix(3).allSatisfy { $0 <= 1 } ? 1.0 : 255.0
                self.init(red: nums[0] / scale, green: nums[1] / scale, blue: nums[2] / scale)
                return
            }
        }
        var h = s.hasPrefix("#") ? String(s.dropFirst()) : s
        if h.count == 3 { h = h.map { "\($0)\($0)" }.joined() }
        guard h.count >= 6, let v = UInt32(h.prefix(6), radix: 16) else {
            self = Color(red: 0.56, green: 0.56, blue: 0.58)
            return
        }
        self.init(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}

extension String {
    /// `/Users/x/code/foo` becomes `~/code/foo`.
    var abbreviatedPath: String {
        let parts = split(separator: "/", omittingEmptySubsequences: false)
        if parts.count >= 3, parts[1] == "Users" {
            return "~" + (parts.count > 3 ? "/" + parts[3...].joined(separator: "/") : "")
        }
        return self
    }
}

/// Glass card used for bars and chips. Liquid Glass on iOS 26.
struct GlassCapsule: ViewModifier {
    var tint: Color? = nil
    var interactive = false
    func body(content: Content) -> some View {
        content.glassEffect(interactive ? .regular.tint(tint).interactive() : .regular.tint(tint), in: .capsule)
    }
}

extension View {
    func glassCapsule(tint: Color? = nil, interactive: Bool = false) -> some View {
        modifier(GlassCapsule(tint: tint, interactive: interactive))
    }
}
