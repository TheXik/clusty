import ActivityKit
import SwiftUI
import WidgetKit

@main
struct PajamaWidgets: WidgetBundle {
    var body: some Widget { PajamaLiveActivity() }
}

/// Brand tokens (design/BRAND.md). The extension does not link the app's Theme.swift.
private enum Brand {
    static let bg = Color(red: 0.035, green: 0.039, blue: 0.055)
    static let text = Color(red: 0.92, green: 0.93, blue: 0.96)
    static let dim = Color(red: 0.56, green: 0.59, blue: 0.68)
    static let moon = Color(red: 0.98, green: 0.89, blue: 0.62)
    static let working = Color(red: 0.38, green: 0.68, blue: 1.0)
    static let waiting = Color(red: 1.0, green: 0.72, blue: 0.25)
    static let done = Color(red: 0.35, green: 0.85, blue: 0.55)

    static func mono(_ size: CGFloat, weight: Font.Weight = .medium) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}

private enum Status: CaseIterable {
    case waiting, working, done

    var label: String {
        switch self {
        case .waiting: "needs you"
        case .working: "working"
        case .done: "done"
        }
    }

    var symbol: String {
        switch self {
        case .waiting: "hand.raised.fill"
        case .working: "sparkle"
        case .done: "checkmark"
        }
    }

    var color: Color {
        switch self {
        case .waiting: Brand.waiting
        case .working: Brand.working
        case .done: Brand.done
        }
    }

    func count(_ s: PajamaActivityAttributes.ContentState) -> Int {
        switch self {
        case .waiting: s.waiting
        case .working: s.working
        case .done: s.done
        }
    }
}

private extension PajamaActivityAttributes.ContentState {
    /// One calm line. `waiting` is the only thing allowed to pull attention.
    var headline: String {
        if waiting > 0 { return waiting == 1 ? "A terminal needs you" : "\(waiting) terminals need you" }
        if working > 0 { return working == 1 ? "Claude is on it" : "\(working) Claudes on it" }
        if done > 0 { return "Everyone finished" }
        return "Suspiciously quiet"
    }
}

struct PajamaLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: PajamaActivityAttributes.self) { context in
            LockScreenView(macName: context.attributes.macName, state: context.state, stale: context.isStale)
                .activityBackgroundTint(Brand.bg)
                .activitySystemActionForegroundColor(Brand.moon)
        } dynamicIsland: { context in
            let s = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(context.attributes.macName, systemImage: "moon.fill")
                        .font(Brand.mono(13))
                        .foregroundStyle(Brand.moon)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if context.isStale {
                        Text("stale").font(Brand.mono(12)).foregroundStyle(Brand.dim)
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(s.headline).font(.subheadline.weight(.semibold)).foregroundStyle(Brand.text)
                        Counts(state: s)
                    }
                }
            } compactLeading: {
                Image(systemName: "moon.fill").foregroundStyle(Brand.moon)
            } compactTrailing: {
                CompactCount(state: s)
            } minimal: {
                CompactCount(state: s)
            }
            .keylineTint(s.waiting > 0 ? Brand.waiting : Brand.moon)
        }
    }
}

private struct LockScreenView: View {
    let macName: String
    let state: PajamaActivityAttributes.ContentState
    let stale: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "moon.fill").foregroundStyle(Brand.moon)
                Text(state.headline).font(.headline).foregroundStyle(Brand.text)
                Spacer(minLength: 8)
                Text(stale ? "\(macName) · stale" : macName)
                    .font(Brand.mono(12))
                    .foregroundStyle(Brand.dim)
                    .lineLimit(1)
            }
            Counts(state: state)
        }
        .padding(16)
    }
}

/// Three status chips, BRAND.md style: color at 100 % for symbol and label, 12 % fill.
private struct Counts: View {
    let state: PajamaActivityAttributes.ContentState

    var body: some View {
        HStack(spacing: 8) {
            ForEach(Status.allCases, id: \.self) { st in
                let n = st.count(state)
                HStack(spacing: 5) {
                    Image(systemName: st.symbol).font(.caption.weight(.bold))
                    Text("\(n)").font(Brand.mono(15, weight: .semibold)).monospacedDigit()
                    Text(st.label).font(Brand.mono(12)).lineLimit(1)
                }
                .foregroundStyle(n > 0 ? st.color : Brand.dim)
                .padding(.horizontal, 10).padding(.vertical, 6)
                .frame(maxWidth: .infinity)
                .background((n > 0 ? st.color : Brand.dim).opacity(0.12), in: .capsule)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(n) \(st.label)")
            }
        }
    }
}

/// Waiting first (orange), else working (blue), else done (green).
private struct CompactCount: View {
    let state: PajamaActivityAttributes.ContentState

    var body: some View {
        let st = Status.allCases.first { $0.count(state) > 0 } ?? .done
        HStack(spacing: 3) {
            Image(systemName: st.symbol).font(.caption2.weight(.bold))
            Text("\(st.count(state))").font(Brand.mono(13, weight: .semibold)).monospacedDigit()
        }
        .foregroundStyle(st.count(state) > 0 ? st.color : Brand.dim)
        .accessibilityLabel("\(st.count(state)) \(st.label)")
    }
}
