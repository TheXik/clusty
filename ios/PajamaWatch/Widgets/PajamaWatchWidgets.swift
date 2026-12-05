import SwiftUI
import WidgetKit

// Complications for the watch face and Smart Stack. They read the counts the watch app writes
// into the shared App Group (WatchWire.Shared) and are reloaded whenever those change.

@main
struct PajamaWatchWidgets: WidgetBundle {
    var body: some Widget {
        WaitingTerminalsWidget()
        YapLordLauncherWidget()
        ClaudeUsageWidget()
        ServerHealthWidget()
    }
}

// MARK: - Server health

/// Green dot when all good, red dot plus the broken app's name when something needs care, amber when
/// the server has not checked itself for 5 minutes. Data: the App Group, written by the watch app.
struct HealthEntry: TimelineEntry {
    let date: Date
    let health: WatchHealth?

    static let placeholder = HealthEntry(date: .now, health: WatchHealth(ok: true, broken: [], problems: [], checkedAt: .now, machine: "Server"))

    static func load(at date: Date = .now) -> HealthEntry {
        let d = UserDefaults(suiteName: WatchWire.appGroup) ?? .standard
        let h = d.data(forKey: WatchWire.Shared.health).flatMap { try? WatchWire.decoder.decode(WatchHealth.self, from: $0) }
        return HealthEntry(date: date, health: h)
    }
}

struct HealthProvider: TimelineProvider {
    func placeholder(in context: Context) -> HealthEntry { .placeholder }

    func getSnapshot(in context: Context, completion: @escaping (HealthEntry) -> Void) {
        completion(context.isPreview ? .placeholder : .load())
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<HealthEntry>) -> Void) {
        // A second entry at the stale moment turns the dot amber if no fresh data arrived by then.
        let now = HealthEntry.load()
        var entries = [now]
        if let at = now.health?.checkedAt {
            let stale = at.addingTimeInterval(WatchHealth.staleAfter + 1)
            if stale > .now { entries.append(HealthEntry(date: stale, health: now.health)) }
        }
        completion(Timeline(entries: entries, policy: .after(.now.addingTimeInterval(30 * 60))))
    }
}

struct ServerHealthWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchWire.healthWidgetKind, provider: HealthProvider()) { entry in
            ServerHealthComplication(entry: entry)
                .widgetURL(URL(string: "pajama-watch://server"))
                .containerBackground(.black, for: .widget)
        }
        .configurationDisplayName("Server health")
        .description("Needs a bridge with server checks.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

struct ServerHealthComplication: View {
    @Environment(\.widgetFamily) private var family
    let entry: HealthEntry

    private static let ok = Color(red: 0.36, green: 0.82, blue: 0.55)
    private static let bad = Color(red: 0.98, green: 0.42, blue: 0.40)

    private var stale: Bool { entry.health?.isStale(now: entry.date) ?? true }
    private var color: Color { guard let h = entry.health else { return .gray }; return !h.ok ? Self.bad : stale ? amber : Self.ok }
    /// The short name: "Trezor", "2 apps", "OK", "?".
    private var short: String {
        guard let h = entry.health else { return "–" }
        if h.broken.count == 1 { return WatchHealth.title(h.broken[0]) }
        if h.broken.count > 1 { return "\(h.broken.count) apps" }
        return stale ? "?" : "OK"
    }
    private var line: String {
        guard let h = entry.health else { return "No server data" }
        if h.broken.count == 1 { return "\(WatchHealth.title(h.broken[0])) needs care" }
        if h.broken.count > 1 { return "\(h.broken.count) apps need care" }
        return stale ? "No recent check" : "Servers ok"
    }

    var body: some View {
        switch family {
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: 1) {
                    Circle().fill(color).frame(width: 12, height: 12).widgetAccentable()
                    Text(short).font(.system(size: 11, weight: .semibold, design: .rounded))
                        .lineLimit(1).minimumScaleFactor(0.6).padding(.horizontal, 4)
                }
            }
        case .accessoryCorner:
            Image(systemName: entry.health?.ok == false ? "exclamationmark.circle.fill" : "circle.fill")
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(color)
                .widgetAccentable()
                .widgetLabel { Text(entry.health?.ok == false ? short : "Servers") }
        case .accessoryInline:
            Label(line, systemImage: entry.health?.ok == false ? "exclamationmark.circle.fill" : "server.rack")
        default:
            HStack(spacing: 8) {
                Circle().fill(color).frame(width: 14, height: 14).widgetAccentable()
                VStack(alignment: .leading, spacing: 1) {
                    Text(line).font(.headline).lineLimit(1).minimumScaleFactor(0.8)
                    if let p = entry.health?.problems.first {
                        Text(p.check.replacingOccurrences(of: "_", with: " ")).font(.caption2).lineLimit(1)
                    } else if let at = entry.health?.checkedAt {
                        Text(at, style: .relative).font(.caption2).foregroundStyle(.secondary)
                    }
                    Text(entry.health?.machine ?? "Clusty").font(.caption2).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
        }
    }
}

private let moon = Color(red: 0.98, green: 0.89, blue: 0.62)
private let amber = Color(red: 1.0, green: 0.72, blue: 0.25)

struct CountsEntry: TimelineEntry {
    let date: Date
    let waiting: Int
    let working: Int
    let total: Int
    let updatedAt: Date?

    static let placeholder = CountsEntry(date: .now, waiting: 2, working: 3, total: 7, updatedAt: .now)

    static func load() -> CountsEntry {
        let d = UserDefaults(suiteName: WatchWire.appGroup) ?? .standard
        let ts = d.double(forKey: WatchWire.Shared.updatedAt)
        return CountsEntry(
            date: .now,
            waiting: d.integer(forKey: WatchWire.Shared.waiting),
            working: d.integer(forKey: WatchWire.Shared.working),
            total: d.integer(forKey: WatchWire.Shared.total),
            updatedAt: ts > 0 ? Date(timeIntervalSince1970: ts) : nil
        )
    }
}

struct CountsProvider: TimelineProvider {
    func placeholder(in context: Context) -> CountsEntry { .placeholder }

    func getSnapshot(in context: Context, completion: @escaping (CountsEntry) -> Void) {
        completion(context.isPreview ? .placeholder : .load())
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<CountsEntry>) -> Void) {
        // The app reloads timelines on change. The policy is only a fallback.
        completion(Timeline(entries: [.load()], policy: .after(.now.addingTimeInterval(30 * 60))))
    }
}

// MARK: - Waiting terminals

struct WaitingTerminalsWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "pajama.waiting", provider: CountsProvider()) { entry in
            WaitingView(entry: entry)
                .containerBackground(.black, for: .widget)
        }
        .configurationDisplayName("Waiting terminals")
        .description("How many Claude terminals need you.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

struct WaitingView: View {
    @Environment(\.widgetFamily) private var family
    let entry: CountsEntry

    var body: some View {
        switch family {
        case .accessoryCircular:
            ZStack {
                AccessoryWidgetBackground()
                VStack(spacing: -2) {
                    Image(systemName: entry.waiting > 0 ? "hand.raised.fill" : "moon.zzz.fill")
                        .font(.system(size: 12, weight: .semibold))
                    Text("\(entry.waiting)")
                        .font(.system(size: 20, weight: .bold, design: .rounded))
                }
                .foregroundStyle(entry.waiting > 0 ? amber : moon)
                .widgetAccentable()
            }
        case .accessoryCorner:
            Text("\(entry.waiting)")
                .font(.system(size: 22, weight: .bold, design: .rounded))
                .foregroundStyle(entry.waiting > 0 ? amber : moon)
                .widgetCurvesContent()
                .widgetLabel {
                    Text("waiting")
                }
        case .accessoryInline:
            Label(inlineText, systemImage: entry.waiting > 0 ? "hand.raised.fill" : "moon.zzz.fill")
        default:
            HStack(spacing: 8) {
                Text("\(entry.waiting)")
                    .font(.system(size: 34, weight: .bold, design: .rounded))
                    .foregroundStyle(entry.waiting > 0 ? amber : moon)
                    .widgetAccentable()
                VStack(alignment: .leading, spacing: 1) {
                    Text("Clusty").font(.headline)
                    Text(entry.waiting == 1 ? "terminal waiting" : "terminals waiting")
                        .font(.caption2)
                    if entry.working > 0 {
                        Text("\(entry.working) working").font(.caption2).foregroundStyle(.secondary)
                    } else if let at = entry.updatedAt {
                        Text(at, style: .relative).font(.caption2).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
            }
        }
    }

    private var inlineText: String {
        if entry.waiting > 0 { return "\(entry.waiting) waiting" }
        if entry.working > 0 { return "\(entry.working) working" }
        return "All quiet"
    }
}

// MARK: - Yap Lord launcher

struct YapLordLauncherWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "pajama.yaplord", provider: CountsProvider()) { _ in
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "waveform")
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(moon)
                    .widgetAccentable()
            }
            .widgetURL(URL(string: "pajama-watch://yaplord"))
            .containerBackground(.black, for: .widget)
        }
        .configurationDisplayName("Assistant")
        .description("Start talking to your Mac.")
        .supportedFamilies([.accessoryCircular])
    }
}

// MARK: - Claude usage (ROUND3)

/// The 5-hour window of the primary machine's last used Claude account, as the watch app stored it.
struct UsageEntry: TimelineEntry {
    let date: Date
    let usage: WatchUsage?

    static let placeholder = UsageEntry(date: .now, usage: WatchUsage(accountLabel: "personal", pct: 42, resetsAt: .now.addingTimeInterval(72 * 60), updatedAt: .now))

    static func stored() -> WatchUsage? {
        let d = UserDefaults(suiteName: WatchWire.appGroup) ?? .standard
        return d.data(forKey: WatchWire.Shared.usage).flatMap { try? WatchWire.decoder.decode(WatchUsage.self, from: $0) }
    }

    /// Past the reset the old percent no longer applies: the next message starts a new window.
    var isReset: Bool { usage?.resetsAt.map { $0 <= date } ?? false }
}

struct UsageProvider: TimelineProvider {
    func placeholder(in context: Context) -> UsageEntry { .placeholder }

    func getSnapshot(in context: Context, completion: @escaping (UsageEntry) -> Void) {
        completion(context.isPreview ? .placeholder : UsageEntry(date: .now, usage: UsageEntry.stored()))
    }

    /// Entries every 15 min up to the reset and one at the reset, so the gauge and "resets in" move
    /// on their own. The watch app reloads this timeline when new numbers arrive.
    func getTimeline(in context: Context, completion: @escaping (Timeline<UsageEntry>) -> Void) {
        completion(Self.timeline(usage: UsageEntry.stored(), now: .now))
    }

    static func timeline(usage: WatchUsage?, now: Date) -> Timeline<UsageEntry> {
        let dates = usage?.entryDates(now: now) ?? [now]
        let next = (usage?.resetsAt).flatMap { $0 > now ? $0 : nil } ?? now
        return Timeline(entries: dates.map { UsageEntry(date: $0, usage: usage) }, policy: .after(next.addingTimeInterval(60 * 60)))
    }
}

struct ClaudeUsageWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: WatchWire.usageWidgetKind, provider: UsageProvider()) { entry in
            UsageWidgetView(entry: entry)
                .containerBackground(.black, for: .widget)
        }
        .configurationDisplayName("Claude usage")
        .description("5-hour limit and reset time of your last used Claude account.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

struct UsageWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: UsageEntry

    private var pct: Double { entry.isReset ? 0 : min(100, max(0, entry.usage?.pct ?? 0)) }
    private var pctText: String { entry.isReset ? "0" : "\(Int((entry.usage?.pct ?? 0).rounded()))" }
    private var tint: Color { entry.isReset ? moon : (entry.usage?.pct ?? 0) >= 80 ? amber : moon }

    var body: some View {
        if let u = entry.usage {
            switch family {
            case .accessoryCircular:
                Gauge(value: pct, in: 0...100) {
                    Text("5h")
                } currentValueLabel: {
                    Text(pctText)
                }
                .gaugeStyle(.accessoryCircular)
                .tint(tint)
                .widgetAccentable()
            case .accessoryCorner:
                Text("\(pctText)%")
                    .font(.system(size: 18, weight: .bold, design: .rounded))
                    .foregroundStyle(tint)
                    .widgetCurvesContent()
                    .widgetLabel {
                        Gauge(value: pct, in: 0...100) { Text("5h") }
                            .tint(tint)
                    }
            case .accessoryInline:
                if entry.isReset {
                    Text("5h reset · \(u.accountLabel)")
                } else if let r = u.resetsAt {
                    Text("5h \(pctText)% · \(r.formatted(date: .omitted, time: .shortened))")
                } else {
                    Text("5h \(pctText)% · \(u.accountLabel)")
                }
            default:
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Text(u.accountLabel).font(.headline).lineLimit(1)
                        Spacer(minLength: 0)
                        Text("\(pctText)%").font(.system(.headline, design: .rounded)).foregroundStyle(tint).widgetAccentable()
                    }
                    Gauge(value: pct, in: 0...100) { EmptyView() }
                        .gaugeStyle(.accessoryLinearCapacity)
                        .tint(tint)
                    if entry.isReset {
                        Text("Reset. Next message starts a new 5 h.").font(.caption2).foregroundStyle(.secondary)
                    } else if let r = u.resetsAt {
                        // Text(style: .relative) counts down on its own between timeline entries.
                        Text("resets in \(r, style: .relative)").font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    } else if let at = u.updatedAt {
                        Text("as of \(at, style: .time)").font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }
        } else {
            switch family {
            case .accessoryInline:
                Text("No Claude usage yet")
            case .accessoryRectangular:
                VStack(alignment: .leading, spacing: 2) {
                    Text("Claude usage").font(.headline)
                    Text("Start a Claude session on your iPhone's main machine.").font(.caption2).foregroundStyle(.secondary).lineLimit(2)
                }
            default:
                ZStack {
                    AccessoryWidgetBackground()
                    Image(systemName: "gauge.with.dots.needle.0percent").font(.system(size: 18, weight: .semibold)).foregroundStyle(moon)
                }
            }
        }
    }
}
