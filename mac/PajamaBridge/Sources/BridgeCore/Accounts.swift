import Foundation

// Which Claude subscription a terminal tab uses. Pure parsing here, the app does the I/O timing.
// Only the non-secret `oauthAccount` block of .claude.json is read. Never the Keychain,
// .credentials.json or any token field.

public enum ProcEnv {
    /// Environment of a process of this user, read with sysctl KERN_PROCARGS2. Nil when not readable.
    public static func environment(pid: Int32) -> [String: String]? {
        var mib: [Int32] = [CTL_KERN, KERN_ARGMAX]
        var argmax: Int32 = 0
        var size = MemoryLayout<Int32>.size
        guard sysctl(&mib, 2, &argmax, &size, nil, 0) == 0, argmax > 0 else { return nil }
        var buf = [UInt8](repeating: 0, count: Int(argmax))
        mib = [CTL_KERN, KERN_PROCARGS2, pid]
        size = buf.count
        guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0 else { return nil }
        return parseProcArgs2(Array(buf.prefix(size)))
    }

    /// KERN_PROCARGS2 layout: argc (Int32), exec path, NUL padding, argv[argc], then env strings.
    public static func parseProcArgs2(_ b: [UInt8]) -> [String: String]? {
        guard b.count >= 4 else { return nil }
        let argc = Int(b[0]) | Int(b[1]) << 8 | Int(b[2]) << 16 | Int(b[3]) << 24
        var i = 4
        func nextString() -> String? {
            guard i < b.count else { return nil }
            let start = i
            while i < b.count && b[i] != 0 { i += 1 }
            let s = String(decoding: b[start..<i], as: UTF8.self)
            i += 1
            return s
        }
        guard nextString() != nil else { return nil } // exec path
        while i < b.count && b[i] == 0 { i += 1 }
        for _ in 0..<argc { guard nextString() != nil else { return nil } }
        var env: [String: String] = [:]
        while let s = nextString(), !s.isEmpty {
            guard let eq = s.firstIndex(of: "="), eq != s.startIndex else { continue }
            env[String(s[..<eq])] = String(s[s.index(after: eq)...])
        }
        return env
    }

    /// `w1t13p0:E59B21E5-...` gives the session UUID iTerm2 reports as `unique id`.
    public static func sessionUUID(fromItermSessionID v: String?) -> String? {
        guard let v, let colon = v.lastIndex(of: ":") else { return nil }
        let id = String(v[v.index(after: colon)...])
        return id.isEmpty ? nil : id.uppercased()
    }
}

public struct OAuthAccount: Equatable, Sendable {
    public var accountUuid: String?
    public var emailAddress: String?
    public var organizationName: String?
    public var organizationType: String?
    public var billingType: String?
    public var seatTier: String?
    public var userRateLimitTier: String?
    public var organizationRateLimitTier: String?

    public init(accountUuid: String? = nil, emailAddress: String? = nil, organizationName: String? = nil,
                organizationType: String? = nil, billingType: String? = nil, seatTier: String? = nil,
                userRateLimitTier: String? = nil, organizationRateLimitTier: String? = nil) {
        self.accountUuid = accountUuid
        self.emailAddress = emailAddress
        self.organizationName = organizationName
        self.organizationType = organizationType
        self.billingType = billingType
        self.seatTier = seatTier
        self.userRateLimitTier = userRateLimitTier
        self.organizationRateLimitTier = organizationRateLimitTier
    }

    /// Takes only the `oauthAccount` object, every other key of the file is ignored.
    public static func parse(claudeJSON data: Data) -> OAuthAccount? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let o = root["oauthAccount"] as? [String: Any] else { return nil }
        func s(_ k: String) -> String? { (o[k] as? String).flatMap { $0.isEmpty ? nil : $0 } }
        let a = OAuthAccount(accountUuid: s("accountUuid"), emailAddress: s("emailAddress"),
                             organizationName: s("organizationName"), organizationType: s("organizationType"),
                             billingType: s("billingType"), seatTier: s("seatTier"), userRateLimitTier: s("userRateLimitTier"),
                             organizationRateLimitTier: s("organizationRateLimitTier"))
        return a.accountUuid == nil && a.emailAddress == nil ? nil : a
    }

    /// Short plan name, the same rule as the bridge (bridge/src/usage/detect.ts planOf):
    /// "Max 5x" from a rate limit tier like default_claude_max_5x, else from the organization type.
    public var plan: String? {
        for t in [userRateLimitTier, organizationRateLimitTier].compactMap({ $0 }) {
            if let r = t.range(of: #"claude_max_(\d{1,3})x"#, options: .regularExpression) {
                let digits = t[r].dropFirst("claude_max_".count).dropLast()
                return "Max \(digits)x"
            }
        }
        let byType = ["claude_max": "Max", "claude_pro": "Pro", "claude_team": "Team", "claude_enterprise": "Enterprise"]
        return organizationType.flatMap { byType[$0] }
    }
}

public struct RegistryEntry: Equatable, Sendable {
    public let id: String
    public let label: String
    public let dir: String?
}

public enum AccountRegistry {
    /// ~/.pajama/accounts.json: `{accounts: [{id, label, dir}]}` or a bare array, `configDir` also accepted.
    public static func parse(_ data: Data) -> [RegistryEntry] {
        guard let raw = try? JSONSerialization.jsonObject(with: data) else { return [] }
        let list = (raw as? [[String: Any]]) ?? ((raw as? [String: Any])?["accounts"] as? [[String: Any]]) ?? []
        return list.compactMap { e in
            guard let id = e["id"] as? String, !id.isEmpty else { return nil }
            let label = (e["label"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? id
            let dir = (e["dir"] as? String) ?? (e["configDir"] as? String)
            return RegistryEntry(id: id, label: label, dir: dir.map(normalize))
        }
    }

    public static func load(pajamaHome: String) -> [RegistryEntry] {
        let file = (pajamaHome as NSString).appendingPathComponent("accounts.json")
        guard let data = FileManager.default.contents(atPath: file) else { return [] }
        return parse(data)
    }

    static func normalize(_ p: String) -> String {
        var s = (p as NSString).expandingTildeInPath
        while s.count > 1 && s.hasSuffix("/") { s.removeLast() }
        return s
    }
}

public struct AccountInfo: Equatable, Sendable {
    /// Registry id, "main" for the default ~/.claude, nil for an unregistered folder.
    public let id: String?
    public let label: String
    public let email: String?
    public let plan: String?
    /// 0 to 1, stable per account.
    public let hue: Double
}

public enum AccountResolver {
    /// The default config is ~/.claude with its account file at ~/.claude.json.
    public static func claudeJSONPath(configDir: String?, home: String) -> String {
        if let d = configDir.map(AccountRegistry.normalize), !d.isEmpty, d != "\(home)/.claude" {
            return (d as NSString).appendingPathComponent(".claude.json")
        }
        return (home as NSString).appendingPathComponent(".claude.json")
    }

    public static func resolve(configDir: String?, oauth: OAuthAccount?, registry: [RegistryEntry], home: String) -> AccountInfo {
        let dir = configDir.map(AccountRegistry.normalize).flatMap { $0.isEmpty || $0 == "\(home)/.claude" ? nil : $0 }
        let entry: RegistryEntry?
        if let dir {
            entry = registry.first { $0.dir == dir }
        } else {
            entry = registry.first { $0.id == "main" || $0.dir == "\(home)/.claude" }
        }
        let id = entry?.id ?? (dir == nil ? "main" : nil)
        let emailUser = oauth?.emailAddress.flatMap { $0.split(separator: "@").first.map(String.init) }
        let label = entry?.label ?? emailUser ?? id ?? "unknown"
        let seed = oauth?.accountUuid ?? oauth?.emailAddress ?? dir ?? "main"
        return AccountInfo(id: id, label: label, email: oauth?.emailAddress, plan: oauth?.plan, hue: hue(seed))
    }

    /// FNV-1a, so the colour stays the same across launches.
    public static func hue(_ seed: String) -> Double {
        var h: UInt64 = 0xcbf29ce484222325
        for b in seed.utf8 { h = (h ^ UInt64(b)) &* 0x100000001b3 }
        return Double(h % 360) / 360
    }
}

public struct UsageWindow: Equatable, Sendable {
    public let pct: Double
    public let resetsAt: Date?
}

public struct UsageSnapshot: Equatable, Sendable {
    public let fiveHour: UsageWindow?
    public let sevenDay: UsageWindow?
    public let updatedAt: Date?

    /// ~/.pajama/usage/<id>.json: `{rate_limits: {five_hour: {used_percentage, resets_at}, seven_day}, ts}`.
    /// resets_at is in seconds, ts in milliseconds.
    public static func parse(_ data: Data) -> UsageSnapshot? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        let rl = root["rate_limits"] as? [String: Any] ?? [:]
        func win(_ k: String) -> UsageWindow? {
            guard let w = rl[k] as? [String: Any], let p = (w["used_percentage"] as? NSNumber)?.doubleValue,
                  p.isFinite, p >= 0, p <= 1000 else { return nil }
            let r = (w["resets_at"] as? NSNumber)?.doubleValue
            return UsageWindow(pct: p, resetsAt: r.flatMap { $0 > 0 && $0 < 1e11 ? Date(timeIntervalSince1970: $0) : nil })
        }
        let ts = (root["ts"] as? NSNumber)?.doubleValue
        let s = UsageSnapshot(fiveHour: win("five_hour"), sevenDay: win("seven_day"),
                              updatedAt: ts.flatMap { $0 > 0 ? Date(timeIntervalSince1970: $0 / 1000) : nil })
        return s.fiveHour == nil && s.sevenDay == nil ? nil : s
    }

    public static func load(pajamaHome: String, id: String) -> UsageSnapshot? {
        guard id.range(of: "^[a-z0-9][a-z0-9-]{0,31}$", options: .regularExpression) != nil else { return nil }
        let file = (pajamaHome as NSString).appendingPathComponent("usage/\(id).json")
        guard let data = FileManager.default.contents(atPath: file), data.count < 64 * 1024 else { return nil }
        return parse(data)
    }

    /// "5h 42% · resets 14:10 · 7d 18%"
    public func line(timeZone: TimeZone = .current) -> String? {
        var parts: [String] = []
        if let f = fiveHour {
            var s = "5h \(Int(f.pct.rounded()))%"
            if let r = f.resetsAt {
                let fmt = DateFormatter()
                fmt.dateFormat = "HH:mm"
                fmt.timeZone = timeZone
                s += " · resets \(fmt.string(from: r))"
            }
            parts.append(s)
        }
        if let w = sevenDay { parts.append("7d \(Int(w.pct.rounded()))%") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}
