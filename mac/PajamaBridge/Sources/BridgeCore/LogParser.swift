import Foundation

/// Level of one bridge output line. `plain` is a line without the `[level]` prefix
/// (a stack trace, a node warning, or a line the app writes itself).
public enum LogLevel: String, Sendable {
    case debug, info, warn, error, plain
}

/// Things the window cares about. Messages match bridge/src/log.ts call sites exactly.
public enum BridgeEvent: Equatable, Sendable {
    case listening(url: String, ip: String?, fp: String?)
    case clientAuthenticated(clients: Int?)
    case clientDisconnected(clients: Int?)
    case pairingWaiting(name: String?)
    case devicePaired(name: String?)
    case tlsClientError(err: String?)
    case shuttingDown
}

public struct ParsedLine: Equatable, Sendable {
    public let level: LogLevel
    public let message: String
    public let event: BridgeEvent?
}

public enum LogParser {
    /// Parses one line printed by `log.ts`: `[level] message {json}` (the JSON part is optional).
    public static func parse(_ raw: String) -> ParsedLine {
        let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard line.hasPrefix("["), let close = line.firstIndex(of: "]"),
              let level = LogLevel(rawValue: String(line[line.index(after: line.startIndex)..<close])),
              level != .plain
        else { return ParsedLine(level: .plain, message: line, event: nil) }

        var rest = line[line.index(after: close)...]
        if rest.hasPrefix(" ") { rest = rest.dropFirst() }
        var message = String(rest)
        var fields: [String: Any] = [:]
        if let brace = rest.range(of: " {") {
            let json = rest[rest.index(after: brace.lowerBound)...]
            if let data = json.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                fields = obj
                message = String(rest[..<brace.lowerBound])
            }
        }
        return ParsedLine(level: level, message: message, event: event(message, fields))
    }

    private static func event(_ message: String, _ f: [String: Any]) -> BridgeEvent? {
        func str(_ k: String) -> String? { f[k] as? String }
        func int(_ k: String) -> Int? { (f[k] as? NSNumber)?.intValue }
        switch message {
        case "bridge listening":
            guard let url = str("url") else { return nil }
            return .listening(url: url, ip: str("ip"), fp: str("fp"))
        case "client authenticated": return .clientAuthenticated(clients: int("clients"))
        case "client disconnected": return .clientDisconnected(clients: int("clients"))
        case "pairing waiting for confirmation on the Mac": return .pairingWaiting(name: str("name"))
        case "device paired": return .devicePaired(name: str("name"))
        case "tls client error": return .tlsClientError(err: str("err"))
        case "shutting down": return .shuttingDown
        default: return nil
        }
    }

    /// Short form of the certificate fingerprint, the same 16 characters `pajama pair` prints.
    public static func shortFingerprint(_ fp: String) -> String {
        fp.count > 16 ? String(fp.prefix(16)) + "…" : fp
    }
}
