import CryptoKit
import Foundation

// Approval state for the watch, kept out of WatchRelay so it is pure and testable on macOS
// (ios/PajamaWatch/Tests). Every rule about which watch decision may reach the signer lives here.

/// Pending, in-flight and retired approvals, with a fresh challenge per armed attempt.
nonisolated struct WatchApprovalBook {
    /// Shown on the watch, decidable.
    private(set) var pending: [String: WatchApproval] = [:]
    /// Decided on the watch and handed to the app, waiting for `resolve` or `fail`.
    private(set) var inFlight: [String: WatchApproval] = [:]
    /// Decided, resolved or cancelled ids. Never armed again. Bounded.
    private var retired: [String] = []

    enum ForwardResult: Equatable {
        /// New card: send it to the watch.
        case armed(WatchApproval)
        /// Same id came back with different bytes: it is cancelled for good, tell the watch.
        case cancelled
        /// Known with the same bytes, in flight, or retired: nothing to do.
        case ignored
    }

    /// - Parameter target: finds the tab an action points at (`sessionId` / `tabId` args).
    mutating func forward(
        approvalId: String, summary: String, tool: String?, actionBytes: Data,
        tier: Int, warnings: [String], expiresAt: Date?, machine: WatchMachine? = nil, now: Date = Date(),
        target: (_ sessionId: String?, _ tabId: String?) -> WatchTab? = { _, _ in nil }
    ) -> ForwardResult {
        guard !isRetired(approvalId), inFlight[approvalId] == nil else { return .ignored }
        let hash = Self.sha256Hex(actionBytes)
        if let existing = pending[approvalId] {
            if existing.actionSha256 == hash { return .ignored }
            // Same id, different content: approve neither, ever.
            _ = resolve(approvalId)
            return .cancelled
        }
        let rendered = ActionRender.render(actionBytes)
        let tab = rendered.flatMap { r in
            target(r.args.first { $0.key == "sessionId" }?.value, r.args.first { $0.key == "tabId" }?.value)
        }
        let toolMatches = tool == nil || tool == rendered?.tool
        let approval = WatchApproval(
            approvalId: approvalId,
            summary: WatchText.clip(summary, 300),
            tool: rendered?.tool ?? tool ?? "unknown",
            args: rendered?.args ?? [],
            tier: tier,
            warnings: warnings.map { WatchText.clip(ActionRender.visible($0), 200) },
            // No expiry from the bridge means something is off: show it, but iPhone only.
            watchApprovable: tier >= 1 && tier <= 2 && (rendered?.complete ?? false) && toolMatches && expiresAt != nil,
            actionSha256: hash,
            // Approvals v1 always carries an expiry. A missing one gets 60 s for display only.
            expiresAt: expiresAt ?? now.addingTimeInterval(60),
            targetTitle: tab?.title,
            targetStatus: tab?.status,
            attempt: Self.newAttempt(),
            machineId: machine?.id,
            machineName: machine?.name
        )
        pending[approvalId] = approval
        return .armed(approval)
    }

    /// True when the decision may go to the signer. It then moves to in-flight, so no second
    /// decision for the id is accepted until `fail` re-arms it with a new attempt.
    mutating func decide(_ d: WatchDecision, fresh: Bool, now: Date = Date()) -> Bool {
        guard fresh, let stored = pending[d.approvalId], stored.watchApprovable,
              stored.actionSha256 == d.actionSha256,
              stored.attempt == d.attempt,
              // Never nil == nil: a card without a machine (or a decision without one) is not decidable.
              let machineId = d.machineId, stored.machineId == machineId,
              (stored.expiresAt ?? .distantPast) > now else { return false }
        pending[d.approvalId] = nil
        inFlight[d.approvalId] = stored
        return true
    }

    /// The app could not sign or send. Returns the re-armed card (new attempt, so any decision for
    /// the old attempt still queued on the way is dropped), or nil if unknown or expired.
    mutating func fail(_ approvalId: String, now: Date = Date()) -> WatchApproval? {
        guard var approval = inFlight.removeValue(forKey: approvalId) else { return nil }
        guard (approval.expiresAt ?? .distantPast) > now else {
            retire(approvalId)
            return nil
        }
        approval.attempt = Self.newAttempt()
        pending[approvalId] = approval
        return approval
    }

    /// Decided, cancelled or expired. Returns true if the watch knew the id (send `approvalDone`).
    mutating func resolve(_ approvalId: String) -> Bool {
        retire(approvalId)
        let wasPending = pending.removeValue(forKey: approvalId) != nil
        let wasInFlight = inFlight.removeValue(forKey: approvalId) != nil
        return wasPending || wasInFlight
    }

    /// The watch follows another machine now: every pending and in-flight approval is retired (no
    /// decision for it is accepted again, and a late `forward` cannot re-arm it). Returns their ids,
    /// sorted, so the watch can be told to drop each card.
    mutating func clearAll() -> [String] {
        let ids = Array(Set(pending.keys).union(inFlight.keys)).sorted()
        for id in ids { retire(id) }
        pending = [:]
        inFlight = [:]
        return ids
    }

    /// Same machine, new label (a second machine with the same name was paired): cards say the new one.
    mutating func relabel(_ machine: WatchMachine) {
        for id in pending.keys where pending[id]?.machineId == machine.id { pending[id]?.machineName = machine.name }
        for id in inFlight.keys where inFlight[id]?.machineId == machine.id { inFlight[id]?.machineName = machine.name }
    }

    func isPending(_ approvalId: String) -> Bool { pending[approvalId] != nil }

    /// Unexpired pending approvals, oldest first (the order the watch shows them).
    func live(now: Date = Date()) -> [WatchApproval] {
        pending.values
            .filter { ($0.expiresAt ?? .distantPast) > now }
            .sorted { ($0.expiresAt ?? .distantPast, $0.approvalId) < ($1.expiresAt ?? .distantPast, $1.approvalId) }
    }

    private func isRetired(_ id: String) -> Bool { retired.contains(id) }

    private mutating func retire(_ id: String) {
        guard !retired.contains(id) else { return }
        retired.append(id)
        if retired.count > 200 { retired.removeFirst(retired.count - 200) }
    }

    static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    /// 128-bit random challenge for one armed attempt.
    static func newAttempt() -> String {
        var g = SystemRandomNumberGenerator()
        return (0..<2).map { _ in String(format: "%016llx", g.next() as UInt64) }.joined()
    }
}

// MARK: - Rendering the action bytes

/// Decodes Approvals v1 action bytes (`"pajama-action-v1\n" + tool + "\n" + stableStringify(args)`)
/// into what the watch shows. Pure function, no trust in `summary`.
nonisolated enum ActionRender {
    struct Result {
        var tool: String
        var args: [WatchArg]
        /// Everything fits in `Limits.previewChars`, nothing is hidden.
        var complete: Bool
    }

    static func render(_ bytes: Data) -> Result? {
        // Strict UTF-8: invalid bytes fail instead of being replaced.
        guard let text = String(data: bytes, encoding: .utf8) else { return nil }
        let prefix = "pajama-action-v1\n"
        guard text.hasPrefix(prefix) else { return nil }
        let rest = text.dropFirst(prefix.count)
        guard let nl = rest.firstIndex(of: "\n") else { return nil }
        let tool = String(rest[..<nl])
        let json = Data(rest[rest.index(after: nl)...].utf8)
        guard !tool.isEmpty, let obj = (try? JSONSerialization.jsonObject(with: json)) as? [String: Any] else { return nil }
        let args = obj.keys.sorted().map { WatchArg(key: visible($0), value: visible(describe(obj[$0] as Any))) }
        // Counted in scalars, so nothing can hide inside one grapheme.
        let size = args.reduce(tool.unicodeScalars.count) { $0 + $1.key.unicodeScalars.count + $1.value.unicodeScalars.count }
        return Result(tool: visible(tool), args: args, complete: size <= WatchWire.Limits.previewChars)
    }

    private static func describe(_ v: Any) -> String {
        switch v {
        case let s as String: return s
        case is NSNull: return "null"
        case let n as NSNumber:
            return CFGetTypeID(n) == CFBooleanGetTypeID() ? (n.boolValue ? "true" : "false") : n.stringValue
        default:
            guard JSONSerialization.isValidJSONObject(v),
                  let d = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys, .withoutEscapingSlashes]) else {
                return String(describing: v)
            }
            return String(decoding: d, as: UTF8.self)
        }
    }

    /// Makes every invisible or misleading character visible: CR, LF, tab, ESC and other control
    /// characters as symbols, bidi overrides and zero-width characters as `⟦U+XXXX⟧`.
    static func visible(_ s: String) -> String {
        var out = ""
        for u in s.unicodeScalars {
            switch u.value {
            case 0x0D: out += "⏎"
            case 0x0A: out += "↵"
            case 0x09: out += "⇥"
            case 0x1B: out += "␛"
            case 0x7F: out += "␡"
            case 0x00...0x1F: out += "^" + String(UnicodeScalar(u.value + 0x40)!)
            case 0x80...0x9F, 0x2028, 0x2029:
                out += String(format: "⟦U+%04X⟧", u.value)
            default:
                // Every format (Cf) and default-ignorable scalar: bidi controls, zero-width
                // characters, soft hyphen, tag characters, variation selectors.
                if u.properties.generalCategory == .format || u.properties.isDefaultIgnorableCodePoint {
                    out += String(format: "⟦U+%04X⟧", u.value)
                } else {
                    out.unicodeScalars.append(u)
                }
            }
        }
        return out
    }
}
