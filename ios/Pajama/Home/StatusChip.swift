import SwiftUI

struct StatusChip: View {
    var status: ClaudeStatus
    var compact = false
    @State private var pulse = false

    var body: some View {
        HStack(spacing: 5) {
            ZStack {
                if status == .working || status == .waiting {
                    Circle()
                        .fill(status.color.opacity(0.45))
                        .frame(width: 7, height: 7)
                        .scaleEffect(pulse ? 2.2 : 1)
                        .opacity(pulse ? 0 : 1)
                        .animation(.easeOut(duration: 1.3).repeatForever(autoreverses: false), value: pulse)
                }
                Circle().fill(status.color).frame(width: 7, height: 7)
            }
            if !compact {
                Text(status.label)
                    .font(Theme.mono(11, weight: .semibold))
                    .foregroundStyle(status.color)
            }
        }
        .padding(.horizontal, compact ? 6 : 9)
        .padding(.vertical, 5)
        .background(status.color.opacity(0.13), in: .capsule)
        .overlay(Capsule().stroke(status.color.opacity(0.25), lineWidth: 0.5))
        .onAppear { pulse = true }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Claude \(status.label)")
    }
}

/// Connection indicator for the toolbar.
struct ConnectionPill: View {
    var name: String
    var state: ConnectionState

    var color: Color {
        switch state {
        case .online: ClaudeStatus.done.color
        case .connecting, .authenticating: ClaudeStatus.waiting.color
        case .offline, .rejected: Color.red
        case .idle: Theme.dim
        }
    }

    var body: some View {
        HStack(spacing: 7) {
            Circle().fill(color).frame(width: 7, height: 7)
                .shadow(color: color.opacity(0.8), radius: state.isOnline ? 4 : 0)
            Text(name)
                .font(Theme.mono(13, weight: .semibold))
                .foregroundStyle(Theme.text)
                .lineLimit(1)
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(name), \(state.label)")
    }
}
