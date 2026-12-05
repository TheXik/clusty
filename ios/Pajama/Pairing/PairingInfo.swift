import CryptoKit
import Foundation
import Security

/// Parsed `pajama://pair?h=<magicdns>&ip=<100.x>&p=7878&fp=<sha256 hex>&s=<secret b64url>&exp=<unix>`.
nonisolated struct PairingOffer: Sendable, Equatable {
    var host: String
    var ip: String?
    var port: Int
    var fingerprint: String
    var secret: Data
    var expires: Date

    var isExpired: Bool { expires < Date() }

    init(url: URL) throws {
        guard url.scheme?.lowercased() == "pajama", url.host() == "pair" || url.path().contains("pair") else {
            throw PairingError.notAPairingLink
        }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        func q(_ k: String) -> String? { items.first { $0.name == k }?.value }
        guard let h = q("h"), !h.isEmpty else { throw PairingError.missing("h") }
        guard let fp = q("fp").map(Self.normalizeFingerprint), fp.count == 64 else { throw PairingError.missing("fp") }
        guard let s = q("s"), let secret = Data(base64URL: s), secret.count >= 16 else { throw PairingError.missing("s") }
        guard let exp = q("exp").flatMap(Double.init) else { throw PairingError.missing("exp") }
        // Only ever pair with a Mac on the tailnet: a MagicDNS name or a Tailscale CGNAT address.
        let host = h.lowercased()
        guard host.hasSuffix(".ts.net") || Self.isTailscaleIP(host) else { throw PairingError.notTailnet(h) }
        let ip = q("ip").flatMap { $0.isEmpty ? nil : $0 }
        if let ip, !Self.isTailscaleIP(ip) { throw PairingError.notTailnet(ip) }
        self.host = host
        self.ip = ip
        port = q("p").flatMap(Int.init) ?? 7878
        fingerprint = fp
        self.secret = secret
        expires = Date(timeIntervalSince1970: exp)
        // `pajama pair` codes live 5 minutes. A far-future expiry means a forged or replayed link.
        guard exp <= Date().timeIntervalSince1970 + 600 else { throw PairingError.badExpiry }
    }


    /// 100.64.0.0/10, the range Tailscale assigns.
    static func isTailscaleIP(_ s: String) -> Bool {
        let parts = s.split(separator: ".").compactMap { UInt8($0) }
        guard parts.count == 4, s.split(separator: ".").count == 4 else { return false }
        return parts[0] == 100 && (64...127).contains(parts[1])
    }

    /// Fingerprint as shown to the user: first 16 hex chars in groups of 4.
    var shortFingerprint: String { String(fingerprint.prefix(16)).chunked(4).joined(separator: " ") }

    var macName: String { host.split(separator: ".").first.map(String.init) ?? host }

    init(string: String) throws {
        let trimmed = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed) else { throw PairingError.notAPairingLink }
        try self.init(url: url)
    }

    static func normalizeFingerprint(_ s: String) -> String {
        s.lowercased().filter { $0.isHexDigit }
    }

    /// `mac = HMAC-SHA256(key: secret, message: pubkey || approvalPubkey || watchApprovalPubkey)` (x963 each), base64.
    func mac(_ keys: PairKeys) -> String {
        let code = HMAC<SHA256>.authenticationCode(for: keys.pubkey + keys.approval + keys.watch, using: SymmetricKey(data: secret))
        return Data(code).base64EncodedString()
    }

    /// 6-digit code shown on both the Mac and the phone so the user can check they match:
    /// sha256("pajama-sas-v1|fp|b64(pub)|b64(approvalPub)|b64url(secret)"), first 4 bytes big-endian mod 1e6.
    func sas(_ keys: PairKeys) -> String {
        let msg = "pajama-sas-v1|\(fingerprint)|\(keys.pubkey.base64EncodedString())|\(keys.approval.base64EncodedString())|\(keys.watch.base64EncodedString())|\(secret.base64URLString)"
        let h = Array(SHA256.hash(data: Data(msg.utf8)))
        let n = (UInt32(h[0]) << 24) | (UInt32(h[1]) << 16) | (UInt32(h[2]) << 8) | UInt32(h[3])
        let code = String(n % 1_000_000)
        return String(repeating: "0", count: 6 - code.count) + code
    }
}

/// The three public keys registered at pairing (x963).
nonisolated struct PairKeys: Sendable {
    var pubkey: Data
    var approval: Data
    var watch: Data
}

/// What survives pairing, one per machine. Not secret (the device keys are), but kept in the Keychain anyway.
nonisolated struct PairedMac: Codable, Sendable, Equatable {
    var host: String
    var ip: String?
    var port: Int
    var fingerprint: String
    var deviceId: String
    var pairedAt: Date
    /// The bridge's own name for itself (`hello.machine.name`, e.g. "Mac", "Devbox"). Optional so
    /// records saved before multi-machine support still decode.
    var machineName: String?
    /// Set for a machine paired through the hosted relay (v2, no Tailscale). Nil for a direct (v1) pairing.
    /// For a relay pairing `fingerprint` is hex(rs), the bridge's pinned Noise static key, and `host` is
    /// "relay-" plus its first 8 hex, so two machines on one relay never look like the same endpoint.
    var relay: RelayLinkInfo? = nil

    /// Same id the bridge sends as `machine.id`. Direct: the first 16 hex of the pinned certificate
    /// fingerprint. Relay: the id the bridge sent inside the pairing's Noise channel, pinned then.
    var machineId: String { relay?.machineId ?? String(PairingOffer.normalizeFingerprint(fingerprint).prefix(16)) }

    var isRelay: Bool { relay != nil }

    /// Endpoints to try, MagicDNS first (wakes Tailscale VPN On Demand), raw tailnet IP second.
    var hosts: [String] { [host] + (ip.map { [$0] } ?? []) }

    var shortName: String { host.split(separator: ".").first.map(String.init) ?? host }

    /// What the UI calls this machine.
    var displayName: String { MachineName.clean(machineName) ?? shortName }
}

/// What a relay (v2) pairing keeps besides the device keys. Not secret: the room secrets are in
/// RelayRoomSecrets, the push key in RelayPushKeyStore.
nonisolated struct RelayLinkInfo: Codable, Sendable, Equatable {
    /// Relay base URL from the QR (`wss://`).
    var relay: String
    /// Bridge static X25519 public key, b64url. The only thing that authenticates the bridge.
    var rs: String
    /// Pairing id, b64url (room id and Noise prologue).
    var pid: String
    /// `hello.machine.id` received over the paired Noise channel (16 lowercase hex).
    var machineId: String

    static func isMachineId(_ s: String?) -> Bool {
        guard let s else { return false }
        return s.count == 16 && s.allSatisfy { $0.isHexDigit && !$0.isUppercase }
    }
}

/// The per-room secrets of a relay pairing: the phone's Noise static secret and the roomSecret (the root of
/// the phone admission key and the push keys). This-device-only, readable after the first unlock so the
/// background watch connection can use them. One Keychain item per slot.
nonisolated struct RelayRoomSecrets: Codable, Sendable {
    var noiseStatic: Data
    var roomSecret: Data

    static func account(slot: String) -> String { slot.isEmpty ? "relay-room" : "relay-room.\(slot)" }

    static func load(slot: String) -> RelayRoomSecrets? {
        Keychain.get(account(slot: slot)).flatMap { try? JSONDecoder().decode(RelayRoomSecrets.self, from: $0) }
    }

    func save(slot: String) throws {
        try Keychain.set(try JSONEncoder().encode(self), for: Self.account(slot: slot),
                         accessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
    }

    static func delete(slot: String) { Keychain.delete(account(slot: slot)) }
}

/// Machine names reach the UI and the lock screen: plain and short, like the bridge's machineLabel.
nonisolated enum MachineName {
    /// What the UI calls each machine, by slot. A unique name is shown as it is. Names come from the
    /// bridge, so when two machines share one, EVERY one of them is labeled with the short host from its
    /// pairing link ("Mac (macbook-air)"), which no bridge can change: a machine that renames itself can
    /// never take over another machine's label in a menu or a Face ID prompt.
    static func labels(_ machines: [(slot: String, name: String, host: String)]) -> [String: String] {
        var out: [String: String] = [:]
        let byName = Dictionary(grouping: machines, by: { $0.name.lowercased() })
        for (_, group) in byName {
            for m in group { out[m.slot] = group.count == 1 ? m.name : "\(m.name) (\(shortHost(m.host)))" }
        }
        return out
    }

    /// "macbook-air" for "macbook-air.tail0000.ts.net".
    static func shortHost(_ host: String) -> String {
        host.split(separator: ".").first.map(String.init) ?? host
    }

    static func clean(_ s: String?) -> String? {
        guard let s else { return nil }
        let kept = String(s.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) && $0.isASCII || " ._-".unicodeScalars.contains($0) })
            .trimmingCharacters(in: .whitespaces)
        return kept.isEmpty ? nil : String(kept.prefix(20))
    }
}

/// The paired machines. Each one has a slot: "" is the machine paired before multi-machine support
/// (account "paired-mac", original key names), others get a random 8-hex slot ("paired-mac.<slot>",
/// "<key role>.<slot>"). The slot list lives in "paired-slots". Without that list an existing
/// "paired-mac" means slot "" only, so an upgrade keeps the Mac pairing with no re-pair.
nonisolated enum MachineStore {
    static let slotsAccount = "paired-slots"

    static func account(slot: String) -> String { slot.isEmpty ? "paired-mac" : "paired-mac.\(slot)" }

    static func isValidSlot(_ s: String) -> Bool {
        s.isEmpty || (s.count == 8 && s.allSatisfy { $0.isHexDigit && !$0.isUppercase })
    }

    /// Pure: the slot list from the stored list (if any) and whether the legacy record exists.
    static func slots(listData: Data?, legacyExists: Bool) -> [String] {
        if let listData, let list = try? JSONDecoder().decode([String].self, from: listData) {
            var seen = Set<String>()
            return list.filter { isValidSlot($0) && seen.insert($0).inserted }
        }
        return legacyExists ? [""] : []
    }

    static func newSlot(existing: [String]) -> String {
        for _ in 0..<16 {
            let s = (0..<4).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
            if !existing.contains(s) { return s }
        }
        return UUID().uuidString.lowercased().filter(\.isHexDigit).prefix(8).description
    }

    static func loadSlots() -> [String] {
        slots(listData: Keychain.get(slotsAccount), legacyExists: Keychain.get(account(slot: "")) != nil)
    }

    static func saveSlots(_ slots: [String]) throws {
        try Keychain.set(try JSONEncoder().encode(slots.filter(isValidSlot)), for: slotsAccount)
    }

    static func load(slot: String) -> PairedMac? {
        Keychain.get(account(slot: slot)).flatMap { try? JSONDecoder().decode(PairedMac.self, from: $0) }
    }

    /// Every slot with a readable record, in list order.
    static func loadAll() -> [(slot: String, mac: PairedMac)] {
        loadSlots().compactMap { s in load(slot: s).map { (s, $0) } }
    }

    /// The slot list for a write. A Keychain read error (not "absent") aborts the write, so a
    /// transient failure can never rewrite the list and drop other machines.
    private static func slotsForWrite() throws -> [String] {
        let list: Data?
        switch Keychain.read(slotsAccount) {
        case let .found(d): list = d
        case .notFound: list = nil
        case let .failed(st): throw Keychain.KeychainError.status(st)
        }
        let legacy: Bool
        switch Keychain.read(account(slot: "")) {
        case .found: legacy = true
        case .notFound: legacy = false
        case let .failed(st): throw Keychain.KeychainError.status(st)
        }
        return slots(listData: list, legacyExists: legacy)
    }

    static func save(_ mac: PairedMac, slot: String) throws {
        guard isValidSlot(slot) else { throw Keychain.KeychainError.status(errSecParam) }
        var list = try slotsForWrite()
        try Keychain.set(try JSONEncoder().encode(mac), for: account(slot: slot))
        if !list.contains(slot) {
            list.append(slot)
            try saveSlots(list)
        }
    }

    /// Removes one machine's record (its keys are deleted separately with DeviceKey.resetAll(slot:)).
    static func forget(slot: String) {
        Keychain.delete(account(slot: slot))
        if let list = try? slotsForWrite() { try? saveSlots(list.filter { $0 != slot }) }
    }

    /// Every slot with a readable record, or nil when the Keychain could not be read (device locked,
    /// app woken in the background). nil must never be taken for "nothing paired".
    static func loadAllChecked() -> [(slot: String, mac: PairedMac)]? {
        guard let list = try? slotsForWrite() else { return nil }
        var out: [(slot: String, mac: PairedMac)] = []
        for s in list {
            switch Keychain.read(account(slot: s)) {
            case let .found(d): if let m = try? JSONDecoder().decode(PairedMac.self, from: d) { out.append((s, m)) }
            case .notFound: break
            case .failed: return nil
            }
        }
        return out
    }

    /// Two records are the same machine only when everything this iPhone verified at pairing matches:
    /// the full pinned certificate fingerprint AND the endpoint (host and port). Nothing a bridge sends
    /// later (hello.machine.id, its name) can make two slots match, so it can never get another
    /// machine's pairing deleted. A certificate rotation is handled at pairing, confirmed by the code.
    static func sameMachine(_ a: PairedMac, _ b: PairedMac) -> Bool {
        PairingOffer.normalizeFingerprint(a.fingerprint) == PairingOffer.normalizeFingerprint(b.fingerprint)
            && a.host.lowercased() == b.host.lowercased() && a.port == b.port
    }

    /// One slot per machine. Keeps the newest pairing of each machine (the one whose device key the
    /// bridge knows last) and maps every dropped slot to the slot that replaces it. Pure.
    static func dedupe(_ records: [(slot: String, mac: PairedMac)]) -> (keep: [(slot: String, mac: PairedMac)], replacedBy: [String: String]) {
        var keepers: [(slot: String, mac: PairedMac)] = []
        var replacedBy: [String: String] = [:]
        for r in records.sorted(by: { $0.mac.pairedAt > $1.mac.pairedAt }) {
            if let k = keepers.first(where: { sameMachine($0.mac, r.mac) }) {
                replacedBy[r.slot] = k.slot
            } else {
                keepers.append(r)
            }
        }
        // The kept records stay in their stored order (the order the machine menu shows).
        let keep = records.filter { r in replacedBy[r.slot] == nil }
        return (keep, replacedBy)
    }
}

nonisolated enum PairingError: LocalizedError, Equatable {
    case notAPairingLink
    case missing(String)
    case expired
    case notTailnet(String)
    case badExpiry
    case answeredTooSoon

    var errorDescription: String? {
        switch self {
        case .notAPairingLink: "That is not a Clusty pairing link."
        case let .missing(k): "The pairing link is missing “\(k)”. Run `pajama pair` again."
        case .expired: "That code expired. Run `pajama pair` again, it is good for 5 minutes."
        case .answeredTooSoon: "That machine accepted before you typed the code, so it may not be yours. Nothing was saved."
        case .badExpiry: "This pairing link claims to be valid for too long. Run `pajama pair` again."
        case let .notTailnet(h): "“\(h)” is not a Tailscale address. Clusty only pairs with a computer on your tailnet."
        }
    }
}

nonisolated extension Data {
    init?(base64URL s: String) {
        var b = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while b.count % 4 != 0 { b += "=" }
        self.init(base64Encoded: b)
    }

    var hexString: String { map { String(format: "%02x", $0) }.joined() }

    /// Unpadded base64url, like Node's `toString("base64url")`.
    var base64URLString: String {
        base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}

nonisolated extension String {
    func chunked(_ n: Int) -> [String] {
        stride(from: 0, to: count, by: n).map { i in
            let a = index(startIndex, offsetBy: i)
            let b = index(a, offsetBy: n, limitedBy: endIndex) ?? endIndex
            return String(self[a..<b])
        }
    }
}
