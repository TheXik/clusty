import SwiftUI

/// The Server tab: one glance says "all good" or which app needs care. Tap an app for its checks and
/// its own log (apps that report sign-ins list them too). Read only: the phone never runs anything on the server.
/// Data: `health.get` and `health` pushes from the bridge on the server machine.
struct ServerView: View {
    @Environment(AppModel.self) private var model
    @State private var selected: String?
    /// The last `health.get` failed and nothing is loaded yet: show why, with Retry, never spin forever.
    @State private var loadError: String?
    @State private var loading = false

    private var link: MachineLink? {
        let links = model.healthLinks
        return links.first { $0.slot == selected } ?? links.first
    }

    var body: some View {
        Group {
            if let link, let report = link.health {
                content(link: link, report: report)
            } else if let loadError, !loading {
                VStack(spacing: 14) {
                    ClustyMascot(mood: .angry, size: 96)
                    Text("Server health did not load").font(.headline).foregroundStyle(Theme.text)
                    Text(loadError).font(.footnote).foregroundStyle(Theme.dim).multilineTextAlignment(.center)
                        .padding(.horizontal, 40)
                    Button("Retry") { Task { await load() } }.buttonStyle(.glass)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 14) {
                    ProgressView()
                    Text("Loading server health…").font(.subheadline).foregroundStyle(Theme.dim)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(NightBackground())
        .navigationTitle(link.map { model.healthLinks.count > 1 ? "Server · \($0.name)" : "Server" } ?? "Server")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if model.healthLinks.count > 1 {
                Menu {
                    ForEach(model.healthLinks) { l in Button(l.name) { selected = l.slot } }
                } label: { Image(systemName: "server.rack") }
            }
        }
        .refreshable { await load() }
        .task(id: link?.slot) { await load() }
    }

    private func load() async {
        guard let link else { return }
        loading = true
        loadError = await model.loadHealth(link)
        loading = false
    }

    private func content(link: MachineLink, report: HealthReport) -> some View {
        let apps = Self.services(report.checks)
        let online = link.connection.isOnline
        return ScrollView {
            // Ages tick on their own, so "checked 40 s ago" never freezes.
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                VStack(alignment: .leading, spacing: 22) {
                    StatusHero(report: report, apps: apps, now: ctx.date, online: online, machine: link.name)
                    VStack(alignment: .leading, spacing: 10) {
                        SectionTitle("Apps")
                        LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
                            ForEach(apps, id: \.name) { app in
                                NavigationLink {
                                    ServiceDetailView(slot: link.slot, service: app.name)
                                } label: {
                                    AppTile(name: app.name, checks: app.checks, lastEvent: report.events.last { $0.service == app.name && !$0.isSignIn })
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    let recent = Array(report.events.suffix(8).reversed())
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            SectionTitle("Activity")
                            Spacer()
                            if report.events.count > recent.count {
                                NavigationLink("See all") { EventLogView(slot: link.slot, service: nil) }
                                    .font(.subheadline.weight(.medium)).tint(Theme.moon)
                            }
                        }
                        if recent.isEmpty {
                            Text("Nothing has changed yet. Breaks, recoveries and sign-ins show up here.")
                                .font(.subheadline).foregroundStyle(Theme.dim)
                        } else {
                            Card { ForEach(Array(recent.enumerated()), id: \.offset) { i, e in
                                EventRow(event: e, showService: true, now: ctx.date)
                                if i < recent.count - 1 { Divider().overlay(Theme.hairline) }
                            } }
                        }
                    }
                    Text("Read only. \(link.name) checks itself every minute, a change counts after two checks in a row.")
                        .font(.caption).foregroundStyle(Theme.dim)
                        .frame(maxWidth: .infinity, alignment: .center)
                        .multilineTextAlignment(.center)
                        .padding(.top, 4)
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
            }
        }
    }

    /// Checks grouped by app, apps that need care first, then by name.
    static func services(_ checks: [HealthCheck]) -> [(name: String, checks: [HealthCheck])] {
        let groups = Dictionary(grouping: checks, by: \.service)
        return groups.map { (name: $0.key, checks: $0.value) }
            .sorted { a, b in
                let ab = a.checks.contains { !$0.ok }, bb = b.checks.contains { !$0.ok }
                return ab != bb ? ab : a.name < b.name
            }
    }

    static let ok = Color(red: 0.36, green: 0.82, blue: 0.55)
    static let bad = Color(red: 0.98, green: 0.42, blue: 0.40)
    static let warn = Color(red: 1.0, green: 0.72, blue: 0.25)
    static let info = Color(red: 0.55, green: 0.70, blue: 0.98)

    /// "web" -> "Web", "nightly-backup" -> "Nightly-backup". The bridge's service ids, capitalized.
    static func title(_ service: String) -> String {
        service.prefix(1).uppercased() + service.dropFirst()
    }

    /// "office_open" -> "Office open".
    static func label(_ check: String) -> String {
        switch check {
        case "signin": return "Sign-in"
        case "signin_new": return "New device"
        default:
            let s = check.replacingOccurrences(of: "_", with: " ")
            return s.prefix(1).uppercased() + s.dropFirst()
        }
    }

    static func ago(_ iso: String?, now: Date) -> String? {
        guard let iso, let d = ISO8601DateFormatter().date(from: iso) else { return nil }
        if now.timeIntervalSince(d) < 60 { return "just now" }
        let rel = RelativeDateTimeFormatter()
        rel.unitsStyle = .short
        return rel.localizedString(for: d, relativeTo: now)
    }

    /// The checker runs every minute. Older than this, its data is not to be trusted.
    static let staleAfter: TimeInterval = 5 * 60
}

// MARK: - Pieces

private struct SectionTitle: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Text(text).font(.footnote.weight(.semibold)).foregroundStyle(Theme.dim)
    }
}

private struct Card<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        VStack(alignment: .leading, spacing: 10) { content }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: 16).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.hairline))
    }
}

/// The one-glance answer: all good, which app needs care, or "the checker is silent".
private struct StatusHero: View {
    let report: HealthReport
    let apps: [(name: String, checks: [HealthCheck])]
    let now: Date
    let online: Bool
    let machine: String

    var body: some View {
        let broken = apps.filter { $0.checks.contains { !$0.ok } }
        let checked = report.time.flatMap { ISO8601DateFormatter().date(from: $0) }
        let stale = checked.map { now.timeIntervalSince($0) > ServerView.staleAfter } ?? true
        let tint = !broken.isEmpty ? ServerView.bad : stale ? ServerView.warn : ServerView.ok
        let failing = broken.flatMap { app in app.checks.filter { !$0.ok }.map { (app.name, $0) } }
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .center, spacing: 14) {
                ZStack {
                    Circle().fill(tint.opacity(0.16))
                    Circle().stroke(tint.opacity(0.45), lineWidth: 1.5)
                    Image(systemName: !broken.isEmpty ? "exclamationmark" : stale ? "questionmark" : "checkmark")
                        .font(.system(size: 26, weight: .bold)).foregroundStyle(tint)
                }
                .frame(width: 58, height: 58)
                VStack(alignment: .leading, spacing: 3) {
                    Text(headline(broken: broken, stale: stale))
                        .font(.title2.weight(.bold)).foregroundStyle(Theme.text)
                        .lineLimit(2).minimumScaleFactor(0.8)
                    Text(subline(checked: checked, stale: stale))
                        .font(.subheadline).foregroundStyle(stale ? ServerView.warn : Theme.dim)
                }
                Spacer(minLength: 0)
            }
            if !failing.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(failing.prefix(4), id: \.1.id) { app, c in
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Circle().fill(ServerView.bad).frame(width: 7, height: 7)
                            Text("\(ServerView.title(app)) · \(ServerView.label(c.check))").font(.subheadline.weight(.semibold))
                            Spacer(minLength: 8)
                            Text(c.detail).font(.caption).foregroundStyle(Theme.dim).lineLimit(1)
                        }
                    }
                    if failing.count > 4 {
                        Text("and \(failing.count - 4) more").font(.caption).foregroundStyle(Theme.dim)
                    }
                }
                .padding(12)
                .background(RoundedRectangle(cornerRadius: 12).fill(ServerView.bad.opacity(0.08)))
            }
            if !online {
                Label("Not connected to \(machine). Showing the last known state.", systemImage: "wifi.slash")
                    .font(.caption).foregroundStyle(ServerView.warn)
            }
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 22).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: 22).stroke(tint.opacity(broken.isEmpty && !stale ? 0.25 : 0.55)))
    }

    private func headline(broken: [(name: String, checks: [HealthCheck])], stale: Bool) -> String {
        if broken.count == 1 { return "\(ServerView.title(broken[0].name)) needs care" }
        if broken.count > 1 { return "\(broken.count) apps need care" }
        return stale ? "No recent check" : "All good"
    }

    private func subline(checked: Date?, stale: Bool) -> String {
        guard let checked else { return "The checker has not reported yet" }
        let rel = RelativeDateTimeFormatter()
        rel.unitsStyle = .short
        let ago = now.timeIntervalSince(checked) < 60 ? "just now" : rel.localizedString(for: checked, relativeTo: now)
        if stale { return "Last check \(ago). The checker may be down." }
        let checks = apps.reduce(0) { $0 + $1.checks.count }
        return "\(apps.count) apps, \(checks) checks · checked \(ago)"
    }
}

private struct AppTile: View {
    let name: String
    let checks: [HealthCheck]
    let lastEvent: HealthEvent?

    var body: some View {
        let bad = checks.filter { !$0.ok }
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Circle().fill(bad.isEmpty ? ServerView.ok : ServerView.bad).frame(width: 9, height: 9)
                Text(ServerView.title(name)).font(.headline).foregroundStyle(Theme.text).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(Theme.dim)
            }
            Text(bad.isEmpty ? "\(checks.count) checks ok" : bad.map { ServerView.label($0.check) }.joined(separator: ", "))
                .font(.subheadline).foregroundStyle(bad.isEmpty ? Theme.dim : ServerView.bad)
                .lineLimit(2, reservesSpace: true)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 16).fill(bad.isEmpty ? Theme.surface : ServerView.bad.opacity(0.10)))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(bad.isEmpty ? Theme.hairline : ServerView.bad.opacity(0.45)))
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(ServerView.title(name)), \(bad.isEmpty ? "all \(checks.count) checks ok" : "failing: " + bad.map { ServerView.label($0.check) }.joined(separator: ", "))")
    }
}

private struct EventRow: View {
    let event: HealthEvent
    var showService = false
    let now: Date

    var body: some View {
        let (icon, color): (String, Color) = event.isSignIn ? ("person.badge.key.fill", event.check == "signin_new" ? ServerView.warn : ServerView.info)
            : event.level == "problem" ? ("exclamationmark.circle.fill", ServerView.bad)
            : event.level == "ok" ? ("checkmark.circle.fill", ServerView.ok) : ("info.circle.fill", ServerView.info)
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).foregroundStyle(color).font(.subheadline).frame(width: 20)
            VStack(alignment: .leading, spacing: 2) {
                Text(showService ? "\(ServerView.title(event.service)) · \(title)" : title)
                    .font(.subheadline.weight(.medium)).foregroundStyle(Theme.text)
                Text(event.text).font(.caption).foregroundStyle(Theme.dim).textSelection(.enabled)
            }
            Spacer(minLength: 8)
            Text(ServerView.ago(event.time, now: now) ?? "").font(.caption2).foregroundStyle(Theme.dim)
        }
        .accessibilityElement(children: .combine)
    }

    private var title: String {
        switch event.kind {
        case "down": "\(ServerView.label(event.check)) broke"
        case "up": "\(ServerView.label(event.check)) recovered"
        case "update": "\(ServerView.label(event.check)) still failing"
        default: ServerView.label(event.check)
        }
    }
}

// MARK: - One app

/// One app: its checks (failing first) and its own log, plus its sign-ins when it reports any.
struct ServiceDetailView: View {
    @Environment(AppModel.self) private var model
    let slot: String
    let service: String

    private var report: HealthReport? { model.healthLinks.first { $0.slot == slot }?.health }

    var body: some View {
        let checks = (report?.checks ?? []).filter { $0.service == service }.sorted { ($0.ok ? 1 : 0, $0.check) < ($1.ok ? 1 : 0, $1.check) }
        let events = (report?.events ?? []).filter { $0.service == service }.reversed()
        let signIns = events.filter(\.isSignIn)
        let log = events.filter { !$0.isSignIn }
        let bad = checks.filter { !$0.ok }
        ScrollView {
            TimelineView(.periodic(from: .now, by: 30)) { ctx in
                VStack(alignment: .leading, spacing: 22) {
                    HStack(spacing: 12) {
                        Circle().fill(bad.isEmpty ? ServerView.ok : ServerView.bad).frame(width: 12, height: 12)
                        Text(bad.isEmpty ? "Works" : "\(bad.count) of \(checks.count) checks failing")
                            .font(.title3.weight(.semibold))
                        Spacer()
                    }
                    VStack(alignment: .leading, spacing: 10) {
                        SectionTitle("Checks")
                        Card { ForEach(Array(checks.enumerated()), id: \.element.id) { i, c in
                            HStack(alignment: .firstTextBaseline, spacing: 10) {
                                Image(systemName: c.ok ? "checkmark" : "xmark")
                                    .font(.caption.weight(.bold)).foregroundStyle(c.ok ? ServerView.ok : ServerView.bad).frame(width: 16)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(ServerView.label(c.check)).font(.subheadline.weight(.medium))
                                    Text(c.detail).font(.caption).foregroundStyle(c.ok ? Theme.dim : ServerView.bad).textSelection(.enabled)
                                }
                                Spacer(minLength: 0)
                            }
                            if i < checks.count - 1 { Divider().overlay(Theme.hairline) }
                        } }
                    }
                    // Driven by the data: any app that reports sign-in events gets the section.
                    if !signIns.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            SectionTitle("Sign-ins")
                            Card { ForEach(Array(signIns.prefix(30).enumerated()), id: \.offset) { i, e in
                                EventRow(event: e, now: ctx.date)
                                if i < min(signIns.count, 30) - 1 { Divider().overlay(Theme.hairline) }
                            } }
                        }
                    }
                    VStack(alignment: .leading, spacing: 10) {
                        SectionTitle("Log")
                        if log.isEmpty {
                            Text("Nothing has changed for \(ServerView.title(service)) yet.").font(.subheadline).foregroundStyle(Theme.dim)
                        } else {
                            Card { ForEach(Array(log.prefix(60).enumerated()), id: \.offset) { i, e in
                                EventRow(event: e, now: ctx.date)
                                if i < min(log.count, 60) - 1 { Divider().overlay(Theme.hairline) }
                            } }
                        }
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 12)
            }
        }
        .background(NightBackground())
        .navigationTitle(ServerView.title(service))
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { if let l = model.healthLinks.first(where: { $0.slot == slot }) { await model.loadHealth(l) } }
    }
}

/// Every logged change, newest first, optionally of one app.
struct EventLogView: View {
    @Environment(AppModel.self) private var model
    let slot: String
    let service: String?

    var body: some View {
        let events = (model.healthLinks.first { $0.slot == slot }?.health?.events ?? []).filter { service == nil || $0.service == service }.reversed()
        List {
            ForEach(Array(events.enumerated()), id: \.offset) { _, e in
                EventRow(event: e, showService: service == nil, now: .now)
                    .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(NightBackground())
        .navigationTitle("Activity")
        .navigationBarTitleDisplayMode(.inline)
    }
}
