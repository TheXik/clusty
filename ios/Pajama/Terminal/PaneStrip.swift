import SwiftUI

/// One chip per pane of the tab, shown only when the tab is split. Tap switches, long press renames.
/// The open pane's chip is lit and kept in view.
struct PaneStrip: View {
    let sessions: [TermSession]
    let selected: String?
    var onSelect: (String) -> Void
    var onRename: (TermSession) -> Void
    var onClearName: (TermSession) -> Void

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(Array(sessions.enumerated()), id: \.element.id) { i, s in
                        chip(s, number: i + 1).id(s.id)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
            }
            .onChange(of: selected, initial: true) { _, id in
                guard let id else { return }
                withAnimation(.snappy) { proxy.scrollTo(id, anchor: .center) }
            }
        }
        .background(Color(Theme.terminalBG))
        .overlay(alignment: .bottom) { Rectangle().fill(Theme.surfaceHi).frame(height: 1) }
    }

    private func chip(_ s: TermSession, number: Int) -> some View {
        let on = s.id == selected
        return Button {
            guard !on else { return }
            UISelectionFeedbackGenerator().selectionChanged()
            onSelect(s.id)
        } label: {
            HStack(spacing: 6) {
                Text("\(number)")
                    .font(Theme.mono(10, weight: .bold))
                    .foregroundStyle(on ? Color.black : Theme.dim)
                    .frame(width: 16, height: 16)
                    .background(on ? Theme.moon : Theme.surfaceHi, in: .circle)
                if let status = s.claude?.status {
                    Circle().fill(status.color).frame(width: 7, height: 7)
                }
                Text(s.displayName)
                    .font(Theme.mono(12, weight: on ? .semibold : .regular))
                    .foregroundStyle(on ? Theme.text : Theme.dim)
                    .lineLimit(1)
                    .frame(maxWidth: 170, alignment: .leading)
            }
            .padding(.leading, 5)
            .padding(.trailing, 11)
            .padding(.vertical, 5)
            .background(on ? Theme.surfaceHi : Color.clear, in: .capsule)
            .overlay(Capsule().stroke(on ? Theme.moon.opacity(0.55) : Theme.dim.opacity(0.22), lineWidth: 1))
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .contextMenu {
            Button { onRename(s) } label: { Label("Rename pane", systemImage: "pencil") }
            if s.name != nil {
                Button { onClearName(s) } label: { Label("Use its own title", systemImage: "arrow.uturn.backward") }
            }
        }
        .accessibilityLabel("Pane \(number) of \(sessions.count): \(s.displayName)")
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityHint("Long press to rename")
    }
}
