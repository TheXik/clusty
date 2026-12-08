import Foundation

// ~/.pajama/attention.json (the bridge writes it) and ~/.pajama/desktop.json (Clusty.app writes it),
// docs/attention.md section 4. Timestamps are epoch milliseconds, like the rest of ~/.pajama.

public enum AttentionTime {
    public static func ms(_ date: Date) -> Double { (date.timeIntervalSince1970 * 1000).rounded() }

    /// Epoch ms. A value that can only be seconds (before 1973 as ms) is read as seconds.
    static func normalize(_ v: Double) -> Double { v > 0 && v < 100_000_000_000 ? v * 1000 : v }
}

public enum AttentionKind: String, Codable, Sendable {
    case waiting, done
}

/// One verified Claude session that needs the user (waiting) or finished in the last 10 minutes (done).
public struct AttentionItem: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var sessionId: String
    public var tabId: String?
    public var kind: AttentionKind
    public var title: String
    public var subtitle: String?
    public var detail: String?
    public var `where`: String?
    /// Epoch ms.
    public var since: Double
    public var canFocus: Bool

    public init(id: String, sessionId: String, tabId: String?, kind: AttentionKind, title: String,
                subtitle: String? = nil, detail: String? = nil, where: String? = nil, since: Double, canFocus: Bool) {
        self.id = id
        self.sessionId = sessionId
        self.tabId = tabId
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.detail = detail
        self.where = `where`
        self.since = since
        self.canFocus = canFocus
    }

    enum CodingKeys: String, CodingKey {
        case id, sessionId, tabId, kind, title, subtitle, detail, `where`, since, canFocus
    }

    /// Needs id, sessionId and a known kind. Everything else has a default, unknown keys are ignored.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        kind = try c.decode(AttentionKind.self, forKey: .kind)
        tabId = Self.text(c, .tabId)
        title = Self.text(c, .title) ?? ""
        subtitle = Self.text(c, .subtitle)
        detail = Self.text(c, .detail)
        self.where = Self.text(c, .where)
        since = AttentionTime.normalize((try? c.decodeIfPresent(Double.self, forKey: .since)) ?? 0)
        canFocus = ((try? c.decodeIfPresent(Bool.self, forKey: .canFocus)) ?? false) && tabId != nil
    }

    /// A non-empty string, else nil (a wrong type counts as missing).
    private static func text(_ c: KeyedDecodingContainer<CodingKeys>, _ key: CodingKeys) -> String? {
        guard let s = try? c.decodeIfPresent(String.self, forKey: key) else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }
}

/// attention.json: `{v, at, machine, items: [...]}`. Items that do not decode are skipped, not fatal.
public struct AttentionFile: Equatable, Sendable {
    public var v: Int
    public var at: Double
    public var machine: String?
    /// The bridge process that wrote the file. Its items die with it (a crash leaves the file behind).
    public var pid: Int32?
    public var items: [AttentionItem]

    public init(v: Int = 1, at: Double = 0, machine: String? = nil, pid: Int32? = nil, items: [AttentionItem]) {
        self.v = v
        self.at = at
        self.machine = machine
        self.pid = pid
        self.items = items
    }

    private struct Raw: Decodable {
        var v: Int?
        var at: Double?
        var machine: String?
        var pid: Int32?
        var items: [Lossy<AttentionItem>]?
    }

    public static func parse(_ data: Data) -> AttentionFile? {
        guard let raw = try? JSONDecoder().decode(Raw.self, from: data) else { return nil }
        return AttentionFile(v: raw.v ?? 1, at: AttentionTime.normalize(raw.at ?? 0), machine: raw.machine, pid: raw.pid,
                             items: (raw.items ?? []).compactMap(\.value))
    }
}

/// Decodes one element and swallows its error, so a bad item does not sink the whole file.
struct Lossy<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) { value = try? T(from: decoder) }
}

/// The bubble's Show button: the bridge raises `tabId` once per nonce while `at` is under 10 s old.
public struct DesktopFocus: Codable, Equatable, Sendable {
    public var tabId: String
    public var nonce: String
    public var at: Double

    public init(tabId: String, nonce: String, at: Double) {
        self.tabId = tabId
        self.nonce = nonce
        self.at = at
    }
}

/// desktop.json: what Clusty.app knows about the user at the Mac.
public struct DesktopState: Codable, Equatable, Sendable {
    public static let seenTTL: Double = 30 * 60 * 1000

    public var v = 1
    public var pid: Int32
    public var at: Double
    public var idleS: Double
    public var locked: Bool
    public var frontApp: String?
    public var focusedSession: String?
    /// Item id to epoch ms when it was seen.
    public var seen: [String: Double]
    public var focus: DesktopFocus?

    public init(pid: Int32, at: Double, idleS: Double, locked: Bool, frontApp: String?, focusedSession: String?,
                seen: [String: Double] = [:], focus: DesktopFocus? = nil) {
        self.pid = pid
        self.at = at
        self.idleS = idleS
        self.locked = locked
        self.frontApp = frontApp
        self.focusedSession = focusedSession
        self.seen = seen
        self.focus = focus
    }

    enum CodingKeys: String, CodingKey {
        case v, pid, at, idleS, locked, frontApp, focusedSession, seen, focus
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        v = (try? c.decodeIfPresent(Int.self, forKey: .v)) ?? 1
        pid = (try? c.decodeIfPresent(Int32.self, forKey: .pid)) ?? 0
        at = AttentionTime.normalize((try? c.decodeIfPresent(Double.self, forKey: .at)) ?? 0)
        idleS = (try? c.decodeIfPresent(Double.self, forKey: .idleS)) ?? 0
        locked = (try? c.decodeIfPresent(Bool.self, forKey: .locked)) ?? false
        frontApp = try? c.decodeIfPresent(String.self, forKey: .frontApp)
        focusedSession = try? c.decodeIfPresent(String.self, forKey: .focusedSession)
        seen = ((try? c.decodeIfPresent([String: Double].self, forKey: .seen)) ?? [:])
            .mapValues(AttentionTime.normalize)
        focus = try? c.decodeIfPresent(DesktopFocus.self, forKey: .focus)
    }

    /// Writes every key, missing values as null (the contract shows `focusedSession: null`).
    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(v, forKey: .v)
        try c.encode(pid, forKey: .pid)
        try c.encode(at, forKey: .at)
        try c.encode((idleS * 10).rounded() / 10, forKey: .idleS)
        try c.encode(locked, forKey: .locked)
        try c.encode(frontApp, forKey: .frontApp)
        try c.encode(focusedSession, forKey: .focusedSession)
        try c.encode(seen, forKey: .seen)
        try c.encode(focus, forKey: .focus)
    }

    public static func parse(_ data: Data) -> DesktopState? { try? JSONDecoder().decode(DesktopState.self, from: data) }

    public func encoded() -> Data {
        let e = JSONEncoder()
        e.outputFormatting = [.sortedKeys]
        return (try? e.encode(self)) ?? Data()
    }

    /// Drops seen entries older than 30 minutes.
    public static func pruned(_ seen: [String: Double], now: Double) -> [String: Double] {
        seen.filter { now - $0.value < seenTTL }
    }
}

/// Everything the bubble decision needs, all plain values.
public struct BubbleInput: Sendable {
    public var items: [AttentionItem]
    /// Every item id the bubble has shown since the app started (also ones that auto-hid).
    public var shown: Set<String>
    /// The item on screen right now, if any.
    public var current: String?
    public var seen: [String: Double]
    public var idleS: Double
    public var locked: Bool
    public var frontApp: String?
    /// The focused iTerm2 session (uppercase UUID), only meaningful while iTerm2 is frontmost.
    public var focusedSession: String?
    /// Epoch ms.
    public var appStart: Double
    /// Epoch ms.
    public var now: Double

    public init(items: [AttentionItem], shown: Set<String> = [], current: String? = nil, seen: [String: Double] = [:],
                idleS: Double = 0, locked: Bool = false, frontApp: String? = nil, focusedSession: String? = nil,
                appStart: Double, now: Double) {
        self.items = items
        self.shown = shown
        self.current = current
        self.seen = seen
        self.idleS = idleS
        self.locked = locked
        self.frontApp = frontApp
        self.focusedSession = focusedSession
        self.appStart = appStart
        self.now = now
    }
}

public struct BubbleDecision: Equatable, Sendable {
    /// The item to show next, only when no bubble stays on screen.
    public var show: AttentionItem?
    /// Shown ids whose item is gone, seen or being looked at. The bubble hides if it shows one of them.
    public var hide: [String]
    /// Other items that could still show (for the "+2 more" caption).
    public var more: Int
}

/// Which attention item the Mac bubble shows. Pure, so it is unit tested.
public enum BubblePolicy {
    public static let itermBundle = "com.googlecode.iterm2"
    /// Terminals and code editors. While one of them is frontmost the user is working and no new bubble pops up.
    public static let terminalBundles: Set<String> = [
        itermBundle, "com.apple.Terminal", "com.mitchellh.ghostty", "net.kovidgoyal.kitty",
        "io.alacritty", "org.alacritty", "dev.warp.Warp-Stable", "com.github.wez.wezterm", "co.zeit.hyper",
        "com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92",
    ]
    /// Seconds without keyboard or mouse input after which the user is away.
    public static let idleLimit: Double = 120
    /// On app start, items older than this (ms) are old news and never pop up.
    public static let startGrace: Double = 120_000

    public static func isTerminal(_ bundle: String?) -> Bool {
        guard let bundle else { return false }
        return terminalBundles.contains(bundle)
    }

    /// The user looks at this item's session: iTerm2 is frontmost and its focused session is the item's.
    public static func isLooking(at item: AttentionItem, frontApp: String?, focusedSession: String?) -> Bool {
        guard frontApp == itermBundle, let f = focusedSession, !f.isEmpty else { return false }
        return item.sessionId.caseInsensitiveCompare(f) == .orderedSame
    }

    /// Waiting before done, newest first, then by id so the order is stable.
    public static func ordered(_ items: [AttentionItem]) -> [AttentionItem] {
        items.sorted { a, b in
            if a.kind != b.kind { return a.kind == .waiting }
            if a.since != b.since { return a.since > b.since }
            return a.id < b.id
        }
    }

    public static func decide(_ input: BubbleInput) -> BubbleDecision {
        let byId = Dictionary(input.items.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var tracked = input.shown
        if let c = input.current { tracked.insert(c) }
        let hide = tracked.filter { id in
            guard let item = byId[id] else { return true }
            if input.seen[id] != nil { return true }
            return isLooking(at: item, frontApp: input.frontApp, focusedSession: input.focusedSession)
        }.sorted()

        let eligible = ordered(input.items.filter { item in
            input.seen[item.id] == nil
                && !isLooking(at: item, frontApp: input.frontApp, focusedSession: input.focusedSession)
                && item.since >= input.appStart - startGrace
        })
        let visible = input.current.flatMap { hide.contains($0) ? nil : $0 }
        let candidates = eligible.filter { !input.shown.contains($0.id) && $0.id != input.current }
        let away = input.locked || input.idleS >= idleLimit
        // In a terminal the user already sees the tabs, so nothing new pops up there.
        let busy = isTerminal(input.frontApp)

        var show: AttentionItem?
        if visible == nil && !away && !busy { show = candidates.first }
        let more = candidates.filter { $0.id != show?.id }.count
        return BubbleDecision(show: show, hide: hide, more: more)
    }
}
