import Foundation

/// What a "A terminal needs you" alert shows, and whether it may offer Yes. Shared by the Notification
/// Service Extension (decides when it opens a sealed push) and the app (checks again before a Yes is
/// sent). Checked by Tests/Relay/run.sh.
///
/// Rules (security audit finding 2):
/// - The alert names the tool and the first 100 characters of its command, taken only from the sealed
///   push body (`prompt`), so the lock screen shows what Yes would approve.
/// - Yes is offered only for a read-only tool, by the phone's own list AND the bridge's `readOnly`,
///   and only with the prompt's hash from the push. Anything else gets category CLAUDE_PROMPT_OPEN:
///   one "Open Clusty" action. A bridge that sends no `prompt` (older than this rule) gets the same,
///   with "Open Clusty to approve" in the body.
/// - The category a bridge sends is never trusted to add Yes: the phone decides again.
nonisolated enum PromptPush {
    /// Yes, No and "Open Clusty". The bridge sends it only for a read-only prompt (older bridges for all).
    static let category = "CLAUDE_PROMPT"
    /// "Open Clusty" only. Anything that is not a read-only prompt with a hash.
    static let openCategory = "CLAUDE_PROMPT_OPEN"
    /// Claude Code tools that only read local files. Nothing that runs, writes, fetches or searches the web.
    static let readOnlyTools: Set<String> = ["Read", "Grep", "Glob", "LS", "NotebookRead"]
    static let previewLength = 100
    static let openToApprove = "Open Clusty to approve"

    /// The sealed push's `prompt` object (bridge contract, push.prompt feature).
    struct Info: Codable, Sendable, Equatable {
        var tool: String?
        var command: String?
        var hash: String?
        var readOnly: Bool?
    }

    struct Decision: Equatable {
        var category: String
        var body: String
        /// Set only when Yes is offered: the tool, and the hash the bridge computed when it sent the push.
        var tool: String?
        var promptHash: String?
    }

    static func isPromptCategory(_ c: String?) -> Bool { c == category || c == openCategory }

    static func isReadOnly(_ tool: String?) -> Bool { tool.map(readOnlyTools.contains) ?? false }

    static func isHash(_ s: String?) -> Bool {
        guard let s, s.count == 64 else { return false }
        return s.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }

    /// One line, control and bidi characters dropped, at most `previewLength` characters ("…" when cut).
    /// The bridge already cleans it, the phone does it again: it is text a program may have planted.
    static func preview(_ command: String) -> String {
        let scalars = command.unicodeScalars.map { s -> Unicode.Scalar in
            s.value == 0x0A || s.value == 0x0D || s.value == 0x09 ? " " : s
        }.filter { s in
            let v = s.value
            return v >= 0x20 && v != 0x7F && !(0x80...0x9F).contains(v) && !(0x200B...0x200F).contains(v)
                && !(0x2028...0x202E).contains(v) && !(0x2066...0x2069).contains(v) && v != 0xFEFF
        }
        let one = String(String.UnicodeScalarView(scalars)).trimmingCharacters(in: .whitespaces)
        return one.count > previewLength ? String(one.prefix(previewLength)) + "…" : one
    }

    /// Tool names are short identifiers. Anything else is not shown and never counts as read-only.
    static func cleanTool(_ tool: String?) -> String? {
        guard let t = tool, (1...64).contains(t.count),
              t.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == ".") }) else { return nil }
        return t
    }

    /// Nil when the alert is not a prompt alert (left as it is). `body` is the bridge's fixed text ("Tab 2 on Mac").
    static func decide(category: String?, body: String, prompt: Info?) -> Decision? {
        guard isPromptCategory(category) else { return nil }
        guard let prompt else {
            return Decision(category: openCategory, body: join(body, openToApprove))
        }
        let tool = cleanTool(prompt.tool)
        let command = prompt.command.map(preview).flatMap { $0.isEmpty ? nil : $0 }
        let what: String? = switch (tool, command) {
        case let (t?, c?): "\(t): \(c)"
        case let (t?, nil): t
        case let (nil, c?): c
        case (nil, nil): nil
        }
        let shown = what.map { join(body, $0) } ?? body
        if isReadOnly(tool), prompt.readOnly == true, isHash(prompt.hash) {
            return Decision(category: Self.category, body: shown, tool: tool, promptHash: prompt.hash)
        }
        return Decision(category: openCategory, body: join(shown, openToApprove))
    }

    private static func join(_ a: String, _ b: String) -> String { a.isEmpty ? b : a + "\n" + b }
}
