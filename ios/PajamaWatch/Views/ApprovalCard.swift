import SwiftUI

/// Full-screen approval for an agent action (Approvals v1). Shows the args the iPhone decoded from
/// the exact signed bytes, the risk (tier), warnings and the target tab's status. Tier 1 and 2 can be
/// decided here, and the iPhone signs with its watch key. Tier 3, or anything that could not be
/// shown in full, says "Approve on iPhone" and offers no Approve.
struct ApprovalCard: View {
    @Environment(WatchStore.self) private var store
    let approval: WatchApproval
    /// Buttons go live a second after a card appears, so a tap meant for the previous card (or the
    /// screen underneath) never decides this one.
    @State private var armed = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: approval.watchApprovable ? "hand.raised.fill" : "iphone")
                        .foregroundStyle(tierColor)
                    Text(WatchCopy.risk(approval.tier))
                        .font(.caption2.weight(.bold))
                        .foregroundStyle(tierColor)
                        .accessibilityLabel("\(WatchCopy.risk(approval.tier)), tier \(approval.tier) of 3")
                    Spacer()
                    if let exp = approval.expiresAt {
                        Text(timerInterval: Date()...max(Date(), exp), countsDown: true)
                            .font(WatchTheme.mono(11))
                            .foregroundStyle(WatchTheme.dim)
                    }
                }

                // The agent's words. The args below are what actually gets signed.
                Text(approval.summary)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(WatchTheme.text)

                // The iPhone's label for the machine that asks (host added when two share a name).
                if let machine = approval.machineName {
                    Label("On \(machine)", systemImage: "desktopcomputer")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(WatchTheme.dim)
                        .lineLimit(1)
                }

                if let title = approval.targetTitle {
                    target(title)
                }

                ForEach(approval.warnings, id: \.self) { w in
                    Label(w, systemImage: "exclamationmark.triangle.fill")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(WatchTheme.deny)
                }

                args

                if approval.watchApprovable {
                    // Stacked, full width: each button is a big target on a 41 mm screen.
                    VStack(spacing: 6) {
                        Button {
                            store.decide(approval, allow: true)
                        } label: {
                            Text("Approve").frame(maxWidth: .infinity)
                        }
                        .tint(WatchTheme.approve)
                        Button(role: .destructive) {
                            store.decide(approval, allow: false)
                        } label: {
                            Text("Deny").frame(maxWidth: .infinity)
                        }
                        .tint(WatchTheme.deny)
                    }
                    .font(.system(size: 15, weight: .bold))
                    .padding(.top, 2)
                    .disabled(!armed)
                    .opacity(armed ? 1 : 0.4)
                } else {
                    VStack(spacing: 6) {
                        Label("Approve on iPhone", systemImage: "iphone")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(WatchTheme.moon)
                        Text(approval.tier >= 3 ? "Risky actions need Face ID." : "Too long to show here in full.")
                            .font(.system(size: 11))
                            .foregroundStyle(WatchTheme.dim)
                        Button("Open on iPhone") { store.openOnPhone(approval) }
                            .tint(WatchTheme.moon)
                            .disabled(!armed)
                        Button("Hide") { store.dismiss(approval) }
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 2)
                }
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .task(id: approval.approvalId) {
            armed = false
            try? await Task.sleep(for: .seconds(1))
            armed = true
        }
    }

    private var tierColor: Color {
        switch approval.tier {
        case 1: WatchTheme.approve
        case 2: WatchStatus.color("waiting")
        default: WatchTheme.deny
        }
    }

    /// "waiting" means Claude shows its own permission prompt in that tab, so even a key press there
    /// can approve a tool use. Make that impossible to miss.
    private func target(_ title: String) -> some View {
        let waiting = approval.targetStatus == "waiting"
        return HStack(spacing: 5) {
            Image(systemName: WatchStatus.symbol(approval.targetStatus))
            Text(title).lineLimit(1)
            Spacer(minLength: 0)
            Text(WatchStatus.label(approval.targetStatus) ?? "Shell")
                .font(WatchTheme.mono(10, weight: .bold))
        }
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(waiting ? .black : WatchStatus.color(approval.targetStatus))
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .background(waiting ? WatchStatus.color("waiting") : WatchTheme.surfaceHi, in: .rect(cornerRadius: 6))
    }

    private var args: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(WatchCopy.tool(approval.tool))
                .font(.caption2.weight(.semibold))
                .foregroundStyle(WatchStatus.color("waiting"))
            if approval.args.isEmpty {
                Text("Could not decode the action")
                    .font(WatchTheme.mono(10))
                    .foregroundStyle(WatchTheme.deny)
            }
            ForEach(approval.args, id: \.key) { arg in
                Text("\(Text(arg.key).foregroundStyle(WatchTheme.dim)) \(Text(arg.value).foregroundStyle(WatchTheme.text))")
                    .font(WatchTheme.mono(10))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(6)
        .background(WatchTheme.surface, in: .rect(cornerRadius: 8))
    }
}
