import Foundation

/// When an unexpected bridge exit is retried and when the app gives up.
/// Delays 2, 5, 15, 30, 60 s. Five failures within 3 minutes means the error state.
public struct RestartPolicy: Sendable {
    public static let delays: [TimeInterval] = [2, 5, 15, 30, 60]
    public static let window: TimeInterval = 180
    public static let maxFailures = 5
    /// A run that listened this long counts as healthy, the next failure starts at the first delay again.
    public static let stableAfter: TimeInterval = 60

    public private(set) var failures: [Date] = []
    public private(set) var attempt = 0

    public init() {}

    public mutating func reset() {
        failures = []
        attempt = 0
    }

    /// Records an unexpected exit. Returns the delay before the next try, or nil to give up.
    public mutating func recordFailure(at now: Date, ranStable: Bool) -> TimeInterval? {
        failures = failures.filter { now.timeIntervalSince($0) < Self.window } + [now]
        if ranStable { attempt = 0 }
        if failures.count >= Self.maxFailures { return nil }
        attempt += 1
        return Self.delays[min(attempt - 1, Self.delays.count - 1)]
    }
}

public enum CrashReason {
    /// The one line that says why the bridge died, from the last stderr lines.
    /// A JS exception line ("Error: listen EADDRINUSE ... :7878") wins, then a bridge `[error]` line,
    /// then the last line that is not a stack frame, a caret, a code excerpt marker or the Node.js version.
    public static func from(stderr lines: [String]) -> String? {
        let trimmed = lines.map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        if let e = trimmed.last(where: isExceptionLine) { return shorten(e) }
        if let e = trimmed.last(where: { $0.hasPrefix("[error]") }) {
            let p = LogParser.parse(e)
            return clip(p.message)
        }
        if let l = trimmed.last(where: { !isNoise($0) && !$0.hasPrefix("[") }) { return clip(l) }
        return nil
    }

    /// "Error: listen EADDRINUSE: address already in use 100.1.2.3:7878" gives "EADDRINUSE 7878".
    static func shorten(_ line: String) -> String {
        var msg = line
        if let colon = msg.range(of: ": "), msg[..<colon.lowerBound].range(of: #"^[A-Za-z]*(Error|Exception)$"#, options: .regularExpression) != nil {
            msg = String(msg[colon.upperBound...])
        }
        if let code = msg.range(of: #"\bE(ADDRINUSE|ADDRNOTAVAIL|ACCES|CONNREFUSED)\b"#, options: .regularExpression),
           let port = msg.range(of: #":(\d{2,5})\s*$"#, options: .regularExpression) {
            return "\(msg[code]) \(msg[port].dropFirst().trimmingCharacters(in: .whitespaces))"
        }
        return clip(msg)
    }

    static func isExceptionLine(_ l: String) -> Bool {
        l.range(of: #"^(Uncaught )?[A-Za-z]*(Error|Exception)(:| \[)"#, options: .regularExpression) != nil
    }

    static func isNoise(_ l: String) -> Bool {
        l.hasPrefix("at ") || l.hasPrefix("Node.js v") || l.allSatisfy { $0 == "^" || $0 == " " }
            || l.hasPrefix("file://") || l.hasPrefix("node:") || l == "}" || l.hasPrefix("code:") || l.hasPrefix("errno:")
            || l.hasPrefix("syscall:") || l.hasPrefix("address:") || l.hasPrefix("port:")
    }

    static func clip(_ s: String, _ max: Int = 90) -> String {
        s.count <= max ? s : String(s.prefix(max - 1)) + "…"
    }
}
