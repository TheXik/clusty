import Foundation

/// Quick replies the user sets (Settings → Quick replies): one line each, typed into a Claude
/// tab followed by Enter, from the phone's chip row and from the watch. Not secret, so UserDefaults.
/// Foundation only: the watch decodes the same list from the snapshot.
nonisolated enum CustomReplies {
    static let defaultsKey = "customQuickReplies"
    static let max = 6
    static let maxLength = 60
    static let defaults = ["continue", "run the tests", "commit it"]

    /// One line, control characters dropped, trimmed, capped. Nil when nothing is left.
    static func clean(_ s: String) -> String? {
        let one = String(String.UnicodeScalarView(s.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7F }))
            .trimmingCharacters(in: .whitespaces)
        guard !one.isEmpty else { return nil }
        return String(one.prefix(maxLength))
    }

    /// Cleaned, without duplicates, at most `max`.
    static func normalized(_ list: [String]) -> [String] {
        var seen = Set<String>()
        return list.compactMap(clean).filter { seen.insert($0).inserted }.prefix(max).map { $0 }
    }

    static func load(_ d: UserDefaults = .standard) -> [String] {
        guard let saved = d.array(forKey: defaultsKey) as? [String] else { return defaults }
        return normalized(saved)
    }

    static func save(_ list: [String], _ d: UserDefaults = .standard) {
        d.set(normalized(list), forKey: defaultsKey)
    }
}
