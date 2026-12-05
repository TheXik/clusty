import SwiftUI

// Claude accounts and usage (ROUND3): the tab badge, the Start Claude picker and the Usage screen.

/// The account a Claude tab runs on: its color dot and label, the plan when there is room.
struct AccountBadge: View {
    var account: TabAccount
    var showPlan = false

    var body: some View {
        let c = account.color.map { Color(hex: $0) } ?? Theme.dim
        HStack(spacing: 4) {
            Circle().fill(c).frame(width: 6, height: 6)
            Text(account.label).lineLimit(1)
            if showPlan, let p = account.plan { Text(p).foregroundStyle(Theme.dim) }
        }
        .font(Theme.mono(10, weight: .bold))
        .foregroundStyle(c)
        .padding(.horizontal, 6).padding(.vertical, 2)
        .background(c.opacity(0.14), in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Claude account \(account.label)\(account.plan.map { ", \($0)" } ?? "")")
    }
}

/// Picks the Claude account for a new Claude tab. Shows the 5-hour use so the choice is informed.
struct AccountChips: View {
    var accounts: [AccountUsage]
    @Binding var selection: String?

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(accounts) { a in
                    let selected = selection == a.id
                    Button { selection = a.id } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(a.label).font(Theme.mono(12, weight: .bold))
                            Text(a.fiveHour.map { "5h \(Int($0.pct.rounded()))%" } ?? "no data")
                                .font(Theme.mono(10, weight: .medium))
                                .opacity(0.75)
                        }
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .foregroundStyle(selected ? .black : Theme.moon)
                        .background(selected ? Theme.moon : Theme.moon.opacity(0.14), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            .padding(.vertical, 4)
        }
    }
}

// MARK: - Usage screen

/// Usage of every Claude account on one machine: 5-hour and weekly meters, reset times, "as of".
struct UsageView: View {
    @Environment(AppModel.self) private var model
    /// Captured when the screen opened.
    let slot: String

    var body: some View {
        let name = model.machineName(on: slot)
        Group {
            if !model.supportsUsage(on: slot) {
                emptyState(title: "No usage from \(name) yet", text: "Update Clusty on \(name) to see your Claude limits here.")
            } else if !model.usageLoaded(on: slot) {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(spacing: 12) {
                        ForEach(model.usage(on: slot)) { UsageCard(account: $0, machine: name) }
                        Text("Numbers come from Claude Code's status line and are as fresh as the last reply in a session on that account. A 5-hour window starts with your first message on any Claude app.")
                            .font(.caption).foregroundStyle(Theme.dim)
                            .padding(.horizontal, 4)
                    }
                    .padding(16)
                }
            }
        }
        .background(NightBackground())
        .navigationTitle(model.hasSeveralMachines ? "Usage · \(name)" : "Usage")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await model.loadUsage(on: slot) }
        .task { await model.loadUsage(on: slot) }
    }

    private func emptyState(title: String, text: String) -> some View {
        VStack(spacing: 14) {
            ClustyMascot(mood: .calm, size: 88)
            Text(title).font(.title3.weight(.semibold)).multilineTextAlignment(.center)
            Text(text).font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

struct UsageCard: View {
    var account: AccountUsage
    var machine: String

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                Text(account.label).font(.headline).foregroundStyle(Theme.text)
                Spacer(minLength: 8)
                if let d = account.updatedDate {
                    Text("as of \(d.formatted(date: .omitted, time: .shortened))")
                        .font(Theme.mono(11)).foregroundStyle(Theme.dim)
                }
            }
            if account.hasData {
                // Re-render every 30 s so the countdown moves.
                TimelineView(.periodic(from: .now, by: 30)) { ctx in
                    VStack(spacing: 14) {
                        UsageMeter(title: "5 hours", window: account.fiveHour, now: ctx.date, weekly: false)
                        UsageMeter(title: "7 days", window: account.sevenDay, now: ctx.date, weekly: true)
                    }
                }
            } else {
                Label {
                    Text("No usage yet. Start a Claude session on \(account.label) on \(machine) and it shows up after the first reply. Pro and Max plans only.")
                        .font(.subheadline).foregroundStyle(Theme.dim)
                } icon: {
                    Image(systemName: "gauge.with.dots.needle.0percent").foregroundStyle(Theme.dim)
                }
            }
        }
        .padding(16)
        .background(Theme.surface, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.hairline, lineWidth: 0.5))
    }
}

struct UsageMeter: View {
    var title: String
    var window: UsageWindow?
    var now: Date
    var weekly: Bool

    var body: some View {
        let reset = window?.resetDate
        let over = reset.map { $0 <= now } ?? false
        let pct = window?.pct ?? 0
        let tint: Color = over ? Theme.dim : pct >= 100 ? .red : pct >= 80 ? .orange : Theme.moon
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(Theme.text)
                Spacer(minLength: 8)
                Text(window.map { "\(Int($0.pct.rounded()))%" } ?? "no data")
                    .font(Theme.mono(15, weight: .bold)).foregroundStyle(tint)
                    .contentTransition(.numericText())
            }
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Capsule().fill(Theme.surfaceHi)
                    Capsule().fill(tint).frame(width: geo.size.width * min(1, max(0, pct / 100)))
                }
            }
            .frame(height: 8)
            Text(resetText(reset, over: over)).font(Theme.mono(11)).foregroundStyle(Theme.dim)
        }
        .accessibilityElement(children: .combine)
    }

    private func resetText(_ reset: Date?, over: Bool) -> String {
        guard let reset else { return window == nil ? "No data for this window yet" : "Reset time unknown" }
        let at = weekly ? reset.formatted(.dateTime.weekday(.abbreviated).hour().minute()) : reset.formatted(date: .omitted, time: .shortened)
        if over { return "Reset at \(at). Your next message starts a new window." }
        return "Resets in \(UsageWindow.countdown(reset.timeIntervalSince(now))) · \(at)"
    }
}
