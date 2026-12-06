import Foundation

/// Phone-side rule for a watch quick reply, applied after the relay's own gate and before the bridge's
/// fresh re-check. Checked by Tests/Protocol/run.sh.
nonisolated enum QuickReplyRule {
    struct Refusal: Error, Equatable { var code: String }

    /// Never sends without `expect`. A "waiting" reply (it answers Claude's own permission dialog, a menu
    /// digit or Esc alike) only while "Answer Claude prompts from watch" is on and only with a 64 lowercase
    /// hex `dialogHash`. `dialogHash` goes out only with expect "waiting". Same codes as the bridge.
    static func request(_ r: WatchQuickReplyRequest, promptAnswers: Bool) -> Result<ClientRequest, Refusal> {
        guard r.expect == "idle" || r.expect == "waiting" else { return .failure(Refusal(code: "E_EXPECT_REQUIRED")) }
        let waiting = r.expect == "waiting"
        if waiting && !promptAnswers { return .failure(Refusal(code: "E_PROMPT_ANSWERS_OFF")) }
        if waiting && r.dialogHash == nil { return .failure(Refusal(code: "E_DIALOG_HASH_REQUIRED")) }
        if let h = r.dialogHash, h.count != 64 || !h.allSatisfy({ ("0"..."9").contains($0) || ("a"..."f").contains($0) }) {
            return .failure(Refusal(code: "E_DIALOG_HASH"))
        }
        let hash = waiting ? r.dialogHash : nil
        switch r.action {
        case let .text(t):
            return .success(.input(sessionId: r.sessionId, text: t, requireClaude: true, expect: r.expect, dialogHash: hash))
        case let .key(k):
            guard let key = TermKey(rawValue: k) else { return .failure(Refusal(code: "E_BAD_KEY")) }
            return .success(.key(sessionId: r.sessionId, key: key, requireClaude: true, expect: r.expect, dialogHash: hash))
        }
    }
}

/// Phone-side rule for a Yes or No tapped on a "A terminal needs you" notification (security audit
/// finding 2). The bridge checks the same again. Checked by Tests/Protocol/run.sh.
nonisolated enum PromptAnswerRule {
    /// The hash of the prompt the bridge alerted about, when the push carried a valid one.
    static func alertedHash(_ ref: PushRef) -> String? {
        PromptPush.isHash(ref.promptHash) ? ref.promptHash : nil
    }

    /// Yes needs the alerted hash. A relay push also names the tool (the extension keeps it only for a
    /// read-only one), and then it must be read-only. A direct push cannot carry the tool (Apple sees
    /// it), so there the bridge's own read-only check is what stops a Yes.
    static func mayAnswerYes(_ ref: PushRef) -> Bool {
        guard alertedHash(ref) != nil else { return false }
        if let tool = ref.tool { return PromptPush.isReadOnly(tool) }
        return true
    }
}

/// `watch.policy.set` (security audit finding 1): the watch may send only these replies, and answer a
/// read-only prompt only with `promptAnswers` on. The bridge enforces it. Checked by Tests/Protocol/run.sh.
nonisolated enum WatchPolicyRule {
    /// The bridge stores at most this many presets.
    static let maxPresets = 12

    /// One line of 1 to 60 printable characters each, no duplicates, without the trailing "\r".
    static func request(presets: [String], promptAnswers: Bool) -> ClientRequest {
        let list = Array(CustomReplies.normalized(presets).filter { $0.unicodeScalars.allSatisfy(isPrintable) }.prefix(maxPresets))
        return .watchPolicySet(presets: list, promptAnswers: promptAnswers)
    }

    /// The bridge's REPLY rule: no C0, DEL, C1, line or paragraph separators or bidi controls.
    private static func isPrintable(_ s: Unicode.Scalar) -> Bool {
        let v = s.value
        return v >= 0x20 && !(0x7F...0x9F).contains(v) && !(0x2028...0x202E).contains(v) && !(0x2066...0x2069).contains(v)
    }
}
