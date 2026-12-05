import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Claude's answers as their source text. One tap copies an answer, a quote, a code block or a table as
/// clean text (no markdown symbols, no terminal wraps or quote bars), and any part of a paragraph can be
/// selected like in Notes. Long press a Copy button for Markdown or the answer with Claude's steps.
struct RepliesView: View {
    let replies: [ParsedReply]
    var fontSize: CGFloat = 14
    var refresh: (() async -> Void)?
    @State private var copied: String?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(replies) { r in card(r).id(r.id) }
                }
                .padding(12)
            }
            .refreshable { await refresh?() }
            // The newest answer from its top: its Copy button is the first thing in view.
            .onAppear { if let last = replies.last { proxy.scrollTo(last.id, anchor: .top) } }
        }
    }

    private func card(_ r: ParsedReply) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(r.prompt.isEmpty ? "Claude" : "❯ " + r.prompt)
                    .font(Theme.mono(12)).foregroundStyle(Theme.text.opacity(0.72)).lineLimit(2)
                    .contextMenu {
                        if !r.prompt.isEmpty {
                            Button { copy("p\(r.id)", plain: r.prompt, markdown: nil) } label: { Label("Copy prompt", systemImage: "doc.on.doc") }
                        }
                    }
                Spacer(minLength: 8)
                copyButton("a\(r.id)", "Copy answer", plain: ReplyBlocks.plain(r.final), markdown: r.final, all: r.steps.isEmpty ? nil : r.text)
            }
            if !r.steps.isEmpty {
                DisclosureGroup {
                    ForEach(Array(r.steps.enumerated()), id: \.offset) { i, b in block(b, key: "s\(r.id).\(i)", dim: true) }
                } label: {
                    Text("Claude's steps").font(.caption.weight(.medium)).foregroundStyle(Theme.text.opacity(0.72))
                }
                .tint(Theme.dim)
            }
            ForEach(Array(r.blocks.enumerated()), id: \.offset) { i, b in block(b, key: "b\(r.id).\(i)", dim: false) }
        }
        .padding(12)
        .background(Color.white.opacity(0.04), in: .rect(cornerRadius: 14))
    }

    @ViewBuilder private func block(_ b: ReplyBlocks.Block, key: String, dim: Bool) -> some View {
        switch b.kind {
        case .text:
            SelectableText(text: ReplyBlocks.attributed(b.text, size: fontSize, dim: dim))
        case .quote, .code, .table:
            VStack(alignment: .trailing, spacing: 6) {
                SelectableText(text: ReplyBlocks.attributed(b.text, size: b.kind == .quote ? fontSize : fontSize - 1, dim: dim, mono: b.kind != .quote, markdown: b.kind == .quote))
                copyButton(key, "Copy", plain: b.kind == .table ? ReplyBlocks.tsv(b.text) : b.kind == .quote ? ReplyBlocks.plain(b.text) : b.text,
                           markdown: b.kind == .code ? nil : b.text, all: nil)
            }
            .padding(10)
            .background(Theme.moon.opacity(0.10), in: .rect(cornerRadius: 10))
            .overlay(alignment: .leading) {
                if b.kind == .quote { Rectangle().fill(Theme.moon).frame(width: 3).padding(.vertical, 6) }
            }
        }
    }

    private func copyButton(_ key: String, _ label: String, plain: String, markdown: String?, all: String?) -> some View {
        Button { copy(key, plain: plain, markdown: markdown) } label: {
            Label(copied == key ? "Copied" : label, systemImage: copied == key ? "checkmark" : "doc.on.doc")
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 12).padding(.vertical, 8)
                .contentShape(.capsule)
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.moon)
        .glassEffect(.regular.interactive(), in: .capsule)
        .contextMenu {
            if let markdown { Button { copy(key, plain: markdown, markdown: nil) } label: { Label("Copy as Markdown", systemImage: "number") } }
            if let all { Button { copy(key, plain: ReplyBlocks.plain(all), markdown: all) } label: { Label("Copy with Claude's steps", systemImage: "list.bullet") } }
        }
        .accessibilityLabel(label)
        .accessibilityHint("Long press for Markdown")
    }

    /// Plain text for forms, messages and terminals. Markdown rides along for apps that read it.
    private func copy(_ key: String, plain: String, markdown: String?) {
        var item: [String: Any] = [UTType.utf8PlainText.identifier: plain]
        if let markdown, markdown != plain { item["net.daringfireball.markdown"] = markdown }
        UIPasteboard.general.setItems([item])
        UINotificationFeedbackGenerator().notificationOccurred(.success)
        withAnimation(.snappy) { copied = key }
        Task {
            try? await Task.sleep(for: .seconds(1.4))
            if copied == key { withAnimation(.smooth) { copied = nil } }
        }
    }
}

/// A reply parsed once when it arrives (not on every redraw).
struct ParsedReply: Identifiable {
    let id: Int
    let prompt: String
    let text: String
    let final: String
    /// The answer itself.
    let blocks: [ReplyBlocks.Block]
    /// Claude's narration before the answer ("Let me check X."), collapsed by default.
    let steps: [ReplyBlocks.Block]

    init(_ r: ClaudeReply, id: Int) {
        self.id = id
        prompt = r.prompt
        text = r.text
        final = r.final ?? r.text
        blocks = ReplyBlocks.split(final)
        let before = r.final.map { f in r.text.hasSuffix(f) ? String(r.text.dropLast(f.count)) : "" } ?? ""
        steps = ReplyBlocks.split(before)
    }
}

/// A read-only UITextView that sizes to its text: real selection handles for any range, plus Copy,
/// Share and Look Up. SwiftUI's Text selection copies only the whole block on iOS.
struct SelectableText: UIViewRepresentable {
    let text: NSAttributedString

    func makeUIView(context: Context) -> UITextView {
        let v = UITextView()
        v.isEditable = false
        v.isSelectable = true
        v.isScrollEnabled = false
        v.backgroundColor = .clear
        v.textContainerInset = .zero
        v.textContainer.lineFragmentPadding = 0
        v.dataDetectorTypes = [.link]
        v.linkTextAttributes = [.underlineStyle: NSUnderlineStyle.single.rawValue, .foregroundColor: UIColor(Theme.moon)]
        v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return v
    }

    func updateUIView(_ v: UITextView, context: Context) {
        if v.attributedText != text { v.attributedText = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        let w = proposal.width ?? UIScreen.main.bounds.width - 48
        let h = uiView.sizeThatFits(CGSize(width: w, height: .greatestFiniteMagnitude)).height
        return CGSize(width: w, height: ceil(h))
    }
}

/// Splits markdown into text, quotes, fenced code and tables, so each can be copied on its own
/// without its markers, and turns markdown into plain text for pasting anywhere.
nonisolated enum ReplyBlocks {
    enum Kind: Equatable { case text, quote, code, table }
    struct Block: Equatable { var kind: Kind; var text: String }

    static func split(_ md: String) -> [Block] {
        var out: [Block] = []
        var kind = Kind.text
        var buf: [String] = []
        // The open fence: its marker run ("```", "~~~~") and its indent, stripped from every code line.
        var fence: (marker: String, indent: Int)?
        func flush() {
            let t = buf.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !t.trimmingCharacters(in: .whitespaces).isEmpty { out.append(Block(kind: kind, text: t)) }
            buf = []
        }
        func fenceRun(_ line: String) -> String? {
            guard let c = line.first, c == "`" || c == "~" else { return nil }
            let run = String(line.prefix { $0 == c })
            return run.count >= 3 ? run : nil
        }
        for raw in md.components(separatedBy: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            let indent = raw.prefix { $0 == " " }.count
            if let f = fence {
                // Closes only on the same character, at least as long, nothing after it.
                if let run = fenceRun(line), run.first == f.marker.first, run.count >= f.marker.count, line.count == run.count {
                    flush(); kind = .text; fence = nil
                } else {
                    buf.append(String(raw.dropFirst(min(f.indent, raw.prefix { $0 == " " }.count))))
                }
                continue
            }
            if let run = fenceRun(line) { flush(); kind = .code; fence = (run, indent); continue }
            if line == ">" || line.hasPrefix("> ") || line.hasPrefix(">>") {
                if kind != .quote { flush(); kind = .quote }
                var q = Substring(line.dropFirst())
                if q.hasPrefix(" ") { q = q.dropFirst() }
                buf.append(String(q))
                continue
            }
            if line.hasPrefix("|"), line.dropFirst().contains("|") {
                if kind != .table { flush(); kind = .table }
                buf.append(line)
                continue
            }
            // A lazy continuation line stays in its quote, a blank line ends it.
            if kind == .quote, !line.isEmpty { buf.append(line); continue }
            if kind == .quote || kind == .table { flush(); kind = .text }
            buf.append(raw)
        }
        flush()
        return out
    }

    /// Markdown as plain text: no **, _, `, # or > markers, links as "text (url)", list bullets kept.
    static func plain(_ md: String) -> String {
        var lines: [String] = []
        var inFence = false
        for raw in md.components(separatedBy: "\n") {
            let t = raw.trimmingCharacters(in: .whitespaces)
            if t.hasPrefix("```") || t.hasPrefix("~~~") { inFence.toggle(); continue }
            if inFence { lines.append(raw); continue }
            var l = raw
            if t == ">" || t.hasPrefix("> ") || t.hasPrefix(">>") { l = String(t.dropFirst()).trimmingCharacters(in: .init(charactersIn: " ")) }
            if let r = l.range(of: #"^\s{0,3}#{1,6}\s+"#, options: .regularExpression) { l.removeSubrange(r) }
            if t.range(of: #"^\|?\s*:?-{3,}"#, options: .regularExpression) != nil, t.contains("|") || t.hasPrefix("-") && t.allSatisfy({ "-:| ".contains($0) }) { continue }
            l = l.replacingOccurrences(of: #"\[([^\]]+)\]\(([^)]+)\)"#, with: "$1 ($2)", options: .regularExpression)
            l = l.replacingOccurrences(of: #"(\*\*|__)(.+?)\1"#, with: "$2", options: .regularExpression)
            l = l.replacingOccurrences(of: #"(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])"#, with: "$1", options: .regularExpression)
            l = l.replacingOccurrences(of: #"`([^`]+)`"#, with: "$1", options: .regularExpression)
            lines.append(l)
        }
        return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// A markdown table as tab-separated rows: pastes into Sheets and Numbers as cells.
    static func tsv(_ table: String) -> String {
        table.components(separatedBy: "\n").compactMap { row -> String? in
            let t = row.trimmingCharacters(in: .whitespaces)
            if t.range(of: #"^\|?[\s:|-]+$"#, options: .regularExpression) != nil { return nil }
            var cells = t.components(separatedBy: "|").map { plain($0.trimmingCharacters(in: .whitespaces)) }
            if cells.first == "" { cells.removeFirst() }
            if cells.last == "" { cells.removeLast() }
            return cells.joined(separator: "\t")
        }.joined(separator: "\n")
    }

    /// Display text: inline markdown rendered, headings as bold lines, the terminal's colors.
    @MainActor static func attributed(_ s: String, size: CGFloat, dim: Bool, mono: Bool = false, markdown: Bool = true) -> NSAttributedString {
        let color = dim ? UIColor(Theme.text).withAlphaComponent(0.72) : UIColor(Theme.text)
        let base = mono ? UIFont.monospacedSystemFont(ofSize: size, weight: .regular) : UIFont.systemFont(ofSize: size)
        guard markdown, !mono else { return NSAttributedString(string: s, attributes: [.font: base, .foregroundColor: color]) }
        let out = NSMutableAttributedString()
        for (i, raw) in s.components(separatedBy: "\n").enumerated() {
            if i > 0 { out.append(NSAttributedString(string: "\n", attributes: [.font: base])) }
            var line = raw
            var font = base
            if let r = line.range(of: #"^\s{0,3}#{1,6}\s+"#, options: .regularExpression) {
                line.removeSubrange(r)
                font = .systemFont(ofSize: size + 1, weight: .bold)
            }
            let opts = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
            var a = (try? AttributedString(markdown: line, options: opts)) ?? AttributedString(line)
            a.uiKit.foregroundColor = color
            let ns = NSMutableAttributedString(a)
            ns.enumerateAttributes(in: NSRange(location: 0, length: ns.length)) { attrs, range, _ in
                var f = font
                if let intent = attrs[.inlinePresentationIntent] as? UInt {
                    let p = InlinePresentationIntent(rawValue: intent)
                    if p.contains(.code) { f = .monospacedSystemFont(ofSize: size - 1, weight: .regular) }
                    else if p.contains(.stronglyEmphasized) { f = .systemFont(ofSize: font.pointSize, weight: .bold) }
                    else if p.contains(.emphasized) { f = .italicSystemFont(ofSize: font.pointSize) }
                }
                ns.addAttribute(.font, value: f, range: range)
            }
            out.append(ns)
        }
        return out
    }
}
