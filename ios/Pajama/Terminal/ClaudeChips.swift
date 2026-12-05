import SwiftUI

/// What the chip row above the key bar offers (ROUND4 decision 1). Every state has the same height,
/// so the terminal above never jumps when Claude starts, stops or finishes.
enum ChipRowState: Equatable {
    /// Claude Code runs in the pane. `working` adds Stop. `waiting`: a dialog is open, so typed commands
    /// would land in it (Enter could answer it): Plan, /clear and /compact are off until it is answered.
    case claude(working: Bool, waiting: Bool)
    /// A plain shell. `busy`: another program runs in front (vim, ssh, a dev server), Claude can't start.
    case noClaude(busy: String?)
    /// ROUND8 B: Codex or Gemini runs in the pane (provider id). No Claude chips and no Start.
    case agent(String)
    /// An agent CLI (named) was asked to start and has not shown up in the tree yet.
    case starting(String)
}

struct ClaudeChipRow: View {
    var state: ChipRowState
    var enabled: Bool
    /// The bridge advertises "resume". Without it Resume last is hidden, never a silent fresh start.
    var canResume = false
    var error: String?
    /// ROUND8 B: the agent CLIs installed on the machine. A tap on Start uses `selectedProvider` on its
    /// last account. Holding it picks a provider, then an account when that provider has several.
    var providers: [ProviderInfo] = [ProviderInfo(id: AgentProvider.claude, label: "Claude")]
    var selectedProvider: String? = AgentProvider.claude
    var accounts: (String) -> [AgentAccountChoice] = { _ in [] }
    var selectedAccount: (String) -> String? = { _ in nil }
    /// His own quick replies (Settings → Quick replies), each typed with Enter.
    var replies: [String] = []
    var onStop: () -> Void
    var onPlan: () -> Void
    var onCommand: (String) -> Void
    var onStart: (_ provider: String, _ account: String?) -> Void
    var onResume: (_ provider: String) -> Void
    var onMore: () -> Void
    var onDismissError: () -> Void

    static let height: CGFloat = 36
    /// The system text size (the row itself is capped below): at accessibility sizes a hold shows the
    /// large content viewer and then counts as a tap, so Start opens its menu on a tap there.
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        HStack(spacing: 6) {
            ScrollView(.horizontal, showsIndicators: false) {
                GlassEffectContainer(spacing: 6) {
                    HStack(spacing: 6) {
                        if let error { errorChip(error) }
                        chips
                    }
                    .padding(.leading, 10)
                    .padding(.trailing, 4)
                    .frame(height: Self.height)
                }
            }
            .scrollClipDisabled()
            // Fade out before the More button, so a long hint never runs under it.
            .mask {
                HStack(spacing: 0) {
                    Rectangle()
                    LinearGradient(colors: [.black, .clear], startPoint: .leading, endPoint: .trailing).frame(width: 18)
                }
                .padding(.vertical, -12)
                .padding(.leading, -12)
            }
            .disabled(!enabled)
            .opacity(enabled ? 1 : 0.45)

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onMore()
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 15, weight: .bold))
                    .frame(width: 42, height: Self.height - 2)
                    .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Theme.text)
            .glassEffect(.regular.interactive(), in: .capsule)
            .padding(.trailing, 10)
            .accessibilityLabel("More Claude and tab actions")
        }
        .frame(height: Self.height)
        // The row has a fixed height and scrolls under the More button: grow only to the size that fits.
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .animation(.snappy(duration: 0.28), value: state)
        .animation(.snappy(duration: 0.28), value: error)
        .sensoryFeedback(.selection, trigger: state) { old, new in Self.kind(old) != Self.kind(new) }
    }

    @ViewBuilder
    private var chips: some View {
        switch state {
        case let .claude(working, waiting):
            if working {
                Chip(title: "Stop", symbol: "stop.fill", tint: Color(red: 1, green: 0.42, blue: 0.45), strong: true, action: onStop)
                    .accessibilityLabel("Stop Claude")
                    .accessibilityHint("Sends escape, Claude stops what it is doing")
                    .transition(.blurReplace.combined(with: .scale(0.85)))
            }
            Group {
                Chip(title: "Plan", symbol: "list.bullet.clipboard", action: onPlan)
                    .accessibilityLabel("Plan mode")
                    .accessibilityHint("Sends shift tab, which cycles Claude through auto accept, plan and normal mode")
                Chip(title: "/clear", mono: true) { onCommand("/clear") }
                    .accessibilityLabel("Clear the conversation")
                Chip(title: "/compact", mono: true) { onCommand("/compact") }
                    .accessibilityLabel("Compact the conversation")
                ForEach(replies, id: \.self) { r in
                    Chip(title: r) { onCommand(r) }
                        .accessibilityLabel("Send \(r)")
                }
            }
            .disabled(waiting)
            .opacity(waiting ? 0.4 : 1)
            .accessibilityHint(waiting ? "Answer Claude's question first" : "")
            .transition(.blurReplace)
        case let .noClaude(busy):
            startChip
                .disabled(busy != nil)
                .transition(.blurReplace)
            if canResume, selectedProvider != nil {
                resumeChip
                    .disabled(busy != nil)
                    .transition(.blurReplace)
            }
            if let busy {
                Text("\(busy) is running")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.dim)
                    .lineLimit(1)
                    .padding(.horizontal, 6)
                    .transition(.opacity)
            }
        case let .agent(p):
            HStack(spacing: 6) {
                Circle().fill(Color(hex: AgentProvider.colorHex(p))).frame(width: 7, height: 7)
                Text("\(AgentProvider.label(p)) runs here. Type to it below.")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.dim)
                    .lineLimit(1)
            }
            .padding(.horizontal, 6)
            .accessibilityElement(children: .combine)
            .transition(.blurReplace)
        case let .starting(name):
            HStack(spacing: 8) {
                ProgressView().controlSize(.small).tint(Theme.moon)
                Text("Starting \(name)…").font(Theme.mono(13, weight: .semibold)).foregroundStyle(Theme.moon)
            }
            .padding(.horizontal, 14)
            .frame(height: Self.height - 2)
            .glassEffect(.regular.tint(Theme.moon.opacity(0.14)), in: .capsule)
            .accessibilityElement(children: .combine)
            .transition(.blurReplace)
        }
    }

    /// Tap: the last used provider on its last account. Hold: pick a provider, then an account when it has
    /// several (ROUND8 B). With one provider and one account it is a plain button, as before.
    @ViewBuilder
    private var startChip: some View {
        if let current = selectedProvider ?? providers.first?.id {
            let name = AgentProvider.label(current)
            let menu = providers.count > 1 || accounts(current).count > 1
            let label = HStack(spacing: 5) {
                Circle().fill(Color(hex: AgentProvider.colorHex(current))).frame(width: 7, height: 7)
                Text("Start \(name)").font(Theme.mono(13, weight: .bold))
                if menu {
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .heavy)).opacity(0.7)
                }
            }
            .padding(.horizontal, 13)
            .frame(height: Self.height - 2)
            .foregroundStyle(.black)
            .contentShape(.capsule)

            Group {
                if menu && typeSize.isAccessibilitySize {
                    Menu {
                        Section("Start in this tab") {
                            ProviderPickItems(providers: providers, selected: current, accounts: accounts,
                                              selectedAccount: selectedAccount, verb: "Start") { p, a in onStart(p, a) }
                        }
                    } label: { label }
                    .menuIndicator(.hidden)
                    .accessibilityHint("Pick the agent and account to start in this tab.")
                } else if menu {
                    Menu {
                        Section("Start in this tab") {
                            ProviderPickItems(providers: providers, selected: current, accounts: accounts,
                                              selectedAccount: selectedAccount, verb: "Start") { p, a in onStart(p, a) }
                        }
                    } label: { label } primaryAction: {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        onStart(current, selectedAccount(current))
                    }
                    .menuIndicator(.hidden)
                    .accessibilityHint("Starts \(name)\(accounts(current).first { $0.id == selectedAccount(current) }.map { " on \($0.label)" } ?? ""). Hold to pick another agent or account.")
                } else {
                    Button {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        onStart(current, nil)
                    } label: { label }
                    .buttonStyle(.plain)
                }
            }
            .glassEffect(.regular.tint(Theme.moon).interactive(), in: .capsule)
            .accessibilityLabel("Start \(name)")
            .accessibilityIdentifier("start-agent")
        } else {
            Text("No agent CLI on this machine")
                .font(.caption.weight(.medium))
                .foregroundStyle(Theme.dim)
                .padding(.horizontal, 6)
        }
    }

    /// Resume last per provider: a tap resumes the last used one, holding picks another.
    @ViewBuilder
    private var resumeChip: some View {
        let current = selectedProvider ?? AgentProvider.claude
        if providers.count > 1 {
            Menu {
                Section("Resume the last conversation here") {
                    ProviderPickItems(providers: providers, selected: current, accounts: accounts, selectedAccount: selectedAccount,
                                      verb: "Resume", withAccounts: false) { p, _ in onResume(p) }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.counterclockwise").font(.system(size: 11, weight: .bold))
                    Text("Resume").font(.system(size: 13, weight: .semibold))
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .heavy)).opacity(0.7)
                }
                .padding(.horizontal, 13)
                .frame(height: Self.height - 2)
                .foregroundStyle(Theme.text)
                .contentShape(.capsule)
            } primaryAction: {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                onResume(current)
            }
            .menuIndicator(.hidden)
            .glassEffect(.regular.interactive(), in: .capsule)
            .accessibilityLabel("Resume the last \(AgentProvider.label(current)) conversation in this folder")
            .accessibilityHint("Hold to resume another agent")
        } else {
            Chip(title: "Resume last", symbol: "arrow.counterclockwise") { onResume(current) }
                .accessibilityLabel("Resume the last \(AgentProvider.label(current)) conversation in this folder")
        }
    }

    private func errorChip(_ text: String) -> some View {
        Button(action: onDismissError) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11, weight: .bold))
                Text(text).font(.caption.weight(.semibold)).lineLimit(1)
                Image(systemName: "xmark").font(.system(size: 9, weight: .heavy)).opacity(0.7)
            }
            .foregroundStyle(.orange)
            .padding(.horizontal, 12)
            .frame(height: Self.height - 2)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.tint(.orange.opacity(0.18)).interactive(), in: .capsule)
        .accessibilityLabel(text)
        .accessibilityHint("Dismiss")
        .transition(.blurReplace)
    }

    private static func kind(_ s: ChipRowState) -> Int {
        switch s {
        case .claude: 0
        case .noClaude: 1
        case .starting: 2
        case .agent: 3
        }
    }
}

/// One glass capsule in the chip row.
private struct Chip: View {
    var title: String
    var symbol: String? = nil
    var mono = false
    var tint: Color? = nil
    /// Filled with `tint` (Stop) instead of a hint of it.
    var strong = false
    var action: () -> Void

    var body: some View {
        Button {
            UIImpactFeedbackGenerator(style: strong ? .medium : .light).impactOccurred()
            action()
        } label: {
            HStack(spacing: 5) {
                if let symbol { Image(systemName: symbol).font(.system(size: 11, weight: .bold)) }
                Text(title).font(mono ? Theme.mono(13, weight: .semibold) : .system(size: 13, weight: .semibold))
            }
            .padding(.horizontal, 13)
            .frame(height: ClaudeChipRow.height - 2)
            .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .foregroundStyle(strong ? Color.white : (tint ?? Theme.text))
        .glassEffect(.regular.tint(strong ? tint?.opacity(0.75) : tint?.opacity(0.15)).interactive(), in: .capsule)
    }
}
