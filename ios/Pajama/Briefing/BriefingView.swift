import SwiftUI
import UIKit

// The Briefing (ROUND5): what each Claude needs, what it is doing and the task it was given, so nothing
// has to be remembered. The bridge builds it (`agent.brief.get`) and pushes `agent.brief` on changes.
// `needs` and `doing` are read from the terminal screen: untrusted, shown verbatim with hidden scalars revealed.

enum BriefTone {
    static let needs = ClaudeStatus.waiting.color
    static let doing = ClaudeStatus.working.color
    static let done = ClaudeStatus.done.color

    /// "just now", "4m ago", "2h ago", "3d ago".
    static func ago(_ ms: Double?, now: Date = Date()) -> String? {
        guard let ms, ms > 0 else { return nil }
        let s = max(0, now.timeIntervalSince1970 - ms / 1000)
        switch s {
        case ..<60: return "just now"
        case ..<3600: return "\(Int(s / 60))m ago"
        case ..<86400: return "\(Int(s / 3600))h ago"
        default: return "\(Int(s / 86400))d ago"
        }
    }

    static func clean(_ s: String) -> String { HiddenChars.reveal(s) }
}

/// The full Briefing: Needs you, Working, Finished. Idle Claudes fold away at the bottom.
struct BriefingView: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNav.self) private var nav
    /// The machine this briefing is for (the Briefing tab rebuilds it when the selection changes).
    let slot: String
    @State private var asked = false
    @State private var asking = false
    @State private var showIdle = false

    var body: some View {
        let name = model.machineName(on: slot)
        Group {
            if !model.supportsBrief(on: slot) && model.connection(on: slot).isOnline {
                message(symbol: "moon.zzz", title: "No briefing from \(name) yet",
                        text: "Update Clusty on \(name) to see what each Claude is doing here.")
            } else if let brief = model.brief(on: slot) {
                content(brief)
            } else if !model.connection(on: slot).isOnline {
                message(symbol: "wifi.slash", title: "\(name) is offline",
                        text: "The briefing loads as soon as Clusty reconnects.")
            } else if let err = model.briefError(on: slot) {
                VStack(spacing: 14) {
                    message(symbol: "exclamationmark.triangle", title: "The briefing did not load.", text: err)
                    Button("Try again") { Task { await model.loadBrief(on: slot) } }.buttonStyle(.glass)
                }
            } else {
                ProgressView().tint(Theme.dim).frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(NightBackground())
        .navigationTitle("Briefing")
        .navigationBarTitleDisplayMode(.inline)
        .task { await model.loadBrief(on: slot) }
    }

    private func message(symbol: String, title: String, text: String) -> some View {
        VStack(spacing: 12) {
            ClustyMascot(mood: .sleepy, size: 92)
            Text(title).font(.headline).foregroundStyle(Theme.text)
            Text(text).font(.subheadline).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func content(_ brief: Briefing) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let line = brief.line {
                    Text(verbatim: BriefTone.clean(line))
                        .font(.headline)
                        .foregroundStyle(Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 4)
                }
                staleLine(brief)
                if brief.needsYou.isEmpty && brief.working.isEmpty && brief.finished.isEmpty {
                    quiet
                }
                section(.needs, brief.needsYou)
                section(.working, brief.working)
                section(.finished, brief.finished)
                if !brief.idle.isEmpty { idleSection(brief.idle) }
                askButton
                footer(brief)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        }
        .refreshable { await model.loadBrief(on: slot) }
        // Screenshots only: `-mock -screen briefing -bottom` shows the end of the list.
        .defaultScrollAnchor(LaunchOptions.mock && LaunchOptions.args.contains("-bottom") ? .bottom : .top)
    }

    /// Offline: this is the last briefing, with its age. Online but the last refresh failed: say so in one line.
    @ViewBuilder
    private func staleLine(_ brief: Briefing) -> some View {
        if !model.connection(on: slot).isOnline {
            BriefAgo(ms: brief.generatedAt) { ago in
                Label(ago.map { "Offline. Last briefing \($0)." } ?? "Offline. This is the last briefing.", systemImage: "wifi.slash")
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(Theme.dim)
            .padding(.horizontal, 4)
        } else if let err = model.briefError(on: slot) {
            Label {
                Text(verbatim: "Refresh failed: \(BriefTone.clean(err))").lineLimit(2)
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill")
            }
            .font(.footnote.weight(.medium))
            .foregroundStyle(BriefTone.needs)
            .padding(.horizontal, 4)
        }
    }

    private var quiet: some View {
        HStack(spacing: 12) {
            ClustyMascot(mood: .calm, size: 56)
            VStack(alignment: .leading, spacing: 2) {
                Text("All quiet").font(.headline).foregroundStyle(Theme.text)
                Text("No Claude needs you or is working right now.").font(.subheadline).foregroundStyle(Theme.dim)
            }
        }
        .padding(.vertical, 8)
    }

    @ViewBuilder
    private func section(_ kind: BriefSection, _ items: [BriefItem]) -> some View {
        if !items.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                BriefSectionHeader(kind: kind, count: items.count)
                ForEach(items) { BriefRow(item: $0, slot: slot, kind: kind) }
            }
        }
    }

    private func idleSection(_ items: [BriefItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy) { showIdle.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "moon.zzz").font(.caption.weight(.bold))
                    Text(items.count == 1 ? "1 idle Claude" : "\(items.count) idle Claudes").font(.subheadline.weight(.medium))
                    Spacer()
                    Image(systemName: "chevron.down").font(.caption2.weight(.bold)).rotationEffect(.degrees(showIdle ? 0 : -90))
                }
                .foregroundStyle(Theme.dim)
                .padding(.horizontal, 6)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            if showIdle {
                ForEach(items) { BriefRow(item: $0, slot: slot, kind: .idle) }
            }
        }
    }

    private var askButton: some View {
        VStack(spacing: 8) {
            Button {
                guard !asking else { return }
                asking = true
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                Task {
                    let ok = await model.askYapLordBrief(on: slot)
                    asking = false
                    if ok { asked = true }
                }
            } label: {
                HStack(spacing: 8) {
                    if asking { ProgressView().controlSize(.small).tint(.black) } else { Image(systemName: "waveform") }
                    Text("Ask the assistant what's going on")
                }
                .font(.subheadline.weight(.semibold))
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.glassProminent)
            .tint(Theme.moon)
            .foregroundStyle(.black)
            .disabled(!model.connection(on: slot).isOnline)
            if asked {
                Button { nav.show(.yapLord) } label: {
                    Label("The assistant is answering. Open the thread", systemImage: "arrow.right")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Theme.moon)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.top, 4)
    }

    private func footer(_ brief: Briefing) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            BriefAgo(ms: brief.generatedAt) { ago in
                if let ago { Text("Updated \(ago)") }
            }
            Text("Needs and doing are read from each terminal's screen.")
        }
        .font(.caption)
        .foregroundStyle(Theme.dim)
        .padding(.horizontal, 4)
    }
}

enum BriefSection {
    case needs, working, finished, idle

    var title: String {
        switch self {
        case .needs: "NEEDS YOU"
        case .working: "WORKING"
        case .finished: "FINISHED"
        case .idle: "IDLE"
        }
    }

    var symbol: String {
        switch self {
        case .needs: "hand.raised.fill"
        case .working: "sparkle"
        case .finished: "checkmark"
        case .idle: "moon.zzz"
        }
    }

    var color: Color {
        switch self {
        case .needs: BriefTone.needs
        case .working: BriefTone.doing
        case .finished: BriefTone.done
        case .idle: Theme.dim
        }
    }
}

struct BriefSectionHeader: View {
    var kind: BriefSection
    var count: Int

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: kind.symbol).font(.caption.weight(.bold))
            Text(kind.title).font(Theme.mono(13, weight: .bold)).tracking(1.2)
            Text("\(count)").font(Theme.mono(11, weight: .semibold)).foregroundStyle(Theme.dim)
            Spacer()
        }
        .foregroundStyle(kind.color)
        .padding(.horizontal, 6)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(kind.title.capitalized), \(count)")
        .accessibilityAddTraits(.isHeader)
    }
}

/// One Claude: title, folder and account, the task (2 lines, tap to expand), then what it needs or is doing.
struct BriefRow: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNav.self) private var nav
    let item: BriefItem
    let slot: String
    let kind: BriefSection
    @State private var expanded = false

    /// The live tab on the briefing's machine, by session (a tab can be renumbered). The tab id is only the
    /// fallback for an item without a session id: a closed pane's tab id can belong to another tab now.
    private var tab: TermTab? {
        guard let tree = model.link(slot: slot)?.tree else { return nil }
        if let sid = item.sessionId { return tree.tabs.first { $0.sessions.contains { $0.id == sid } } }
        return item.tabId.flatMap { id in tree.tabs.first { $0.id == id } }
    }

    var body: some View {
        let tab = self.tab
        let gone = item.state == .gone || tab == nil
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: BriefTone.clean(item.title ?? tab?.title ?? "Claude"))
                    .font(.headline)
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Spacer(minLength: 6)
                BriefAgo(ms: item.updatedAt) { ago in
                    if let ago { Text(ago).font(.caption2).monospacedDigit().foregroundStyle(Theme.dim) }
                }
            }
            HStack(spacing: 6) {
                // ROUND8 B: the agent and model of this pane, from the live tree (the briefing has no provider field).
                pane(tab)?.providerBadge
                if let folder = item.folder {
                    Text(verbatim: BriefTone.clean(folder.abbreviatedPath))
                        .font(Theme.mono(12))
                        .foregroundStyle(Theme.dim)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
                if let badge = account(tab) { AccountBadge(account: badge) }
                if item.state == .gone { tag("tab closed") }
            }
            if let task = item.task {
                Button {
                    withAnimation(.snappy) { expanded.toggle() }
                } label: {
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: task.fromYapLord ? "arrow.turn.down.right" : "text.quote")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.dim)
                            .padding(.top, 2)
                        Text(verbatim: HiddenChars.reveal(task.text, allowNewlines: true))
                            .font(.subheadline)
                            .foregroundStyle(Theme.text.opacity(0.82))
                            .lineLimit(expanded ? nil : 2)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Task: \(BriefTone.clean(task.text))")
                .accessibilityHint(expanded ? "Shows less" : "Shows the whole task")
            }
            statusLine(tab: gone ? nil : tab)
        }
        .padding(14)
        .background(kind == .needs ? BriefTone.needs.opacity(0.08) : Theme.surface, in: .rect(cornerRadius: 18))
        .overlay(RoundedRectangle(cornerRadius: 18).stroke(kind == .needs ? BriefTone.needs.opacity(0.35) : Theme.hairline,
                                                           lineWidth: kind == .needs ? 0.75 : 0.5))
        .contextMenu {
            if let tab, !gone {
                Button { nav.open(.terminal(slot: slot, tabId: tab.id)) } label: { Label("Open terminal", systemImage: "terminal") }
            }
        }
    }

    @ViewBuilder
    private func statusLine(tab: TermTab?) -> some View {
        let (text, color, symbol): (String?, Color, String) = switch kind {
        case .needs: (item.needs ?? item.doing, BriefTone.needs, "hand.raised.fill")
        case .working: (item.doing ?? item.needs, BriefTone.doing, "sparkle")
        case .finished: (item.doing, BriefTone.done, "checkmark")
        case .idle: (item.doing, Theme.dim, "moon.zzz")
        }
        if text != nil || (kind == .needs && tab != nil) {
            HStack(alignment: .center, spacing: 10) {
                if let text {
                    Label {
                        Text(verbatim: BriefTone.clean(text)).lineLimit(3)
                    } icon: {
                        Image(systemName: symbol).font(.caption.weight(.bold))
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(color)
                    .frame(maxWidth: .infinity, alignment: .leading)
                } else {
                    Spacer()
                }
                if kind == .needs, let tab {
                    // Same call to action as the Claudes tab's pinned waiting rows. Opens the terminal there.
                    Button {
                        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                        nav.open(.terminal(slot: slot, tabId: tab.id))
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "arrowshape.turn.up.left.fill").font(.system(size: 11, weight: .bold))
                            Text("Open").font(.system(size: 14, weight: .semibold))
                        }
                        .foregroundStyle(.black)
                        .padding(.horizontal, 13).padding(.vertical, 8)
                        .glassEffect(.regular.tint(BriefTone.needs), in: .capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open \(BriefTone.clean(item.title ?? "terminal")) to answer Claude")
                }
            }
            .padding(10)
            .background(color.opacity(0.10), in: .rect(cornerRadius: 12))
        }
    }

    /// The briefing's pane in the live tree: its session, else the tab's agent pane.
    private func pane(_ tab: TermTab?) -> TermSession? {
        if let sid = item.sessionId, let s = tab?.sessions.first(where: { $0.id == sid }) { return s }
        return tab?.agentSession
    }

    /// The tab's own account (with its color) when the label matches, else a plain badge from the label.
    private func account(_ tab: TermTab?) -> TabAccount? {
        guard let label = item.account else { return tab?.account }
        if let a = tab?.account, a.label == label { return a }
        return TabAccount(id: nil, label: String(BriefTone.clean(label).prefix(40)))
    }

    private func tag(_ s: String) -> some View {
        Text(s)
            .font(Theme.mono(10, weight: .medium))
            .foregroundStyle(Theme.dim)
            .padding(.horizontal, 5).padding(.vertical, 2)
            .background(Theme.surfaceHi, in: .capsule)
    }
}

// MARK: - Entry points

/// Counts as colored pills: "2 need you", "1 working", "3 done".
struct BriefCounts: View {
    let brief: Briefing

    var body: some View {
        HStack(spacing: 6) {
            pill(brief.needsYou.count, brief.needsYou.count == 1 ? "needs you" : "need you", BriefTone.needs)
            pill(brief.working.count, "working", BriefTone.doing)
            pill(brief.finished.count, "done", BriefTone.done)
        }
    }

    @ViewBuilder
    private func pill(_ n: Int, _ label: String, _ c: Color) -> some View {
        if n > 0 {
            HStack(spacing: 5) {
                Circle().fill(c).frame(width: 6, height: 6)
                Text("\(n) \(label)").font(Theme.mono(11, weight: .semibold))
            }
            .foregroundStyle(c)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(c.opacity(0.13), in: .capsule)
        }
    }
}

/// The card on top of the Yap Lord screen. Tap opens the Briefing tab.
struct BriefingCard: View {
    @Environment(AppModel.self) private var model
    @Environment(AppNav.self) private var nav

    var body: some View {
        if let slot = model.current?.slot, model.supportsBrief(on: slot), let brief = model.brief(on: slot), !brief.items.isEmpty {
            Button { nav.show(.briefing) } label: {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Image(systemName: "list.bullet.rectangle.portrait").font(.caption.weight(.bold))
                        Text("Briefing").font(Theme.mono(11, weight: .semibold))
                        Spacer()
                        Image(systemName: "chevron.right").font(.caption2.weight(.bold))
                    }
                    .foregroundStyle(Theme.dim)
                    if let line = brief.line {
                        Text(verbatim: BriefTone.clean(line))
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Theme.text)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    BriefCounts(brief: brief)
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surfaceHi, in: .rect(cornerRadius: 16))
                .overlay(RoundedRectangle(cornerRadius: 16).stroke(brief.needsYou.isEmpty ? Theme.hairline : BriefTone.needs.opacity(0.4), lineWidth: 0.75))
                .contentShape(.rect(cornerRadius: 16))
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens the briefing")
        }
    }
}

/// "4m ago" that keeps ticking (every 30 s) while it is on screen. `nil` for no time.
struct BriefAgo<Content: View>: View {
    let ms: Double?
    @ViewBuilder var content: (String?) -> Content

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { ctx in
            content(BriefTone.ago(ms, now: ctx.date))
        }
    }
}
