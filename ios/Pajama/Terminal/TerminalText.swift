import Foundation

/// Plain text and links in the bridge's screen frames. Foundation only, so the protocol checks can run it on macOS.
enum TerminalText {
    /// Rows of a full repaint frame (`ESC[H ESC[2J` + rows joined by CRLF), still with their SGR codes.
    static func rows(ofFrame ansi: String) -> [String] {
        var s = Substring(ansi)
        for prefix in ["\u{1B}[H", "\u{1B}[2J"] where s.hasPrefix(prefix) { s = s.dropFirst(prefix.count) }
        return s.components(separatedBy: "\r\n")
    }

    /// The text of one row with every escape sequence removed.
    static func plain(_ s: String) -> String {
        var out = ""
        var it = s.unicodeScalars.makeIterator()
        while let c = it.next() {
            guard c == "\u{1B}" else { out.unicodeScalars.append(c); continue }
            guard let next = it.next() else { break }
            if next == "[" {
                while let p = it.next(), !(0x40...0x7E).contains(p.value) {}
            } else if next == "]" {
                while let p = it.next() {
                    if p == "\u{07}" { break }
                    if p == "\u{1B}" { _ = it.next(); break }
                }
            }
        }
        return out
    }

    private static let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    /// Web links in `text`: only ones written with http(s):// or www., so file names like README.md never count.
    static func links(in text: String) -> [(range: NSRange, url: URL)] {
        guard let detector else { return [] }
        let ns = text as NSString
        return detector.matches(in: text, range: NSRange(location: 0, length: ns.length)).compactMap { m in
            guard let url = m.url, ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return nil }
            let written = ns.substring(with: m.range).lowercased()
            guard written.hasPrefix("http://") || written.hasPrefix("https://") || written.hasPrefix("www.") else { return nil }
            return (m.range, url)
        }
    }

    /// The link under a tap at `row`, `col` of the plain screen rows. A long link wraps over full rows,
    /// so the rows it spans are joined before looking.
    static func link(row: Int, col: Int, in lines: [String], cols: Int) -> URL? {
        guard lines.indices.contains(row), col >= 0, cols > 0 else { return nil }
        func full(_ i: Int) -> Bool {
            let l = Array(lines[i])
            return l.count >= cols && l[cols - 1] != " "
        }
        var first = row
        while first > 0, full(first - 1) { first -= 1 }
        var last = row
        while last < lines.count - 1, full(last) { last += 1 }
        var text = ""
        var offset = 0
        for i in first...last {
            let line = i < last ? String(lines[i].prefix(cols)) : lines[i]
            if i == row {
                guard col < line.count else { return nil }
                offset = (text as NSString).length + (String(line.prefix(col)) as NSString).length
            }
            text += line
        }
        return links(in: text).first { NSLocationInRange(offset, $0.range) }?.url
    }
}
