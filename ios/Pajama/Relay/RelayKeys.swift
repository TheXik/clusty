import CryptoKit
import Foundation

// Room id, every key v2 derives, relay admission, the v2 pairing QR, the message 3 pairing payload, the
// SAS and the v2 auth strings. Spec: docs/relay-protocol.md sections 2, 3, 5, 7, 9.
// Reference: relay/client/src/keys.ts, pairing.ts, protocol.ts.

nonisolated enum RelayRole: String, Sendable {
    case bridge
    case phone
}

/// An Ed25519 admission key (32-byte seed). The relay stores only the public key, the verifier.
nonisolated struct AdmitKey: Sendable {
    let seed: Data
    let key: Curve25519.Signing.PrivateKey

    init(seed: Data) throws {
        self.seed = seed
        key = try Curve25519.Signing.PrivateKey(rawRepresentation: seed)
    }

    var verifier: Data { key.publicKey.rawRepresentation }

    func signAdmission(role: RelayRole, nonce: Data, room: Data) throws -> Data {
        try key.signature(for: RelayKeys.admitMessage(role: role, nonce: nonce, room: room))
    }
}

/// Everything derived from the phone's roomSecret for one room.
nonisolated struct RoomKeys: Sendable {
    let phoneAdmit: AdmitKey
    let pushEncKey: Data
    let collapseKey: Data
}

nonisolated enum RelayKeys {
    enum Failure: Error, Equatable { case badLength(String) }

    static let admitLabel = "clusty/v2 admit"

    /// roomId = SHA-256(lp("clusty-room") || lp(rs) || lp(pid)).
    static func roomId(rs: Data, pid: Data) throws -> Data {
        guard rs.count == 32 else { throw Failure.badLength("rs") }
        guard pid.count == 16 else { throw Failure.badLength("pid") }
        return Noise.sha256(try RelayBytes.lp("clusty-room") + RelayBytes.lps([rs, pid]))
    }

    /// RFC 5869 HKDF-SHA256 (not the Noise HKDF).
    static func derive(_ ikm: Data, salt: Data, info: String, length: Int = 32) -> Data {
        let k = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: ikm), salt: salt,
                                       info: Data(info.utf8), outputByteCount: length)
        return k.withUnsafeBytes { Data($0) }
    }

    static func bridgeAdmitKey(bridgeStaticSecret: Data, room: Data) throws -> AdmitKey {
        try AdmitKey(seed: derive(bridgeStaticSecret, salt: room, info: "clusty/v2 bridge-admit"))
    }

    static func pairAdmitKey(s: Data, room: Data) throws -> AdmitKey {
        try AdmitKey(seed: derive(s, salt: room, info: "clusty/v2 pair-admit"))
    }

    static func roomKeys(roomSecret: Data, room: Data) throws -> RoomKeys {
        guard roomSecret.count == 32 else { throw Failure.badLength("roomSecret") }
        return RoomKeys(phoneAdmit: try AdmitKey(seed: derive(roomSecret, salt: room, info: "clusty/v2 phone-admit")),
                        pushEncKey: derive(roomSecret, salt: room, info: "clusty/v2 push-enc"),
                        collapseKey: derive(roomSecret, salt: room, info: "clusty/v2 push-collapse"))
    }

    /// lp("clusty/v2 admit") || lp(role) || lp(nonce) || lp(roomId).
    static func admitMessage(role: RelayRole, nonce: Data, room: Data) throws -> Data {
        try RelayBytes.lps([Data(admitLabel.utf8), Data(role.rawValue.utf8), nonce, room])
    }

    static func verifyAdmission(verifier: Data, role: RelayRole, nonce: Data, room: Data, sig: Data) -> Bool {
        guard let pub = try? Curve25519.Signing.PublicKey(rawRepresentation: verifier),
              let msg = try? admitMessage(role: role, nonce: nonce, room: room) else { return false }
        return pub.isValidSignature(sig, for: msg)
    }

    // MARK: SAS and auth

    /// SHA-256(lp("clusty/v2 sas") || lp(h)), first 4 bytes big-endian, mod 1 000 000, 6 digits.
    static func sas(handshakeHash h: Data) -> String {
        let d = Noise.sha256((try? RelayBytes.lp("clusty/v2 sas") + RelayBytes.lp(h)) ?? Data())
        let n = RelayBytes.readU32be(d) % 1_000_000
        let s = String(n)
        return String(repeating: "0", count: 6 - s.count) + s
    }

    /// v1 auth with the certificate fingerprint replaced by hex(handshake hash) and a v2 prefix.
    static func authMessage(nonce: String, handshakeHash: Data, deviceId: String) -> String {
        "clusty-auth-v2|\(nonce)|\(RelayBytes.hex(handshakeHash))|\(deviceId)"
    }

    static func watchAuthMessage(nonce: String, handshakeHash: Data, deviceId: String) -> String {
        "clusty-watch-auth-v2|\(nonce)|\(RelayBytes.hex(handshakeHash))|\(deviceId)"
    }
}

// MARK: - Pairing QR v2

nonisolated enum RelayPairError: Error, Equatable, LocalizedError {
    case notAPairingLink
    case unsupportedVersion
    case missingOrRepeated(String)
    case badField(String)
    case badRelay
    case expired
    case expiryTooFar

    var errorDescription: String? {
        switch self {
        case .notAPairingLink: "That is not a Clusty pairing link."
        case .unsupportedVersion: "This pairing code needs a newer version of Clusty."
        case let .missingOrRepeated(k): "The pairing link has a missing or repeated “\(k)”. Run the pairing command again."
        case let .badField(k): "The pairing link has a broken “\(k)”. Run the pairing command again."
        case .badRelay: "The pairing link names a relay Clusty will not use. It must be a wss:// address."
        case .expired: "That code expired. Run the pairing command again, it is good for 5 minutes."
        case .expiryTooFar: "This pairing link claims to be valid for too long. Run the pairing command again."
        }
    }
}

/// `clusty://pair?v=2&relay=<url>&rs=<b64url 32 B>&pid=<b64url 16 B>&s=<b64url 32 B>&exp=<unix s>`.
nonisolated struct RelayPairOffer: Sendable, Equatable {
    var relay: URL
    /// Bridge static X25519 public key, pinned for this pairing.
    var rs: Data
    var pid: Data
    /// One-time pairing secret.
    var s: Data
    var exp: Int

    var expires: Date { Date(timeIntervalSince1970: TimeInterval(exp)) }
    var isExpired: Bool { expires < Date() }
    var room: Data { (try? RelayKeys.roomId(rs: rs, pid: pid)) ?? Data() }

    static func isV2(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().hasPrefix("clusty:")
    }

    init(string text: String, now: Int = Int(Date().timeIntervalSince1970)) throws {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let comps = URLComponents(string: trimmed), comps.scheme?.lowercased() == "clusty", comps.host == "pair",
              comps.path.isEmpty || comps.path == "/" else { throw RelayPairError.notAPairingLink }
        let items = comps.queryItems ?? []
        func one(_ k: String) throws -> String {
            let all = items.filter { $0.name == k }
            guard all.count == 1, let v = all[0].value else { throw RelayPairError.missingOrRepeated(k) }
            return v
        }
        guard try one("v") == "2" else { throw RelayPairError.unsupportedVersion }
        relay = try Self.checkRelay(try one("relay"))
        func bytes(_ k: String, _ n: Int) throws -> Data {
            let v = try one(k)
            guard let d = try? RelayBytes.fromB64urlStrict(v), d.count == n else { throw RelayPairError.badField(k) }
            return d
        }
        rs = try bytes("rs", 32)
        pid = try bytes("pid", 16)
        s = try bytes("s", 32)
        let e = try one("exp")
        guard (1...12).contains(e.count), e.utf8.allSatisfy({ (48...57).contains($0) }), let exp = Int(e) else { throw RelayPairError.badField("exp") }
        guard exp >= now else { throw RelayPairError.expired }
        guard exp <= now + 600 else { throw RelayPairError.expiryTooFar }
        self.exp = exp
    }

    /// wss:// only, ws:// for localhost development. No user info, query or fragment.
    static func checkRelay(_ s: String) throws -> URL {
        guard let c = URLComponents(string: s), let scheme = c.scheme?.lowercased(), let host = c.host?.lowercased(), !host.isEmpty,
              let url = c.url else { throw RelayPairError.badRelay }
        let local = ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)
        guard scheme == "wss" || (scheme == "ws" && local) else { throw RelayPairError.badRelay }
        guard c.user == nil, c.password == nil, c.query == nil, c.fragment == nil else { throw RelayPairError.badRelay }
        return url
    }

    /// `<relay>/v2/connect`.
    var connectURL: URL { Self.connectURL(relay: relay) }

    static func connectURL(relay: URL) -> URL {
        var c = URLComponents(url: relay, resolvingAgainstBaseURL: false)!
        var path = c.path
        while path.hasSuffix("/") { path.removeLast() }
        c.path = path + "/v2/connect"
        return c.url!
    }

    /// "1a2b 3c4d 5e6f 7a8b", the first 8 bytes of the bridge key, for the confirm sheet.
    var shortKey: String { String(RelayBytes.hex(rs).prefix(16)).chunkedBy4() }
}

nonisolated extension String {
    func chunkedBy4() -> String {
        var out: [String] = []
        var cur = ""
        for ch in self {
            cur.append(ch)
            if cur.count == 4 { out.append(cur); cur = "" }
        }
        if !cur.isEmpty { out.append(cur) }
        return out.joined(separator: " ")
    }
}

// MARK: - Message 3 pairing payload

nonisolated struct RelayPairInputs: Sendable {
    var name: String
    /// Secure Enclave P-256 keys, 65-byte X9.63 each.
    var pubkey: Data
    var approvalPubkey: Data
    var watchApprovalPubkey: Data
    var roomSecret: Data
}

nonisolated enum RelayPairing {
    enum Failure: Error, Equatable { case badKey(String), keysNotDistinct, badRoomSecret, badName }

    static let maxNameBytes = 100

    /// HMAC-SHA256(key = s, lp("clusty/v2 pair-mac") || lp(pid) || lp(rs) || lp(phoneStatic) || lp(pubkey) ||
    /// lp(approvalPubkey) || lp(watchApprovalPubkey) || lp(roomSecret) || lp(name)).
    static func mac(s: Data, pid: Data, rs: Data, phoneStatic: Data, _ k: RelayPairInputs) throws -> Data {
        Noise.hmac(s, try RelayBytes.lps([Data("clusty/v2 pair-mac".utf8), pid, rs, phoneStatic,
                                          k.pubkey, k.approvalPubkey, k.watchApprovalPubkey, k.roomSecret, Data(k.name.utf8)]))
    }

    /// A device name the bridge accepts: 1 to 100 UTF-8 bytes, cut on a character boundary.
    static func fitName(_ name: String) -> String {
        var out = ""
        for ch in name {
            if out.utf8.count + String(ch).utf8.count > maxNameBytes { break }
            out.append(ch)
        }
        return out.isEmpty ? "iPhone" : out
    }

    static func check(_ k: RelayPairInputs) throws {
        for (n, v) in [("pubkey", k.pubkey), ("approvalPubkey", k.approvalPubkey), ("watchApprovalPubkey", k.watchApprovalPubkey)] {
            guard v.count == 65, v.first == 0x04 else { throw Failure.badKey(n) }
        }
        guard k.pubkey != k.approvalPubkey, k.pubkey != k.watchApprovalPubkey, k.approvalPubkey != k.watchApprovalPubkey else {
            throw Failure.keysNotDistinct
        }
        guard k.roomSecret.count == 32 else { throw Failure.badRoomSecret }
        guard (1...maxNameBytes).contains(k.name.utf8.count) else { throw Failure.badName }
    }

    /// The message 3 payload bytes (JSON, UTF-8).
    static func payload(offer: RelayPairOffer, phoneStatic: Data, _ k: RelayPairInputs) throws -> Data {
        try check(k)
        let mac = try mac(s: offer.s, pid: offer.pid, rs: offer.rs, phoneStatic: phoneStatic, k)
        let obj: [String: Any] = [
            "t": "pair", "v": 2, "name": k.name,
            "pubkey": k.pubkey.base64EncodedString(),
            "approvalPubkey": k.approvalPubkey.base64EncodedString(),
            "watchApprovalPubkey": k.watchApprovalPubkey.base64EncodedString(),
            "roomSecret": RelayBytes.b64url(k.roomSecret),
            "mac": mac.base64EncodedString(),
        ]
        return try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])
    }
}
