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
