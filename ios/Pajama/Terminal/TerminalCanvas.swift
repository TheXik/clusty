import SwiftTerm
import SwiftUI
import UIKit

/// SwiftTerm view that only shows what the bridge sends. It never echoes or runs anything locally.
/// It becomes first responder (shows the keyboard) only when direct typing is switched on.
final class MirrorTerminalView: TerminalView {
    var keyboardEnabled = false

    override var canBecomeFirstResponder: Bool { keyboardEnabled }
}

/// Bytes the keyboard produced, translated to protocol `key` names where one exists.
enum KeyTranslator {
    static func translate(_ bytes: [UInt8]) -> [Either] {
        let table: [[UInt8]: TermKey] = [
            [0x0D]: .enter, [0x0A]: .enter, [0x1B]: .esc, [0x09]: .tab, [0x1B, 0x5B, 0x5A]: .shiftTab,
            [0x03]: .ctrlC, [0x04]: .ctrlD, [0x1A]: .ctrlZ, [0x0C]: .ctrlL, [0x7F]: .backspace, [0x08]: .backspace,
            [0x1B, 0x5B, 0x41]: .up, [0x1B, 0x5B, 0x42]: .down, [0x1B, 0x5B, 0x43]: .right, [0x1B, 0x5B, 0x44]: .left,
            [0x1B, 0x4F, 0x41]: .up, [0x1B, 0x4F, 0x42]: .down, [0x1B, 0x4F, 0x43]: .right, [0x1B, 0x4F, 0x44]: .left,
            [0x1B, 0x5B, 0x35, 0x7E]: .pgup, [0x1B, 0x5B, 0x36, 0x7E]: .pgdn,
        ]
        if let k = table[bytes] { return [.key(k)] }
        return [.text(String(decoding: bytes, as: UTF8.self))]
    }

    enum Either: Equatable { case key(TermKey), text(String) }
}

/// Hosts the terminal at the Mac's exact cols x rows inside a pannable scroll view.
/// Font size defaults to "fit width". Pinch changes the real font size, so text stays sharp.
final class TerminalContainer: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate, TerminalViewDelegate {
    let scroll = UIScrollView()
    let term: MirrorTerminalView
    var onSend: ((KeyTranslator.Either) -> Void)?
    var onFontChange: ((CGFloat, Bool) -> Void)?
    /// Long press: open the selectable copy of the screen.
    var onSelectText: (() -> Void)?
    /// Swipe up: the next pane of a split tab. Only while the text fits the height, so a zoomed-in
    /// terminal still scrolls.
    var onSwipePane: ((Int) -> Void)?
    /// Pull down past the top: the history above the screen. The mirror holds only the visible rows.
    var onHistory: (() -> Void)?
    /// Every frame's screen rows, plain text, for reading a menu Claude draws.
    var onRows: (([String]) -> Void)?
    /// The last frame, for the selectable copy and for finding a tapped link.
    private var lastFrame = ""

    private(set) var cols = 80
    private(set) var rows = 24
    private(set) var fontSize: CGFloat = 12
    private(set) var fitWidth = true
    /// Landscape: "fit" means the whole grid, rows too, not only the width.
    var fitsHeight = false {
        didSet { if fitsHeight != oldValue, fitWidth { fitToWidth() } }
    }
    private var lastHeight: CGFloat = 0
    private var pinchStart: CGFloat = 12
    private var lastWidth: CGFloat = 0
    private var hasFrame = false

    static let minFont: CGFloat = 5
    static let maxFont: CGFloat = 30

    override init(frame: CGRect) {
        term = MirrorTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 300),
                                  font: UIFont.monospacedSystemFont(ofSize: 12, weight: .regular))
        super.init(frame: frame)
        backgroundColor = Theme.terminalBG
        scroll.delegate = self
        scroll.backgroundColor = Theme.terminalBG
        scroll.showsHorizontalScrollIndicator = true
        scroll.indicatorStyle = .white
        scroll.alwaysBounceVertical = true
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.keyboardDismissMode = .interactive
        addSubview(scroll)

        term.terminalDelegate = self
        term.isScrollEnabled = false
        term.allowMouseReporting = false
        term.nativeBackgroundColor = Theme.terminalBG
        term.nativeForegroundColor = Theme.terminalFG
        term.caretColor = UIColor(Theme.moon)
        term.installColors(Self.palette)
        term.changeScrollback(nil)
        term.inputAccessoryView = nil
        term.keyboardAppearance = .dark
        scroll.addSubview(term)
        term.resize(cols: cols, rows: rows)

        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(pinched(_:)))
        addGestureRecognizer(pinch)

        // SwiftTerm selects text only while it is first responder, which the mirror is not unless typing
        // is on, and every repaint would clear it anyway. A long press opens a UITextView copy instead.
        let press = UILongPressGestureRecognizer(target: self, action: #selector(pressed(_:)))
        press.minimumPressDuration = 0.4
        for g in term.gestureRecognizers ?? [] where g is UILongPressGestureRecognizer { g.require(toFail: press) }
        term.addGestureRecognizer(press)
        // SwiftTerm opens plain-text links only on pointer hover, never on a tap, so links are found here.
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped(_:)))
        tap.delegate = self
        term.addGestureRecognizer(tap)
        // Down is the pull into history, so only up steps through panes.
        let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swiped(_:)))
        swipe.direction = .up
        swipe.delegate = self
        addGestureRecognizer(swipe)
    }

    @objc private func swiped(_ g: UISwipeGestureRecognizer) {
        onSwipePane?(1)
    }

    /// How far past the top a pull must go to open the history.
    static let historyPull: CGFloat = 44

    /// The deepest pull past the top in the current drag. The rubber band springs back before the
    /// finger lifts, so the offset at the end alone misses quick pulls.
    private var deepestPull: CGFloat = 0

    func scrollViewWillBeginDragging(_ s: UIScrollView) { deepestPull = 0 }

    func scrollViewDidScroll(_ s: UIScrollView) {
        if s.isDragging { deepestPull = max(deepestPull, -s.contentOffset.y) }
    }

    func scrollViewDidEndDragging(_ s: UIScrollView, willDecelerate: Bool) {
        let pulled = max(deepestPull, -s.contentOffset.y)
        deepestPull = 0
        guard hasFrame, onHistory != nil, pulled > Self.historyPull else { return }
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        onHistory?()
    }

    override func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
        if g is UISwipeGestureRecognizer {
            return onSwipePane != nil && scroll.contentSize.height <= scroll.bounds.height + 1
        }
        return super.gestureRecognizerShouldBegin(g)
    }

    required init?(coder: NSCoder) { fatalError() }

    // MARK: Frames

    func apply(_ frame: ScreenFrame) {
        if frame.cols != cols || frame.rows != rows || !hasFrame {
            cols = max(1, frame.cols)
            rows = max(1, frame.rows)
            hasFrame = true
            term.resize(cols: cols, rows: rows)
            if fitWidth { fitToWidth() } else { relayout() }
        }
        lastFrame = frame.ansi
        var text = frame.ansi
        if let c = frame.cursor {
            text += "\u{1B}[\(c.y + 1);\(c.x + 1)H"
        }
        term.feed(text: text)
        onRows?(screenRows.map(TerminalText.plain))
    }

    /// The screen rows of the last frame, with their SGR codes.
    var screenRows: [String] { TerminalText.rows(ofFrame: lastFrame) }

    // MARK: Taps

    @objc private func pressed(_ g: UILongPressGestureRecognizer) {
        guard g.state == .began, hasFrame else { return }
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        onSelectText?()
    }

    @objc private func tapped(_ g: UITapGestureRecognizer) {
        guard g.state == .ended, hasFrame, let url = link(at: g.location(in: term)) else { return }
        UISelectionFeedbackGenerator().selectionChanged()
        UIApplication.shared.open(url)
    }

    /// The web link at a point in the terminal view, if any.
    func link(at p: CGPoint) -> URL? {
        // The view is sized to the grid plus one point.
        let w = (term.bounds.width - 1) / CGFloat(cols), h = (term.bounds.height - 1) / CGFloat(rows)
        guard w > 0, h > 0, p.x >= 0, p.y >= 0 else { return nil }
        return TerminalText.link(row: Int(p.y / h), col: Int(p.x / w), in: screenRows.map(TerminalText.plain), cols: cols)
    }

    func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    // MARK: Fonts

    /// Width of one cell per point of font size, for SF Mono.
    private static let advancePerPoint: CGFloat = {
        let f = UIFont.monospacedSystemFont(ofSize: 100, weight: .regular)
        return ("W" as NSString).size(withAttributes: [.font: f]).width / 100
    }()

    func setFont(_ size: CGFloat, fit: Bool) {
        let s = min(Self.maxFont, max(Self.minFont, (size * 2).rounded() / 2))
        fitWidth = fit
        guard abs(s - fontSize) > 0.01 else { relayout(); return }
        fontSize = s
        term.font = UIFont.monospacedSystemFont(ofSize: s, weight: .regular)
        term.resize(cols: cols, rows: rows)
        relayout()
        onFontChange?(s, fit)
    }

    /// Height of one row per point of font size, for SF Mono.
    private static let linePerPoint: CGFloat = UIFont.monospacedSystemFont(ofSize: 100, weight: .regular).lineHeight / 100

    func fitToWidth() {
        let avail = bounds.width - 8
        guard avail > 0 else { return }
        var size = avail / (CGFloat(cols) * Self.advancePerPoint)
        if fitsHeight, bounds.height > 8 {
            size = min(size, (bounds.height - 8) / (CGFloat(rows) * Self.linePerPoint))
        }
        setFont(floor(size * 2) / 2, fit: true)
    }

    @objc private func pinched(_ g: UIPinchGestureRecognizer) {
        switch g.state {
        case .began: pinchStart = fontSize
        case .changed: setFont(pinchStart * g.scale, fit: false)
        case .ended:
            UISelectionFeedbackGenerator().selectionChanged()
        default: break
        }
    }

    // MARK: Layout

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        let heightMatters = fitsHeight && abs(bounds.height - lastHeight) > 0.5
        if abs(bounds.width - lastWidth) > 0.5 || heightMatters {
            lastWidth = bounds.width
            lastHeight = bounds.height
            if fitWidth { fitToWidth(); return }
        }
        relayout()
    }

    private func relayout() {
        // Re-apply cols/rows after a font change, then size the view to exactly that grid.
        let optimal = term.getOptimalFrameSize().size
        let size = CGSize(width: ceil(optimal.width) + 1, height: ceil(optimal.height) + 1)
        let x = max(4, (bounds.width - size.width) / 2)
        term.frame = CGRect(origin: CGPoint(x: x, y: 4), size: size)
        scroll.contentSize = CGSize(width: max(bounds.width, size.width + 8), height: size.height + 8)
    }

    // MARK: TerminalViewDelegate

    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        // Forward only real keystrokes, never terminal replies to queries in the repaint stream.
        guard source.isFirstResponder else { return }
        for part in KeyTranslator.translate(Array(data)) { onSend?(part) }
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {}
    func setTerminalTitle(source: TerminalView, title: String) {}
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
    func scrolled(source: TerminalView, position: Double) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    func requestOpenLink(source: TerminalView, request: TerminalLinkRequest) {
        // OSC 8 links. Plain-text ones go through `tapped`.
        if let url = URL(string: request.link), ["http", "https"].contains(url.scheme) { UIApplication.shared.open(url) }
    }
    func bell(source: TerminalView) { UIImpactFeedbackGenerator(style: .light).impactOccurred() }

    // A softer 16-color palette that sits well on the night background.
    static let palette: [SwiftTerm.Color] = [
        (0x1C, 0x1F, 0x2B), (0xF2, 0x6D, 0x78), (0x7F, 0xD8, 0x8F), (0xF5, 0xCF, 0x7A),
        (0x7A, 0xA8, 0xFF), (0xC6, 0x9C, 0xFF), (0x6E, 0xD6, 0xE0), (0xC9, 0xCE, 0xDB),
        (0x4A, 0x50, 0x63), (0xFF, 0x8A, 0x94), (0x9C, 0xEB, 0xAA), (0xFF, 0xE0, 0x96),
        (0x9C, 0xC0, 0xFF), (0xD8, 0xB8, 0xFF), (0x93, 0xE8, 0xF0), (0xF2, 0xF4, 0xF8),
    ].map { SwiftTerm.Color(red: UInt16($0.0) * 257, green: UInt16($0.1) * 257, blue: UInt16($0.2) * 257) }
}

struct TerminalCanvas: UIViewRepresentable {
    var container: TerminalContainer

    func makeUIView(context: Context) -> TerminalContainer { container }
    func updateUIView(_ uiView: TerminalContainer, context: Context) {}
}
