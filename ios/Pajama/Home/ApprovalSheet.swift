import SwiftUI

/// Agent approval (Approvals v1). No jokes here: this is the one place to read carefully.
/// Everything below the title is rendered from the signed action bytes, not from `summary`.
struct ApprovalSheet: View {
    @Environment(AppModel.self) private var model
    let approval: AgentApproval
    /// The machine that sent it: the target resolves only in its tree, the answer is signed with its key.
    let slot: String
    @State private var working = false
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let signed = approval.signedAction
        let target = signed.map { resolveTarget(tool: $0.tool, args: $0.args) }
        let hidden = signed.map { HiddenChars.found(in: $0.args, tool: $0.tool) } ?? false
        let unshown = signed.map { SignedArgs.unshown(tool: $0.tool, args: $0.args) } ?? []
        let block: String? = signed == nil ? "The signed action is unreadable."
            : hidden ? "The action contains invisible or control characters, shown as <U+XXXX>."
            : !unshown.isEmpty ? "The action has signed fields this app can't show (\(unshown.map { HiddenChars.reveal($0) }.joined(separator: ", ")))."
            : target?.problem
        VStack(alignment: .leading, spacing: 16) {
            // At accessibility text sizes the badge, the action and the timer stack instead of squeezing.
            let header = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 10))
            header {
                TierBadge(tier: approval.effectiveTier)
                Text(ActionNames.plain(signed?.tool ?? approval.tool ?? "action"))
                    .font(.subheadline.weight(.semibold)).foregroundStyle(Theme.moon)
                if !typeSize.isAccessibilitySize { Spacer() }
                if let exp = approval.expiry {
                    Text(exp, style: .timer).font(Theme.mono(12)).monospacedDigit().foregroundStyle(Theme.dim)
                        .accessibilityLabel("Expires in")
                        .accessibilityValue(Text(exp, style: .timer))
                }
            }
            if let machine = model.machineLabel(forApprovalOn: slot) {
                Label("On \(machine)", systemImage: "desktopcomputer")
                    .font(.footnote.weight(.semibold)).foregroundStyle(Theme.moon)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text("Clusty wants to…")
                    .font(.subheadline)
                    .foregroundStyle(Theme.dim)
                Text(approval.summary)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(Theme.text)
            }
            .accessibilityElement(children: .combine)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let block {
                        Label(block + " Deny it.", systemImage: "exclamationmark.octagon.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(ClaudeStatus.error.color)
                    }
                    if let signed {
                        ActionArgs(tool: signed.tool, args: signed.args, tabTitle: target?.title)
                    }
                    ForEach(approval.warnings ?? [], id: \.self) { w in
                        Label(w, systemImage: "exclamationmark.triangle.fill")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ClaudeStatus.waiting.color)
                    }
                    if approval.influencedByTerminalOutput == true {
                        Label("Based partly on terminal output. Check it is what you asked for.", systemImage: "eye.trianglebadge.exclamationmark")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(ClaudeStatus.waiting.color)
                    }
                    if let u = approval.utterance, !u.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("You said").font(.caption).foregroundStyle(Theme.dim)
                            Text("“\(u)”").font(.subheadline).foregroundStyle(Theme.text)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            HStack(spacing: 12) {
                Button { decide(false) } label: {
                    Text("Deny").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glass)
                Button { decide(true) } label: {
                    Label("Allow", systemImage: "faceid").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.glassProminent)
                .tint(Theme.moon.opacity(0.9))
                .foregroundStyle(.black)
                .disabled(block != nil)
            }
            .disabled(working)
        }
        .padding(22)
        .presentationDetents([.medium, .large])
        .presentationBackground(Theme.bg)
        .interactiveDismissDisabled(working)
    }

    /// The terminal is resolved from `sessionId` (what the bridge types into), never from `summary`.
    /// A `tabId` that disagrees with the session's real tab, or an unknown session, blocks Allow.
    private func resolveTarget(tool: String, args: [String: Any]) -> (title: String?, problem: String?) {
        switch tool {
        case "send_to_terminal":
            // Only in the tree of the bridge that sent this approval: another machine's tab with the
            // same id must never satisfy it.
            let tree = model.tree(forApprovalOn: slot)
            guard let sid = args["sessionId"] as? String,
                  let tab = tree.tabs.first(where: { $0.sessions.contains { $0.id == sid } }) else {
                return (nil, "The target terminal is not open on that machine.")
            }
            if let tid = args["tabId"] as? String, tid != tab.id {
                return (tab.title, "The session and tab in this action don't match.")
            }
            return (tab.title, nil)
        case "close_tab":
            guard let tid = args["tabId"] as? String,
                  let tab = model.tree(forApprovalOn: slot).tabs.first(where: { $0.id == tid }) else {
                return (nil, "That tab is not open on that machine.")
            }
            return (tab.title, nil)
        default:
            return (nil, nil)
        }
    }

    private func decide(_ allow: Bool) {
        working = true
        Task {
            await model.approve(approval.approvalId, on: slot, allow: allow, via: .phone)
            working = false
        }
    }
}

/// Plain words for the actions an approval can carry. Anything else shows its raw tool name.
enum ActionNames {
    static func plain(_ tool: String) -> String {
        switch tool {
        case "send_to_terminal": "Type into a terminal"
        case "spawn_worker": "Start a new agent"
        case "close_tab": "Close a tab"
        default: HiddenChars.reveal(tool)
        }
    }
}

struct TierBadge: View {
    let tier: Int

    /// The bridge's tier in words. Unknown tiers read as the riskiest.
    static func label(_ tier: Int) -> String {
        switch tier {
        case ...1: "Low risk"
        case 2: "Check this"
        default: "Risky, needs Face ID"
        }
    }

    var body: some View {
        let color: Color = tier >= 3 ? ClaudeStatus.error.color : tier == 2 ? ClaudeStatus.waiting.color : Theme.dim
        Text(Self.label(tier))
            .font(.caption.weight(.bold))
            .foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(color.opacity(0.12), in: .capsule)
            .accessibilityLabel("\(Self.label(tier)), risk tier \(tier) of 3")
    }
}

/// Renders `send_to_terminal`, `spawn_worker` and `close_tab` args. Anything else falls back to raw JSON.
struct ActionArgs: View {
    let tool: String
    let args: [String: Any]
    let tabTitle: String?
    @Environment(\.dynamicTypeSize) private var typeSize

    /// String value with every hidden scalar made visible.
    private func str(_ k: String) -> String? {
        let raw: String? = switch args[k] {
        case let s as String: s
        case let n as NSNumber: n.stringValue
        case let a as [Any]: a.map { "\($0)" }.joined(separator: ", ")
        default: nil
        }
        return raw.map { HiddenChars.reveal($0, allowNewlines: SignedArgs.allowsNewlines(tool: tool, key: k)) }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // The hand-off label is signed too and becomes the card title: always visible, never truncated.
            if let task = SignedArgs.task(tool: tool, args: args) {
                field("Task", HiddenChars.reveal(task))
            }
            // The brief fields are signed too (the typed text or task file is built from them).
            if tool == "send_to_terminal" || tool == "spawn_worker" {
                ForEach(SignedArgs.briefKeys, id: \.key) { b in
                    if let v = str(b.key), !v.isEmpty {
                        // Multi-line brief text is shown like the prompt: blank runs collapsed and a line
                        // count, so nothing can hide below a wall of empty lines.
                        if v.contains("\n") {
                            code("\(b.label) · \(v.split(separator: "\n", omittingEmptySubsequences: false).count) lines",
                                 HiddenChars.collapseBlankRuns(v))
                        } else {
                            field(b.label, v)
                        }
                    }
                }
            }
            switch tool {
            case "send_to_terminal":
                field("Terminal", tabTitle.map { HiddenChars.reveal($0) } ?? "unknown")
                if let sid = str("sessionId") { field("Session", sid) }
                if let job = str("job") { field("Running", job) }
                TargetState(kind: args["kind"] as? String, waiting: flag("waiting"), statusOk: flag("statusOk"))
                if let text = str("text"), !text.isEmpty { code("Text", text) }
                if let key = str("key"), !key.isEmpty { field("Key", key) }
            case "spawn_worker":
                if let g = str("group") { field("Group", g) }
                if let t = str("title") { field("Title", t) }
                if let c = str("cwd") { field("Folder", c.abbreviatedPath) }
                let prompt = str("prompt") ?? ""
                code("Prompt · \(prompt.split(separator: "\n", omittingEmptySubsequences: false).count) lines",
                     HiddenChars.collapseBlankRuns(prompt))
            case "close_tab":
                field("Tab", tabTitle.map { HiddenChars.reveal($0) } ?? "unknown")
                if let jobs = str("jobs") { field("Running", jobs) }
            default:
                code("Args", raw)
            }
        }
    }

    /// A JSON boolean only (`true`/`false`), never a number that happens to cast to Bool.
    private func flag(_ k: String) -> Bool? {
        guard let n = args[k] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
        return n.boolValue
    }

    private var raw: String {
        guard let d = try? JSONSerialization.data(withJSONObject: args, options: [.prettyPrinted, .sortedKeys]) else { return "" }
        return HiddenChars.reveal(String(decoding: d, as: UTF8.self), allowNewlines: true)
    }

    /// Label beside the value, or above it at accessibility text sizes (a fixed 74 pt label would clip).
    @ViewBuilder
    private func field(_ k: String, _ v: String) -> some View {
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 2) {
                Text(k).font(.subheadline).foregroundStyle(Theme.dim)
                Text(v).font(Theme.mono(14, weight: .medium)).foregroundStyle(Theme.text)
            }
            .accessibilityElement(children: .combine)
        } else {
            HStack(alignment: .firstTextBaseline) {
                Text(k).font(.subheadline).foregroundStyle(Theme.dim).frame(width: 74, alignment: .leading)
                Text(v).font(Theme.mono(14, weight: .medium)).foregroundStyle(Theme.text)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func code(_ k: String, _ v: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(k).font(.subheadline).foregroundStyle(Theme.dim)
            Text(v)
                .font(Theme.mono(13))
                .foregroundStyle(Theme.text)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(Color(Theme.terminalBG), in: .rect(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.hairline))
        }
    }
}

/// What the bridge saw in the target pane when it built the action (signed `kind`, `waiting`, `statusOk`).
/// The bridge refuses to send if any of these changed by the time it executes.
struct TargetState: View {
    let kind: String?
    let waiting: Bool?
    let statusOk: Bool?
    @Environment(\.dynamicTypeSize) private var typeSize

    private var program: (label: String, symbol: String, color: Color) {
        switch kind {
        case "claude": ("Claude Code, verified", "checkmark.seal.fill", ClaudeStatus.done.color)
        case "shell": ("Shell: text runs as a command", "terminal.fill", ClaudeStatus.error.color)
        case "other": ("Other program, not Claude Code", "questionmark.app.fill", ClaudeStatus.error.color)
        default: ("Unknown program", "questionmark.circle.fill", ClaudeStatus.error.color)
        }
    }

    /// `waiting` wins: input would answer a permission prompt or menu on screen.
    private var state: (label: String, detail: String?, symbol: String, color: Color)? {
        if waiting == true {
            return ("Waiting for an answer", kind == "claude"
                    ? "This input answers Claude's own permission prompt or menu."
                    : "A prompt or menu is on screen. This input answers it.",
                    "hand.raised.fill", ClaudeStatus.waiting.color)
        }
        guard kind == "claude" else { return nil }
        if statusOk == true { return ("Not waiting, status read", nil, "circle.fill", ClaudeStatus.idle.color) }
        return ("Status unknown", "Clusty could not read whether Claude is idle, working or done.",
                "exclamationmark.circle.fill", ClaudeStatus.error.color)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            row("Program", program.label, program.symbol, program.color)
            if let st = state {
                row("State", st.label, st.symbol, st.color)
                if let d = st.detail {
                    Text(d).font(.footnote.weight(.medium)).foregroundStyle(st.color)
                        .padding(.leading, typeSize.isAccessibilitySize ? 0 : 82)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func row(_ k: String, _ v: String, _ symbol: String, _ color: Color) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
        return layout {
            Text(k).font(.subheadline).foregroundStyle(Theme.dim)
                .frame(width: typeSize.isAccessibilitySize ? nil : 74, alignment: .leading)
            Label(v, systemImage: symbol)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(color)
                .padding(.horizontal, 10).padding(.vertical, 4)
                .background(color.opacity(0.12), in: .rect(cornerRadius: 12))
        }
    }
}

/// Control (Cc), format (Cf) and default-ignorable scalars, including the U+E0000 to U+E007F tag
/// characters. They can hide text from the reader, so they are shown as <U+XXXX> and block Allow.
enum HiddenChars {
    static func isHidden(_ u: Unicode.Scalar) -> Bool {
        switch u.properties.generalCategory {
        case .control, .format: return true
        default: break
        }
        // Line and paragraph separators and NEL break lines without looking like a newline.
        if [0x2028, 0x2029, 0x0085].contains(u.value) { return true }
        return u.properties.isDefaultIgnorableCodePoint || (0xE0000...0xE007F).contains(u.value)
    }

    /// `allowNewlines` keeps U+000A as a real line break (multi-line spawn prompts).
    static func reveal(_ s: String, allowNewlines: Bool = false) -> String {
        var out = ""
        for u in s.unicodeScalars {
            if isHidden(u) && !(allowNewlines && u == "\n") {
                out += String(format: "<U+%04X>", u.value)
            } else {
                out.unicodeScalars.append(u)
            }
        }
        return out
    }

    /// Runs of more than 2 blank lines become "[N blank lines]", so padding can't push an
    /// instruction below the fold.
    static func collapseBlankRuns(_ s: String) -> String {
        var out: [String] = []
        var blanks = 0
        func flush() {
            if blanks > 2 { out.append("[\(blanks) blank lines]") } else { out += Array(repeating: "", count: blanks) }
            blanks = 0
        }
        for line in s.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.trimmingCharacters(in: .whitespaces).isEmpty { blanks += 1; continue }
            flush()
            out.append(String(line))
        }
        flush()
        return out.joined(separator: "\n")
    }

    /// True when any string in the args (keys included) has a hidden scalar.
    /// The only exemption is newlines inside a spawn_worker prompt and its brief (SignedArgs.allowsNewlines).
    static func found(in args: [String: Any], tool: String) -> Bool {
        func check(_ v: Any, newlinesOK: Bool) -> Bool {
            switch v {
            case let s as String: return s.unicodeScalars.contains { isHidden($0) && !(newlinesOK && $0 == "\n") }
            case let a as [Any]: return a.contains { check($0, newlinesOK: false) }
            case let d as [String: Any]: return d.contains { check($0.key, newlinesOK: false) || check($0.value, newlinesOK: false) }
            default: return false
            }
        }
        if tool.unicodeScalars.contains(where: isHidden) { return true }
        return args.contains { k, v in check(k, newlinesOK: false) || check(v, newlinesOK: SignedArgs.allowsNewlines(tool: tool, key: k)) }
    }
}
