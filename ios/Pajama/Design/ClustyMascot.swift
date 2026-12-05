import SwiftUI

/// The Clusty cloud, the same mascot as the app icon (design/clusty). Every mood uses the same
/// frame, so moods can swap without the body jumping.
struct ClustyMascot: View {
    enum Mood: String, CaseIterable {
        case calm, happy, thinking, sleepy, angry, surprised
        var asset: String { "clusty-\(rawValue)" }
    }

    var mood: Mood = .calm
    /// Width and height of the square frame. The cloud fills about 70% of it.
    var size: CGFloat = 120
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var floating = false

    var body: some View {
        Image(mood.asset)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            // A soft sky glow so the white cloud sits in the night instead of on it.
            .background {
                Circle()
                    .fill(Theme.moon.opacity(0.18))
                    .frame(width: size * 0.6, height: size * 0.6)
                    .blur(radius: size * 0.18)
            }
            .offset(y: floating ? -size * 0.03 : size * 0.03)
            .animation(reduceMotion ? nil : .easeInOut(duration: 2.8).repeatForever(autoreverses: true), value: floating)
            .onAppear { if !reduceMotion { floating = true } }
            .accessibilityHidden(true)
    }
}
