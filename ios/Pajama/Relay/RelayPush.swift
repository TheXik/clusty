import CryptoKit
import Foundation
import Security

// End-to-end encrypted push content (docs/relay-protocol.md section 11). The bridge seals, the
// Notification Service Extension opens. Shared by the app (stores the keys) and the extension (reads them).

nonisolated struct RelayPushContent: Codable, Sendable, Equatable {
    var title: String
    /// Project and branch of the session ("phone-agent · feat/x"), docs/attention.md section 2. Optional:
    /// a bridge without labels leaves it out and it decodes as nil.
    var subtitle: String? = nil
    var body: String
    /// Opaque ids for deep links: sessionId, tabId, machineId, ...
    var ids: [String: String]?
    var category: String?
    var thread: String?
    var quiet: Bool?
    /// A waiting Claude prompt's tool, command preview, hash and read-only verdict ("push.prompt").
    /// Only inside the sealed body, never in a direct (v1) push. PromptPush decides what it allows.
    var prompt: PromptPush.Info? = nil
}

nonisolated enum RelayPush {
    enum Failure: Error { case badCiphertext, tooLarge }

    static let version: UInt8 = 0x02
    static let label = "clusty/v2 push"
    static let ctMax = 3072
    static let ptMax = (ctMax * 3) / 4 - 1 - 12 - 16

    static func ad(room: Data) throws -> Data { try RelayBytes.lps([Data(label.utf8), room]) }

    /// b64url(0x02 || nonce(12) || ciphertext || tag(16)). The phone never seals in the app, only the
    /// test runners do (to check the bridge can open what this code would produce).
    static func seal(pushEncKey: Data, room: Data, plaintext: Data, nonce: Data = RelayBytes.random(12)) throws -> String {
        guard plaintext.count <= ptMax else { throw Failure.tooLarge }
        let box = try ChaChaPoly.seal(plaintext, using: SymmetricKey(data: pushEncKey), nonce: ChaChaPoly.Nonce(data: nonce),
                                      authenticating: ad(room: room))
        return RelayBytes.b64url(Data([version]) + nonce + box.ciphertext + box.tag)
    }

    /// Opens `c` with one room's key. Throws when the key or room is wrong (the AEAD check).
    static func open(pushEncKey: Data, room: Data, sealed: String) throws -> Data {
        guard sealed.utf8.count <= ctMax, let b = try? RelayBytes.fromB64Lenient(sealed), b.count >= 1 + 12 + 16, b.first == version else {
            throw Failure.badCiphertext
        }
        let bytes = RelayBytes.rebased(b)
        let nonce = try ChaChaPoly.Nonce(data: bytes.subdata(in: 1..<13))
        let ct = bytes.subdata(in: 13..<(bytes.count - 16))
        let tag = bytes.subdata(in: (bytes.count - 16)..<bytes.count)
        let box = try ChaChaPoly.SealedBox(nonce: nonce, ciphertext: ct, tag: tag)
        return try ChaChaPoly.open(box, using: SymmetricKey(data: pushEncKey), authenticating: ad(room: room))
    }

    /// Tries every known room until one opens the box.
    static func open(_ sealed: String, rooms: [RelayPushKey]) -> RelayPushContent? {
        for r in rooms {
            guard let pt = try? open(pushEncKey: r.pushEncKey, room: r.room, sealed: sealed) else { continue }
            return try? JSONDecoder().decode(RelayPushContent.self, from: pt)
        }
        return nil
    }

    /// b64url(first 16 bytes of HMAC-SHA256(collapseKey, key)), 22 characters.
    static func collapseId(collapseKey: Data, key: String) -> String {
        RelayBytes.b64url(Noise.hmac(collapseKey, Data(key.utf8)).prefix(16))
    }
}

/// One room's push key, readable by the Notification Service Extension.
nonisolated struct RelayPushKey: Codable, Sendable, Equatable {
    var room: Data
    var pushEncKey: Data
}

/// The push key of a direct (Tailscale, v1) machine, docs/attention.md section 3. The phone makes it once
/// per machine and sends the same pair with every `push.register` kind "alert", so the bridge can seal that
/// machine's alerts like a relay push. It lives in the same Keychain list as the relay rooms' keys.
nonisolated enum DirectPushKey {
    static let label = "clusty direct push"

    /// First 16 bytes of SHA-256("clusty direct push" || machineId).
    static func room(machineId: String) -> Data {
        Data(Data(SHA256.hash(data: Data(label.utf8) + Data(machineId.utf8))).prefix(16))
    }

    /// The stored key for this machine's room, else a new random one, stored first. Nil when the Keychain
    /// refuses the new key: a pair the extension cannot read would turn every alert into the generic text.
    static func forMachine(machineId: String) -> RelayPushKey? {
        let room = room(machineId: machineId)
        if let k = RelayPushKeyStore.load().first(where: { $0.room == room }), k.pushEncKey.count == 32 { return k }
        let key = RelayPushKey(room: room, pushEncKey: RelayBytes.random(32))
        do { try RelayPushKeyStore.upsert(key) } catch { return nil }
        return key
    }
}

/// The push keys of every relay room, one Keychain item in the access group the app and the extension share.
/// This-device-only and readable after the first unlock, because pushes arrive on a locked iPhone.
nonisolated enum RelayPushKeyStore {
    static let service = "com.lukashellesch.pajama"
    static let account = "relay-push-keys"

    /// `$(AppIdentifierPrefix)com.lukashellesch.pajama.shared`, from the Info.plist of the app or the extension.
    static var accessGroup: String? {
        guard let g = Bundle.main.object(forInfoDictionaryKey: "ClustyKeychainGroup") as? String,
              !g.isEmpty, !g.hasPrefix("$(") else { return nil }
        return g
    }

    private static func base() -> [String: Any] {
        var q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        if let g = accessGroup { q[kSecAttrAccessGroup as String] = g }
        return q
    }

    static func load() -> [RelayPushKey] {
        var q = base()
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return [] }
        return (try? JSONDecoder().decode([RelayPushKey].self, from: d)) ?? []
    }

    static func save(_ keys: [RelayPushKey]) throws {
        let data = try JSONEncoder().encode(keys)
        let update: [String: Any] = [kSecValueData as String: data,
                                     kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        let st = SecItemUpdate(base() as CFDictionary, update as CFDictionary)
        if st == errSecSuccess { return }
        guard st == errSecItemNotFound else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(st)) }
        var add = base()
        add.merge(update) { $1 }
        let added = SecItemAdd(add as CFDictionary, nil)
        guard added == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(added)) }
    }

    static func upsert(_ key: RelayPushKey) throws {
        var all = load().filter { $0.room != key.room }
        all.append(key)
        try save(all)
    }

    /// Drops the keys of rooms no paired machine uses.
    static func prune(keepingRooms rooms: Set<Data>) {
        let all = load()
        let kept = all.filter { rooms.contains($0.room) }
        if kept.count != all.count { try? save(kept) }
    }

    static func remove(room: Data) {
        let all = load()
        let kept = all.filter { $0.room != room }
        if kept.count != all.count { try? save(kept) }
    }
}
