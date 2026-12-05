import CryptoKit
import Foundation

/// A P-256 signing key as the wire protocol sees it. `DeviceKey` (Secure Enclave) is the app's,
/// `SoftwareSigningKey` serves the simulator fallback, the macOS harness and the protocol checks.
nonisolated protocol SigningKey: Sendable {
    /// 65-byte X9.63 uncompressed public key (`04||X||Y`).
    var publicKeyX963: Data { get }
    /// ECDSA-P256-SHA256 signature, DER encoded.
    func sign(_ message: Data) throws -> Data
}

nonisolated extension SigningKey {
    /// Strings are signed as UTF-8 (PLAN Clarifications).
    func sign(_ message: String) throws -> Data { try sign(Data(message.utf8)) }
}

/// A CryptoKit software key. Never used for a paired iPhone outside the simulator.
nonisolated struct SoftwareSigningKey: SigningKey {
    let key: P256.Signing.PrivateKey

    init(_ key: P256.Signing.PrivateKey = P256.Signing.PrivateKey()) { self.key = key }

    var publicKeyX963: Data { key.publicKey.x963Representation }
    func sign(_ message: Data) throws -> Data { try key.signature(for: message).derRepresentation }
}

/// The exact strings each signature covers. Must match `bridge/src/server/auth.ts` byte for byte,
/// checked against the bridge by `ios/Tests/Protocol/run.sh`.
nonisolated enum WireMessage {
    /// `"pajama-auth-v1|" + nonce + "|" + fp + "|" + deviceId`, signed with the auth key.
    static func auth(nonce: String, fingerprint: String, deviceId: String) -> String {
        "pajama-auth-v1|\(nonce)|\(fingerprint)|\(deviceId)"
    }

    /// `"pajama-watch-auth-v1|" + nonce + "|" + fp + "|" + deviceId`, signed with the watch key. The bridge
    /// then allows only what the watch does (bridge/src/server/watchscope.ts).
    static func watchAuth(nonce: String, fingerprint: String, deviceId: String) -> String {
        "pajama-watch-auth-v1|\(nonce)|\(fingerprint)|\(deviceId)"
    }

    /// `"pajama-approve-v1|" + approvalId + "|" + hex(sha256(actionBytes)) + "|" + ("true"|"false")`.
    static func approve(approvalId: String, actionBytes: Data, allow: Bool) -> String {
        let digest = Data(SHA256.hash(data: actionBytes)).hexString
        return "pajama-approve-v1|\(approvalId)|\(digest)|\(allow ? "true" : "false")"
    }

    /// `"pajama-mac-v1|" + challengeId + "|" + nonce + "|" + action`, approval key only.
    static func mac(challengeId: String, nonce: String, action: String) -> String {
        "pajama-mac-v1|\(challengeId)|\(nonce)|\(action)"
    }

    /// `"pajama-takeover-v1|" + id + "|" + origin + "|" + tabId + "|" + expiresAt + "|accept"` (or `accept-shared`
    /// after the user confirmed sharing the tab with another debugger), approval key only (policy.js
    /// takeoverMessage). expiresAt is the offer's ms epoch as a plain decimal integer.
    static func takeoverAccept(id: String, origin: String, tabId: Int, expiresAt: Int64, shared: Bool) -> String {
        "pajama-takeover-v1|\(id)|\(origin)|\(tabId)|\(String(expiresAt))|\(shared ? "accept-shared" : "accept")"
    }
}
