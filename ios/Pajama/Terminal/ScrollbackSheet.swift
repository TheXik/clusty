import SwiftUI
import UIKit

/// Terminal text you can really select and copy, with tappable web links.
/// Opens on the rows that were on screen (long press on the terminal), then swaps in the scrollback.
struct ScrollbackSheet: View {
    /// The machine the session is on.
    let slot: String
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let sessionId: String
    let title: String
    /// The screen rows when it opened, with their SGR codes, shown at once.
    var screen: [String] = []
    @State private var lines: [String] = []
    @State private var loading = true
    @State private var error: String?
    @State private var fontSize: CGFloat = 12
    /// Claude's answers as source text. Nil: still loading (or the request failed).
    @State private var replies: [ParsedReply]?
    @State private var repliesFailed = false
    /// The view the user picked last time. The picker shows from the first frame (when the bridge has
    /// `replies`), so nothing moves or flips later under a selection.
    @AppStorage("scrollback.mode") private var mode = Mode.replies
    enum Mode: String, Hashable { case replies, terminal }
    private var hasReplies: Bool { model.supportsReplies(on: slot) }

    var body: some View {
        NavigationStack {
            Group {
                if hasReplies, mode == .replies {
                    if let replies, replies.isEmpty {
                        ContentUnavailableView("No answers yet", systemImage: "text.bubble",
                                               description: Text("Clean text shows Claude's answers in this tab after its next reply. Use Terminal for anything else."))
                    } else if let replies {
                        RepliesView(replies: replies, fontSize: max(13, fontSize + 2)) { await loadReplies() }
                    } else if repliesFailed {
                        ContentUnavailableView("Couldn't load answers", systemImage: "wifi.exclamationmark", description: Text("Use Terminal, or close and open again."))
                    } else {
                        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                } else if lines.isEmpty, loading {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if lines.isEmpty {
                    ContentUnavailableView("No scrollback", systemImage: "scroll", description: Text(error ?? ""))
                } else {
                    SelectableTerminalText(lines: lines, fontSize: fontSize)
                        .ignoresSafeArea(.container, edges: .bottom)
                }
            }
            .background(Color(Theme.terminalBG))
            .safeAreaInset(edge: .top) {
                if hasReplies {
                    Picker("View", selection: $mode) {
                        Text("Clean text").tag(Mode.replies)
                        Text("Terminal").tag(Mode.terminal)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 12).padding(.vertical, 6)
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                ToolbarItemGroup(placement: .topBarLeading) {
                    Button { fontSize = max(7, fontSize - 1) } label: { Image(systemName: "textformat.size.smaller") }
                        .accessibilityLabel("Smaller text")
                    Button { fontSize = min(22, fontSize + 1) } label: { Image(systemName: "textformat.size.larger") }
                        .accessibilityLabel("Larger text")
                }
            }
        }
        .task { if hasReplies { await loadReplies() } }
        .task {
            lines = screen
            do {
                let raw = try await model.scrollback(sessionId, on: slot)
                if !raw.isEmpty { lines = raw }
            } catch {
                self.error = error.localizedDescription
            }
            loading = false
        }
    }

    private func loadReplies() async {
        do {
            let raw = try await model.replies(sessionId, on: slot) ?? []
            replies = raw.enumerated().map { ParsedReply($1, id: $0) }
            repliesFailed = false
        } catch { if replies == nil { repliesFailed = true } }
    }
}

/// The terminal's history in place of the live mirror: scrollback plus screen, opened at the bottom.
/// The mirror shows only the visible rows, so scrolling up needs the bridge's scrollback.
struct TerminalHistory: View {
    let slot: String
    let sessionId: String
    /// The rows on screen when it opened, shown until the scrollback arrives.
    var screen: [String]
    var fontSize: CGFloat
    var onClose: () -> Void
    @Environment(AppModel.self) private var model
    @State private var lines: [String] = []
    @State private var failed = false

    var body: some View {
        SelectableTerminalText(lines: lines.isEmpty ? screen : lines, fontSize: fontSize, compact: true)
            .background(Color(Theme.terminalBG))
            .overlay(alignment: .top) {
                if failed {
                    Label("Couldn't load history", systemImage: "wifi.exclamationmark")
                        .font(Theme.mono(12, weight: .semibold))
                        .padding(.horizontal, 12).padding(.vertical, 6)
                        .glassEffect(.regular.tint(.orange.opacity(0.2)), in: .capsule)
                        .padding(.top, 10)
                }
            }
            .overlay(alignment: .bottom) {
                Button(action: onClose) {
                    Label("Live", systemImage: "arrow.down.to.line")
                        .font(Theme.mono(13, weight: .semibold))
                        .padding(.horizontal, 16).padding(.vertical, 10)
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
                .padding(.bottom, 12)
                .accessibilityIdentifier("terminal.history.live")
                .accessibilityLabel("Back to the live terminal")
            }
            .task(id: sessionId) {
                do {
                    let raw = try await model.scrollback(sessionId, on: slot)
                    if !raw.isEmpty { lines = raw }
                } catch { failed = true }
            }
    }
}

/// A read-only UITextView: iOS selection handles, the Copy and Share menu, links open on tap.
struct SelectableTerminalText: UIViewRepresentable {
    var lines: [String]
    var fontSize: CGFloat
    /// Same margins as the live terminal, so a full-width row does not wrap.
    var compact = false

    func makeUIView(context: Context) -> UITextView {
        let v = UITextView()
        v.isEditable = false
        v.isSelectable = true
        v.backgroundColor = Theme.terminalBG
        v.textContainerInset = compact ? UIEdgeInsets(top: 4, left: 4, bottom: 72, right: 4)
            : UIEdgeInsets(top: 12, left: 8, bottom: 24, right: 8)
        if compact { v.textContainer.lineFragmentPadding = 0 }
        v.indicatorStyle = .white
        v.alwaysBounceVertical = true
        v.linkTextAttributes = [.underlineStyle: NSUnderlineStyle.single.rawValue, .foregroundColor: UIColor(Theme.moon)]
        v.accessibilityIdentifier = "terminal.selectable"
        return v
    }

    func updateUIView(_ v: UITextView, context: Context) {
        let key = Key(count: lines.count, last: lines.last, fontSize: fontSize)
        guard key != context.coordinator.shown else { return }
        // The scrollback replacing the screen rows would drop a selection the user already made.
        if context.coordinator.shown?.fontSize == fontSize, v.selectedRange.length > 0 { return }
        let first = context.coordinator.shown == nil || context.coordinator.shown?.fontSize == fontSize
        context.coordinator.shown = key
        v.attributedText = ANSI.attributed(lines, size: fontSize)
        if first {
            DispatchQueue.main.async {
                v.layoutIfNeeded()
                let bottom = max(-v.adjustedContentInset.top, v.contentSize.height - v.bounds.height + v.adjustedContentInset.bottom)
                v.setContentOffset(CGPoint(x: 0, y: bottom), animated: false)
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    struct Key: Equatable { var count: Int; var last: String?; var fontSize: CGFloat }
    final class Coordinator { var shown: Key? }
}

/// Minimal SGR parser: 16, 256 and truecolor foreground, bold, dim, italic, underline, inverse.
/// Other escape sequences are dropped.
enum ANSI {
    /// The rows as one string for UIKit, colored, with web links marked.
    static func attributed(_ lines: [String], size: CGFloat) -> NSAttributedString {
        let out = NSMutableAttributedString()
        let regular = UIFont.monospacedSystemFont(ofSize: size, weight: .regular)
        let bold = UIFont.monospacedSystemFont(ofSize: size, weight: .bold)
        for (i, line) in lines.enumerated() {
            if i > 0 { out.append(NSAttributedString(string: "\n", attributes: [.font: regular])) }
            out.append(attributed(line, regular: regular, bold: bold))
        }
        for link in TerminalText.links(in: out.string) { out.addAttribute(.link, value: link.url, range: link.range) }
        return out
    }

    static func attributed(_ s: String, regular: UIFont, bold: UIFont) -> NSAttributedString {
        let out = NSMutableAttributedString()
        var style = Style()
        var buf = ""
        var it = s.unicodeScalars.makeIterator()

        func flush() {
            guard !buf.isEmpty else { return }
            let fg = style.fg ?? Theme.terminalFG
            var attrs: [NSAttributedString.Key: Any] = [.font: style.bold ? bold : regular]
            if style.inverse {
                attrs[.foregroundColor] = Theme.terminalBG
                attrs[.backgroundColor] = fg
            } else {
                attrs[.foregroundColor] = style.dim ? fg.withAlphaComponent(0.6) : fg
                if let bg = style.bg { attrs[.backgroundColor] = bg }
            }
            if style.underline { attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue }
            if style.italic { attrs[.obliqueness] = 0.15 }
            out.append(NSAttributedString(string: buf, attributes: attrs))
            buf = ""
        }

        while let c = it.next() {
            guard c == "\u{1B}" else { buf.unicodeScalars.append(c); continue }
            guard let next = it.next() else { break }
            if next == "[" {
                var params = ""
                var final: Unicode.Scalar?
                while let p = it.next() {
                    if (0x40...0x7E).contains(p.value) { final = p; break }
                    params.unicodeScalars.append(p)
                }
                if final == "m" {
                    flush()
                    style.apply(params.split(separator: ";", omittingEmptySubsequences: false).map { Int($0) ?? 0 })
                }
            } else if next == "]" {
                // OSC: skip to BEL or ST.
                while let p = it.next() {
                    if p == "\u{07}" { break }
                    if p == "\u{1B}" { _ = it.next(); break }
                }
            }
        }
        flush()
        return out
    }

    struct Style {
        var fg: UIColor?
        var bg: UIColor?
        var bold = false, dim = false, italic = false, underline = false, inverse = false

        mutating func apply(_ codes: [Int]) {
            var i = 0
            let codes = codes.isEmpty ? [0] : codes
            while i < codes.count {
                let c = codes[i]
                switch c {
                case 0: self = Style()
                case 1: bold = true
                case 2: dim = true
                case 3: italic = true
                case 4: underline = true
                case 7: inverse = true
                case 22: bold = false; dim = false
                case 23: italic = false
                case 24: underline = false
                case 27: inverse = false
                case 30...37: fg = ANSI.base(c - 30)
                case 90...97: fg = ANSI.base(c - 90 + 8)
                case 39: fg = nil
                case 40...47: bg = ANSI.base(c - 40)
                case 100...107: bg = ANSI.base(c - 100 + 8)
                case 49: bg = nil
                case 38, 48:
                    var color: UIColor?
                    if i + 2 < codes.count, codes[i + 1] == 5 {
                        color = ANSI.xterm256(codes[i + 2]); i += 2
                    } else if i + 4 < codes.count, codes[i + 1] == 2 {
                        color = UIColor(red: CGFloat(codes[i + 2]) / 255, green: CGFloat(codes[i + 3]) / 255, blue: CGFloat(codes[i + 4]) / 255, alpha: 1)
                        i += 4
                    }
                    if c == 38 { fg = color } else { bg = color }
                default: break
                }
                i += 1
            }
        }
    }

    static func base(_ i: Int) -> UIColor {
        let c = TerminalContainer.palette[max(0, min(15, i))]
        return UIColor(red: CGFloat(c.red) / 65535, green: CGFloat(c.green) / 65535, blue: CGFloat(c.blue) / 65535, alpha: 1)
    }

    static func xterm256(_ n: Int) -> UIColor {
        switch n {
        case 0..<16: return base(n)
        case 16..<232:
            let v = n - 16
            let steps: [CGFloat] = [0, 95, 135, 175, 215, 255]
            return UIColor(red: steps[v / 36] / 255, green: steps[(v / 6) % 6] / 255, blue: steps[v % 6] / 255, alpha: 1)
        default:
            return UIColor(white: CGFloat(8 + (n - 232) * 10) / 255, alpha: 1)
        }
    }
}
