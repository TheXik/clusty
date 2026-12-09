import AppKit
import BridgeCore
import SwiftUI

// Clusty, the cloud mascot, shows the bridge state as a mood.
// The PNGs in Resources are 512 px copies of design/clusty (rendered from the hackathon mascot).

enum CloudMood: String, CaseIterable {
    case calm, happy, thinking, sleepy, angry, surprised
    // The rest of the hackathon set (design/clusty/source/emotions.json), for the roaming Clusty's reactions.
    case laughing, excited, love, wink, cool, suspicious, confused, scared, embarrassed, sad, crying,
         disappointed, furious, disgusted

    @MainActor private static var cache: [CloudMood: NSImage] = [:]

    @MainActor var image: NSImage? {
        if let i = Self.cache[self] { return i }
        // A mood without its own image yet falls back to its nearest base mood.
        guard let url = Bundle.module.url(forResource: "clusty-\(rawValue)", withExtension: "png"),
              let i = NSImage(contentsOf: url) else { return self == base ? nil : base.image }
        Self.cache[self] = i
        return i
    }

    /// One of the six original moods, for fallbacks and the glow colour.
    var base: CloudMood {
        switch self {
        case .calm, .happy, .thinking, .sleepy, .angry, .surprised: return self
        case .laughing, .excited, .love, .wink, .cool: return .happy
        case .suspicious, .confused: return .thinking
        case .scared, .embarrassed: return .surprised
        case .sad, .crying, .disappointed: return .sleepy
        case .furious, .disgusted: return .angry
        }
    }

    /// Soft light behind the cloud in the open island.
    var glow: Color {
        switch base {
        case .calm, .surprised: return Palette.blue
        case .happy: return Palette.green
        case .thinking: return Palette.amber
        case .sleepy: return Palette.slate
        default: return Palette.alert
        }
    }
}

/// The hackathon Clusty island palette (Six Cats) plus amber for "busy".
enum Palette {
    static let slate = Color(red: 0x37 / 255, green: 0x47 / 255, blue: 0x50 / 255)
    static let green = Color(red: 0x55 / 255, green: 0xBF / 255, blue: 0x2B / 255)
    static let blue = Color(red: 0x2D / 255, green: 0x7B / 255, blue: 0xD0 / 255)
    static let lightBlue = Color(red: 0x8E / 255, green: 0xC5 / 255, blue: 0xF0 / 255)
    static let muted = Color(red: 0xAE / 255, green: 0xBA / 255, blue: 0xC2 / 255)
    static let alert = Color(red: 0xEF / 255, green: 0x44 / 255, blue: 0x44 / 255)
    static let amber = Color(red: 0xF5 / 255, green: 0xA5 / 255, blue: 0x24 / 255)
    static let card = Color(red: 0x10 / 255, green: 0x17 / 255, blue: 0x1B / 255)
    static let button = Color(red: 0x1C / 255, green: 0x25 / 255, blue: 0x2B / 255)
    static let hairline = Color.white.opacity(0.07)
}

extension BridgeController {
    var mood: CloudMood {
        switch phase {
        case .stopped, .stopping: return .sleepy
        case .starting, .restarting: return .thinking
        case .failed: return .angry
        case .external: return .calm
        case .listening: return clients > 0 ? .happy : .calm
        }
    }

    var moodTitle: String {
        switch phase {
        case .stopped: return "Clusty is asleep"
        case .stopping: return "Going to sleep…"
        case .restarting: return "Restarting…"
        case .starting: return autoRestarting ? "Restarting…" : "Waking up…"
        case .failed: return "Something broke"
        case .listening, .external: return "Clusty is online"
        }
    }

    /// The line under the title: the phone count, or why something is off.
    var moodSubtitle: String {
        switch phase {
        case .failed(let msg): return msg
        case .external(let pid): return "Running in a terminal (pid \(pid))"
        case .restarting(_, let delay):
            return "Trying again in \(delay) s. " + (lastCrashReason ?? "The bridge stopped on its own.")
        case .starting where autoRestarting:
            return lastCrashReason.map { "After: \($0)" } ?? "Trying again"
        default:
            if clients == 1 { return "1 phone connected" }
            return clients > 1 ? "\(clients) phones connected" : "No phone connected"
        }
    }
}

/// Clusty's base mood from real signals (BaseMood in BridgeCore): waiting and finished agents, Claude usage,
/// the phone, the bridge, idle time and the hour. Refreshed once a second by AttentionWatcher.
/// The island and the roaming Clusty both show it.
@MainActor
final class ClustyMood: ObservableObject {
    static let shared = ClustyMood()

    @Published private(set) var base: CloudMood = .calm
    private var failedSince: Date?
    private var usage5h: Double?
    private var usageReadAt = Date.distantPast

    func refresh(now: Date = Date()) {
        let bridge = BridgeController.shared
        var crashing = false
        let state: MoodSignals.Bridge
        switch bridge.phase {
        case .stopped, .stopping:
            state = .stopped
        case .starting:
            state = .starting
        case .restarting:
            state = .starting
            crashing = true
        case .listening, .external:
            state = .running
        case .failed:
            let since = failedSince ?? now
            failedSince = since
            state = .failed(seconds: now.timeIntervalSince(since))
            crashing = true
        }
        if case .failed = bridge.phase {} else { failedSince = nil }
        if now.timeIntervalSince(usageReadAt) >= 30 {
            usageReadAt = now
            usage5h = Self.readUsage(now: now)
        }
        let a = BaseMood.attention(AttentionWatcher.shared.items, nowMs: AttentionTime.ms(now))
        let signals = MoodSignals(
            waitingCount: a.waiting, oldestWaitingAge: a.oldestWaitingAge, recentDone: a.recentDone,
            busy: false, // nothing tells the app yet that an agent is working
            usage5h: usage5h, phoneConnected: bridge.clients > 0, bridge: state,
            crashStreak: crashing ? bridge.crashStreak : 0, idleSeconds: DesktopPresence.shared.idleS,
            hour: Calendar.current.component(.hour, from: now))
        let mood = CloudMood(rawValue: BaseMood.choose(signals).rawValue) ?? .calm
        if mood != base { base = mood }
    }

    /// The highest fresh 5h usage over all accounts in ~/.pajama/usage.
    private static func readUsage(now: Date) -> Double? {
        let dir = PajamaHome.file("usage")
        let names = (try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []
        let snaps = names.filter { $0.hasSuffix(".json") }.compactMap { name -> UsageSnapshot? in
            UsageSnapshot.load(pajamaHome: PajamaHome.path, id: String(name.dropLast(5)))
        }
        return UsageSnapshot.worstFiveHour(snaps, now: now)
    }
}

/// The cloud face. Moods crossfade, and with `floating` it bobs gently (never with Reduce Motion).
struct CloudFace: View {
    let mood: CloudMood
    let size: CGFloat
    /// Draws the image larger than the layout frame, so the body fills small spots. Extras may overflow.
    var zoom: CGFloat = 1
    var floating = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack {
            face.id(mood).transition(.opacity)
        }
        .frame(width: size, height: size)
        .animation(.easeInOut(duration: reduceMotion ? 0.2 : 0.45), value: mood)
        .modifier(FloatEffect(on: floating && !reduceMotion, amplitude: size * 0.035))
        .accessibilityLabel("Clusty looks \(mood.rawValue)")
    }

    @ViewBuilder private var face: some View {
        if let img = mood.image {
            Image(nsImage: img)
                .resizable()
                .interpolation(.high)
                .aspectRatio(contentMode: .fit)
                .scaleEffect(zoom)
        } else {
            Image(systemName: "cloud.fill")
                .resizable()
                .aspectRatio(contentMode: .fit)
                .foregroundStyle(.white)
                .padding(size * 0.2)
        }
    }
}

/// A slow float: up and down over 3.2 s with a slight sway.
struct FloatEffect: ViewModifier {
    let on: Bool
    let amplitude: CGFloat

    func body(content: Content) -> some View {
        if on {
            TimelineView(.animation(minimumInterval: 1.0 / 30)) { ctx in
                let t = ctx.date.timeIntervalSinceReferenceDate
                content
                    .offset(y: CGFloat(sin(t * 2 * .pi / 3.2)) * amplitude)
                    .rotationEffect(.degrees(sin(t * 2 * .pi / 6.4) * 1.5))
            }
        } else {
            content
        }
    }
}

/// A status dot with a soft glow in its own colour.
struct StatusDot: View {
    let indicator: Indicator
    var size: CGFloat = 8

    static func color(_ indicator: Indicator) -> Color {
        switch indicator {
        case .stopped: return Color(white: 0.45)
        case .busy: return Palette.amber
        case .listening: return Palette.green
        case .connected: return Color(red: 0.36, green: 0.62, blue: 0.95)
        case .failed: return Palette.alert
        }
    }

    var body: some View {
        let c = Self.color(indicator)
        Circle()
            .fill(c)
            .frame(width: size, height: size)
            .shadow(color: c.opacity(indicator == .stopped ? 0 : 0.8), radius: 4)
            .animation(.easeInOut(duration: 0.3), value: indicator)
    }
}

/// One usage window: label, a thin meter, the percent and an optional reset time.
struct UsageMeter: View {
    let label: String
    let window: UsageWindow?
    var showReset = false

    var body: some View {
        let pct = window?.pct ?? 0
        HStack(spacing: 10) {
            Text(label)
                .foregroundStyle(Palette.muted)
                .frame(width: 18, alignment: .leading)
            GeometryReader { g in
                ZStack(alignment: .leading) {
                    Capsule().fill(Color.white.opacity(0.09))
                    Capsule()
                        .fill(LinearGradient(colors: [color(pct).opacity(0.75), color(pct)], startPoint: .leading, endPoint: .trailing))
                        .frame(width: max(window == nil ? 0 : 4, g.size.width * min(1, pct / 100)))
                }
            }
            .frame(height: 4)
            Text(window.map { "\(Int($0.pct.rounded()))%" } ?? "-")
                .foregroundStyle(.white)
                .monospacedDigit()
                .frame(width: 36, alignment: .trailing)
            Text(resetText ?? "")
                .foregroundStyle(Palette.muted)
                .monospacedDigit()
                .frame(width: 82, alignment: .trailing)
        }
        .font(.system(size: 11.5, weight: .semibold))
        .frame(height: 16)
    }

    private var resetText: String? {
        guard showReset, let r = window?.resetsAt, r > Date() else { return nil }
        let fmt = DateFormatter()
        fmt.dateFormat = "HH:mm"
        return "resets \(fmt.string(from: r))"
    }

    private func color(_ pct: Double) -> Color {
        if pct >= 90 { return Palette.alert }
        if pct >= 70 { return Palette.amber }
        return Palette.green
    }
}
