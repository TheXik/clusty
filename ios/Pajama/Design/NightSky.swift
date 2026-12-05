import SwiftUI

/// The night sky behind every screen: a few stars, Clusty floats in front of it.
/// Deterministic star field (no randomness per render), very slow twinkle.
struct NightSky: View {
    var starCount = 46

    var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 15)) { tl in
            Canvas { ctx, size in
                let t = tl.date.timeIntervalSinceReferenceDate
                var rng = SeededRNG(seed: 7)
                for i in 0..<starCount {
                    let x = Double.random(in: 0...1, using: &rng) * size.width
                    let y = pow(Double.random(in: 0...1, using: &rng), 1.6) * size.height * 0.75
                    let r = Double.random(in: 0.5...1.6, using: &rng)
                    let phase = Double.random(in: 0...(2 * .pi), using: &rng)
                    let twinkle = 0.35 + 0.65 * (0.5 + 0.5 * sin(t * 0.6 + phase + Double(i)))
                    let rect = CGRect(x: x - r, y: y - r, width: r * 2, height: r * 2)
                    ctx.fill(Path(ellipseIn: rect), with: .color(.white.opacity(0.55 * twinkle)))
                }
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// Splitmix64, so the star field is the same on every frame.
struct SeededRNG: RandomNumberGenerator {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E3779B97F4A7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }
}

/// Background used on every full screen.
struct NightBackground: View {
    var stars = false
    var body: some View {
        ZStack {
            Theme.bg
            if stars { NightSky() }
        }
        .ignoresSafeArea()
    }
}
