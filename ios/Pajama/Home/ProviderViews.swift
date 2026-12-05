import SwiftUI

// ROUND8 B: which agent CLI a tab runs, always on screen ("Codex · gpt-6.2-sol"), one color per provider.

/// The provider badge of a tab row, the terminal header and the Briefing: a colored dot, the provider
/// and its short model.
struct ProviderBadge: View {
    var provider: String
    var model: String?

    var body: some View {
        let c = Color(hex: AgentProvider.colorHex(provider))
        HStack(spacing: 4) {
            Circle().fill(c).frame(width: 6, height: 6)
            Text(AgentProvider.badgeText(provider, model: model)).lineLimit(1)
        }
        .font(Theme.mono(10, weight: .bold))
        .foregroundStyle(c)
        .padding(.horizontal, 6).padding(.vertical, 2)
        .background(c.opacity(0.14), in: .capsule)
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(model.map { "\(AgentProvider.label(provider)), model \($0)" } ?? AgentProvider.label(provider))
        .accessibilityIdentifier("provider-badge-\(provider)")
    }
}

extension TermSession {
    /// The badge for this pane, nil when no agent CLI runs in it.
    @ViewBuilder var providerBadge: some View {
        if let p = agentProvider { ProviderBadge(provider: p, model: model) }
    }
}

/// The items of a "pick a provider, then an account" menu: one button per installed provider, a
/// submenu of accounts for a provider that has more than one.
struct ProviderPickItems: View {
    var providers: [ProviderInfo]
    var selected: String?
    var accounts: (String) -> [AgentAccountChoice]
    var selectedAccount: (String) -> String?
    /// "Start", "Resume", "New": the verb in front of the provider in VoiceOver.
    var verb: String
    var withAccounts = true
    var action: (_ provider: String, _ account: String?) -> Void

    var body: some View {
        ForEach(providers) { p in
            let list = withAccounts ? accounts(p.id) : []
            if list.count > 1 {
                Menu {
                    ForEach(list) { a in
                        Button { action(p.id, a.id) } label: {
                            Label([a.label, a.detail].compactMap { $0 }.joined(separator: " · "),
                                  systemImage: a.id == selectedAccount(p.id) ? "checkmark" : "person.crop.circle")
                        }
                    }
                } label: {
                    Label(p.label, systemImage: p.id == selected ? "checkmark" : "sparkle")
                }
                .accessibilityIdentifier("pick-\(p.id)")
            } else {
                Button { action(p.id, nil) } label: {
                    Label(p.label, systemImage: p.id == selected ? "checkmark" : "sparkle")
                }
                .accessibilityLabel("\(verb) \(p.label)")
                .accessibilityIdentifier("pick-\(p.id)")
            }
        }
    }
}
