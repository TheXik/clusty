import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// Which Secure Enclave key. Two separate keys so a reused unlock can never approve an agent action.
nonisolated enum KeyRole: String, Sendable {
    /// Signs the auth challenge on every connection. Used with the 300 s reused LAContext.
    case identity = "device-key-p256"
    /// Signs agent approvals only. Every use gets a fresh LAContext, so every approval is a Face ID prompt.
    case approval = "approval-key-p256"
    /// Signs only decisions that arrive from the paired watch. No biometry (wrist detection is the factor),
    /// usable after first unlock. The bridge accepts it for tier <= 2 only.
    case watch = "watch-approval-key-p256"

    var accessFlags: SecAccessControlCreateFlags {
        self == .watch ? [.privateKeyUsage] : [.privateKeyUsage, .biometryCurrentSet]
    }

    var accessible: CFString {
        self == .watch ? kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly : kSecAttrAccessibleWhenUnlockedThisDeviceOnly
    }

    /// Keychain account of this key for one paired machine. Every machine has its own three keys.
    /// The machine paired before multi-machine support is slot "" and keeps the original account
    /// names, so it survives the upgrade without pairing again. Others are "<role>.<slot>".
    func account(slot: String) -> String {
        slot.isEmpty ? rawValue : "\(rawValue).\(slot)"
    }
}

/// A P-256 signing key of this phone.
/// On device it lives in the Secure Enclave and every use needs Face ID (`.biometryCurrentSet`).
/// The Keychain only holds the SE key's opaque, device-bound blob.
/// In the simulator there is no Secure Enclave, so a software key is kept in the Keychain instead.
nonisolated final class DeviceKey: SigningKey, @unchecked Sendable {
    #if targetEnvironment(simulator)
    private let key: P256.Signing.PrivateKey
    #else
    private let key: SecureEnclave.P256.Signing.PrivateKey
    #endif

    var publicKeyX963: Data { key.publicKey.x963Representation }

    static func exists(_ role: KeyRole = .identity, slot: String) -> Bool { Keychain.get(role.account(slot: slot)) != nil }

    /// Loads the key of one machine. For `.identity`, `context` should be an LAContext that already
    /// passed Face ID, so signing inside its reuse window does not prompt again.
    static func load(_ role: KeyRole = .identity, slot: String, context: LAContext) throws -> DeviceKey {
        guard let blob = Keychain.get(role.account(slot: slot)) else { throw KeyError.missing }
        return try DeviceKey(blob: blob, context: context)
    }

    static func create(_ role: KeyRole = .identity, slot: String, context: LAContext) throws -> DeviceKey {
        #if targetEnvironment(simulator)
        let k = P256.Signing.PrivateKey()
        try Keychain.set(k.rawRepresentation, for: role.account(slot: slot), accessible: role.accessible)
        return DeviceKey(key: k)
        #else
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(
            nil,
            role.accessible,
            role.accessFlags,
            &error
        ) else {
            throw error!.takeRetainedValue() as Error
        }
        let k = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access, authenticationContext: context)
        try Keychain.set(k.dataRepresentation, for: role.account(slot: slot), accessible: role.accessible)
        return DeviceKey(key: k)
        #endif
    }

    static func reset(_ role: KeyRole, slot: String) { Keychain.delete(role.account(slot: slot)) }
    /// Deletes the three keys of ONE machine. Never touches another machine's keys.
    static func resetAll(slot: String) {
        reset(.identity, slot: slot)
        reset(.approval, slot: slot)
        reset(.watch, slot: slot)
        // A relay pairing's Noise static and room secret belong to the same slot.
        RelayRoomSecrets.delete(slot: slot)
    }

    enum KeyError: LocalizedError {
        case missing
        var errorDescription: String? { "This iPhone has no key for that machine. Pair again." }
    }

    #if targetEnvironment(simulator)
    private init(key: P256.Signing.PrivateKey) { self.key = key }
    private convenience init(blob: Data, context: LAContext) throws {
        self.init(key: try P256.Signing.PrivateKey(rawRepresentation: blob))
    }
    #else
    private init(key: SecureEnclave.P256.Signing.PrivateKey) { self.key = key }
    private convenience init(blob: Data, context: LAContext) throws {
        self.init(key: try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context))
    }
    #endif

    /// ECDSA-P256-SHA256 signature, DER encoded.
    func sign(_ message: Data) throws -> Data {
        try key.signature(for: message).derRepresentation
    }
}

/// Signs agent approvals. Phone decisions use the approval key with a fresh LAContext per call
/// (reuse duration 0, never the app's 300 s unlock context), so each one needs its own Face ID.
/// Watch decisions use the watch key, no biometry.
nonisolated enum ApprovalSigner {
    static func message(approvalId: String, actionBytes: Data, allow: Bool) -> String {
        WireMessage.approve(approvalId: approvalId, actionBytes: actionBytes, allow: allow)
    }

    /// Recomputes sha256 of the exact bytes shown to the user and signs
    /// `"pajama-approve-v1|" + approvalId + "|" + sha256hex(actionBytes) + "|" + allow`.
    static func sign(approvalId: String, actionBytes: Data, allow: Bool, reason: String, slot: String) async throws -> String {
        let message = message(approvalId: approvalId, actionBytes: actionBytes, allow: allow)
        let ctx = LAContext()
        ctx.touchIDAuthenticationAllowableReuseDuration = 0
        ctx.localizedReason = reason
        #if targetEnvironment(simulator)
        // No Secure Enclave here. Still ask for Face ID when the simulator has it enrolled.
        if ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            try await ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
        }
        #endif
        // On device the SE key's .biometryCurrentSet ACL makes this signature trigger Face ID with `ctx`.
        let key = try DeviceKey.load(.approval, slot: slot, context: ctx)
        return try key.sign(message).base64EncodedString()
    }

    /// Mac reads (clipboard, screenshot): `"pajama-mac-v1|" + challengeId + "|" + nonce + "|" + action`,
    /// approval key, fresh LAContext, so Face ID every time.
    static func signMac(challengeId: String, nonce: String, action: String, reason: String, slot: String) async throws -> String {
        let message = WireMessage.mac(challengeId: challengeId, nonce: nonce, action: action)
        let ctx = LAContext()
        ctx.touchIDAuthenticationAllowableReuseDuration = 0
        ctx.localizedReason = reason
        #if targetEnvironment(simulator)
        if ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            try await ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
        }
        #endif
        return try DeviceKey.load(.approval, slot: slot, context: ctx).sign(message).base64EncodedString()
    }

    /// Taking over a Chrome tab: `"pajama-takeover-v1|" + id + "|accept"`, approval key, fresh LAContext,
    /// so Face ID every time. Never the watch key: the watch can't start a takeover.
    static func signTakeover(_ offer: TakeoverOffer, expiresAt: Int64, shared: Bool, reason: String, slot: String) async throws -> String {
        let message = WireMessage.takeoverAccept(id: offer.id, origin: offer.origin, tabId: offer.tabId, expiresAt: expiresAt, shared: shared)
        let ctx = LAContext()
        ctx.touchIDAuthenticationAllowableReuseDuration = 0
        ctx.localizedReason = reason
        #if targetEnvironment(simulator)
        if ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil) {
            try await ctx.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
        }
        #endif
        return try DeviceKey.load(.approval, slot: slot, context: ctx).sign(message).base64EncodedString()
    }

    /// For a decision tapped on the paired watch. No Face ID: the key has no biometry ACL.
    static func signFromWatch(approvalId: String, actionBytes: Data, allow: Bool, slot: String) throws -> String {
        let key = try DeviceKey.load(.watch, slot: slot, context: LAContext())
        return try key.sign(message(approvalId: approvalId, actionBytes: actionBytes, allow: allow)).base64EncodedString()
    }
}

/// Face ID gate. One LAContext is reused for 300 s so unlocking the app and signing the
/// auth challenge cost a single Face ID prompt.
@Observable
final class BiometricGate {
    private(set) var context = LAContext()
    private(set) var unlockedAt: Date?
    var lastError: String?

    static let reuse: TimeInterval = 300

    var isUnlocked: Bool {
        guard let unlockedAt else { return false }
        return Date().timeIntervalSince(unlockedAt) < Self.reuse
    }

    /// True when the iPhone has no passcode set (Face ID and the Secure Enclave keys need one).
    static var passcodeMissing: Bool {
        var err: NSError?
        if LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) { return false }
        return err?.code == LAError.Code.passcodeNotSet.rawValue
    }

    /// True when the device has no biometrics or passcode enrolled (fresh simulator).
    var canEvaluate: Bool {
        LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
    }

    func unlock(reason: String = "Unlock Clusty to talk to your computer.") async -> Bool {
        if isUnlocked { return true }
        let ctx = LAContext()
        ctx.touchIDAuthenticationAllowableReuseDuration = Self.reuse
        ctx.localizedFallbackTitle = "Use Passcode"
        var err: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            #if targetEnvironment(simulator)
            // Simulators without enrolled Face ID: let the developer through.
            context = ctx
            unlockedAt = Date()
            return true
            #else
            lastError = err?.localizedDescription ?? "Face ID is not available."
            return false
            #endif
        }
        do {
            try await ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            context = ctx
            unlockedAt = Date()
            lastError = nil
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func lock() {
        unlockedAt = nil
        context.invalidate()
        context = LAContext()
    }

    /// Drops an expired unlock so the lock screen shows again (call when the app becomes active).
    func expireIfNeeded() {
        if unlockedAt != nil && !isUnlocked { lock() }
    }

    /// Mock mode and screenshots skip Face ID.
    func forceUnlock() { unlockedAt = Date() }
}
