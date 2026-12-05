import SwiftUI

/// Server health on the wrist: green, or which apps need care and the failing checks. Read only.
/// The data comes from the iPhone (it talks to the server), like everything else on the watch.
struct ServerHealthView: View {
    @Environment(WatchStore.self) private var store

    var body: some View {
        let h = store.snapshot.health
        List {
            if let h {
                Section {
                    ServerHealthHeader(health: h)
                        .listRowBackground(Color.clear)
                }
                if !h.problems.isEmpty {
                    Section("Failing") {
                        ForEach(Array(h.problems.enumerated()), id: \.offset) { _, p in
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(WatchHealth.title(p.service)) · \(p.check.replacingOccurrences(of: "_", with: " "))")
                                    .font(.footnote.weight(.semibold))
                                if let d = p.detail, !d.isEmpty {
                                    Text(d).font(.caption2).foregroundStyle(WatchTheme.dim)
                                }
                            }
                        }
                    }
                }
                Section {
                    Text("Open Clusty on the iPhone for the log.").font(.caption2).foregroundStyle(WatchTheme.dim)
                        .listRowBackground(Color.clear)
                }
            } else {
                Text("No server reports to this iPhone yet.").font(.footnote).foregroundStyle(WatchTheme.dim)
            }
        }
        .navigationTitle(h?.machine ?? "Server")
    }
}

struct ServerHealthHeader: View {
    let health: WatchHealth

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { ctx in
            let stale = health.isStale(now: ctx.date)
            let color = ServerHealthColors.color(health, stale: stale)
            HStack(spacing: 8) {
                Image(systemName: !health.ok ? "exclamationmark.circle.fill" : stale ? "questionmark.circle.fill" : "checkmark.circle.fill")
                    .font(.title2).foregroundStyle(color)
                VStack(alignment: .leading, spacing: 1) {
                    Text(ServerHealthColors.headline(health, stale: stale)).font(.headline).lineLimit(2)
                    if let at = health.checkedAt {
                        Text("checked \(at, style: .relative) ago").font(.caption2).foregroundStyle(WatchTheme.dim)
                    }
                }
            }
        }
    }
}

/// The home screen row: one line, the same answer as the complication.
struct ServerHealthRow: View {
    let health: WatchHealth

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { ctx in
            let stale = health.isStale(now: ctx.date)
            HStack(spacing: 8) {
                Circle().fill(ServerHealthColors.color(health, stale: stale)).frame(width: 9, height: 9)
                Text(ServerHealthColors.headline(health, stale: stale)).font(.footnote.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "server.rack").font(.caption2).foregroundStyle(WatchTheme.dim)
            }
        }
    }
}

enum ServerHealthColors {
    static let ok = Color(red: 0.36, green: 0.82, blue: 0.55)
    static let bad = Color(red: 0.98, green: 0.42, blue: 0.40)
    static let warn = Color(red: 1.0, green: 0.72, blue: 0.25)

    static func color(_ h: WatchHealth, stale: Bool) -> Color { !h.ok ? bad : stale ? warn : ok }

    static func headline(_ h: WatchHealth, stale: Bool) -> String {
        if h.broken.count == 1 { return "\(WatchHealth.title(h.broken[0])) needs care" }
        if h.broken.count > 1 { return "\(h.broken.count) apps need care" }
        return stale ? "No recent check" : "Servers ok"
    }
}
