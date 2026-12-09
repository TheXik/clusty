import AppKit
import BridgeCore
import SwiftUI

// The attention bubble: Clusty pops up top right under the menu bar and says which terminal needs you.
// One bubble at a time, drawn on every screen. It never takes focus and lets clicks through everywhere except over itself.
// What shows and when comes from BubblePolicy (BridgeCore), this file only draws it.

@MainActor
final class BubbleModel: ObservableObject {
    @Published var item: AttentionItem?
    @Published var more = 0
    @Published var visible = false
    /// Bumped to make Clusty hop.
    @Published var hop = 0
    /// True while the roaming Clusty flies in to take the mascot's place (Roamer.swift).
    @Published var mascotAway = false
}

enum BubbleMetrics {
    /// Transparent room around the bubble for its shadow and Clusty's hop.
    static let margin: CGFloat = 22
    static let cardWidth: CGFloat = 316
    static let mascot: CGFloat = 64
    static let tail: CGFloat = 9
    /// Distance from the screen's right edge and from the menu bar.
    static let screenInset: CGFloat = 10
}

final class BubblePanel: NSPanel {
    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 400, height: 160),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .floating
        becomesKeyOnlyIfNeeded = true
        hidesOnDeactivate = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isMovable = false
        isReleasedWhenClosed = false
        ignoresMouseEvents = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        setAccessibilityLabel("Clusty")
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

@MainActor
final class BubbleController {
    static let shared = BubbleController()

    let model = BubbleModel()
    /// One panel per screen, all showing the same model.
    private var panels: [(screen: NSScreen, panel: BubblePanel, hosting: FirstMouseHostingView<BubbleView>)] = []
    private var watchingScreens = false
    /// Every id shown since launch (also auto-hidden ones), so nothing pops up twice.
    private var shown: Set<String> = []
    /// The item on screen. Nil while the bubble fades out.
    private var current: String?
    private let appStart = AttentionTime.ms(Date())
    private var autoHide: DispatchWorkItem?
    private var mouseTimer: Timer?
    private var fadingUntil = Date.distantPast
    /// Measured by BubbleView. The panel is resized to it.
    var contentSize: CGSize = .zero {
        didSet { if contentSize != oldValue { place() } }
    }

    static let doneSeconds: TimeInterval = 12
    /// Test hook: `-bubbleIgnorePresence YES` shows bubbles even while idle or locked.
    private var ignorePresence: Bool { UserDefaults.standard.bool(forKey: "bubbleIgnorePresence") }
    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    func evaluate() {
        let presence = DesktopPresence.shared
        let items = AttentionWatcher.shared.items
        let session = presence.focusedSession
        let input = BubbleInput(
            items: items, shown: shown, current: current, seen: presence.seen,
            idleS: ignorePresence ? 0 : presence.idleS, locked: ignorePresence ? false : presence.locked,
            frontApp: session != nil ? BubblePolicy.itermBundle : presence.frontApp, focusedSession: session,
            appStart: appStart, now: AttentionTime.ms(Date()))
        let decision = BubblePolicy.decide(input)
        let live = Set(items.map(\.id))
        shown = shown.filter { live.contains($0) }

        if let cur = current, decision.hide.contains(cur) {
            dismiss()
            return
        }
        if let cur = current, let fresh = items.first(where: { $0.id == cur }), fresh != model.item {
            model.item = fresh
            place()
        }
        if model.more != decision.more { model.more = decision.more }
        if current == nil, Date() >= fadingUntil, let next = decision.show {
            present(next)
        }
    }

    // MARK: actions

    /// Show (button or a click on the bubble): ask the bridge to raise the tab, mark seen, hide.
    /// The terminal app comes forward natively at once, so something happens even while the bridge is
    /// slow (it polls desktop.json every 500 ms and its AppleScript takes seconds). The bridge then
    /// un-minimizes the right window and selects the tab. Its AppleScript activates first, so this early
    /// activation can never land on top of its selection.
    func showTapped() {
        guard let item = model.item, item.id == current else { return }
        if item.canFocus, let tab = item.tabId {
            DesktopPresence.shared.requestFocus(tabId: tab)
        }
        // markSeen writes desktop.json (with the focus request) before anything else moves.
        DesktopPresence.shared.markSeen(item.id)
        if let app = TerminalApp.running(for: item) {
            TerminalApp.bringForward(app)
        }
    }

    /// Later or the x: mark seen and hide.
    func laterTapped() {
        guard let item = model.item, item.id == current else { return }
        DesktopPresence.shared.markSeen(item.id)
    }

    // MARK: showing and hiding

    private func present(_ item: AttentionItem) {
        current = item.id
        shown.insert(item.id)
        model.item = item
        ensurePanels()
        model.visible = false
        place()
        for p in panels { p.panel.orderFrontRegardless() }
        startMouseTracking()
        DispatchQueue.main.async { [self] in
            guard current == item.id else { return }
            place()
            withAnimation(reduceMotion ? .easeOut(duration: 0.2) : .spring(response: 0.5, dampingFraction: 0.78)) {
                model.visible = true
            }
            if !reduceMotion {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) { self.model.hop += 1 }
            }
        }
        autoHide?.cancel()
        if item.kind == .done {
            // Done bubbles leave on their own, without counting as seen (the phone still gets it later).
            let work = DispatchWorkItem { [weak self] in
                guard let self, self.current == item.id else { return }
                self.dismiss()
            }
            autoHide = work
            DispatchQueue.main.asyncAfter(deadline: .now() + Self.doneSeconds, execute: work)
        }
    }

    private func dismiss() {
        current = nil
        autoHide?.cancel()
        autoHide = nil
        withAnimation(.easeIn(duration: 0.2)) { model.visible = false }
        fadingUntil = Date().addingTimeInterval(0.3)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [self] in
            if current == nil {
                for p in panels { p.panel.orderOut(nil) }
                stopMouseTracking()
            }
            evaluate()
        }
    }

    private func ensurePanels() {
        if !watchingScreens {
            watchingScreens = true
            NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                   object: nil, queue: .main) { _ in
                Task { @MainActor in BubbleController.shared.screensChanged() }
            }
        }
        let screens = NSScreen.screens
        guard panels.map(\.screen) != screens else { return }
        for p in panels { p.panel.orderOut(nil) }
        panels = screens.map { screen in
            let p = BubblePanel()
            let h = FirstMouseHostingView(rootView: BubbleView(model: model))
            h.sizingOptions = []
            p.contentView = h
            return (screen, p, h)
        }
    }

    /// A screen came, went or changed: one panel per screen again, still showing the bubble that is up.
    private func screensChanged() {
        guard !panels.isEmpty else { return }
        ensurePanels()
        place()
        if current != nil {
            for p in panels { p.panel.orderFrontRegardless() }
        }
    }

    /// Top right of every screen, just under the menu bar.
    func place() {
        guard let first = panels.first else { return }
        first.hosting.layoutSubtreeIfNeeded()
        let size = contentSize.width > 0 ? contentSize : first.hosting.fittingSize
        let m = BubbleMetrics.margin, inset = BubbleMetrics.screenInset
        for p in panels {
            let vf = p.screen.visibleFrame
            let frame = NSRect(x: (vf.maxX - inset + m - size.width).rounded(),
                               y: (vf.maxY - inset + m - size.height).rounded(),
                               width: ceil(size.width), height: ceil(size.height))
            if p.panel.frame != frame { p.panel.setFrame(frame, display: true) }
        }
    }

    /// The transparent margin lets clicks through, the bubble itself takes them.
    private func startMouseTracking() {
        guard mouseTimer == nil else { return }
        let t = Timer(timeInterval: 1.0 / 20, repeats: true) { _ in
            Task { @MainActor in BubbleController.shared.trackMouse() }
        }
        RunLoop.main.add(t, forMode: .common)
        mouseTimer = t
        trackMouse()
    }

    private func stopMouseTracking() {
        mouseTimer?.invalidate()
        mouseTimer = nil
        for p in panels { p.panel.ignoresMouseEvents = true }
    }

    private func trackMouse() {
        let mouse = NSEvent.mouseLocation
        for p in panels where p.panel.isVisible {
            let hot = p.panel.frame.insetBy(dx: BubbleMetrics.margin - 2, dy: BubbleMetrics.margin - 2)
            let inside = current != nil && hot.contains(mouse)
            if p.panel.ignoresMouseEvents == inside { p.panel.ignoresMouseEvents = !inside }
        }
    }
}

/// The terminal app an attention item lives in, read from its `where` ("Tab 3 · iTerm2"), and bringing
/// that app forward without ever launching it.
enum TerminalApp {
    /// The names the bridge writes after " · " (bridge/src/pty/backend.ts APP_BY_BUNDLE), with bundle ids.
    /// "tmux" and "Background" have no app of their own and are left out on purpose.
    static let bundles: [String: [String]] = [
        "iTerm2": [BubblePolicy.itermBundle],
        "Terminal": ["com.apple.Terminal"],
        "Ghostty": ["com.mitchellh.ghostty"],
        "Warp": ["dev.warp.Warp-Stable", "dev.warp.Warp-Preview"],
        "VS Code": ["com.microsoft.VSCode", "com.microsoft.VSCodeInsiders"],
        "Cursor": ["com.todesktop.230313mzl4w4u92"],
        "kitty": ["net.kovidgoyal.kitty"],
        "WezTerm": ["com.github.wez.wezterm"],
        "Alacritty": ["org.alacritty", "io.alacritty"],
    ]

    /// "iTerm2" from "Tab 3 · iTerm2", nil when the item does not say.
    static func name(of item: AttentionItem) -> String? {
        guard let w = item.where, let r = w.range(of: " · ", options: .backwards) else { return nil }
        let name = w[r.upperBound...].trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? nil : name
    }

    /// The running app the item came from. Nil when unknown or not running.
    static func running(for item: AttentionItem) -> NSRunningApplication? {
        guard let name = name(of: item), let ids = bundles[name] else { return nil }
        for id in ids {
            if let app = NSRunningApplication.runningApplications(withBundleIdentifier: id).first { return app }
        }
        return nil
    }

    /// Unhides and activates the app. Its key window comes forward, a minimized one stays minimized
    /// (the bridge's AppleScript un-minimizes the right window for iTerm2 tabs).
    @MainActor
    static func bringForward(_ app: NSRunningApplication) {
        if app.isHidden { _ = app.unhide() }
        _ = app.activate(options: [])
    }
}

// MARK: - views

struct BubbleView: View {
    @ObservedObject var model: BubbleModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if let item = model.item {
                content(item)
            }
        }
        .padding(BubbleMetrics.margin)
        .fixedSize()
        // The panel follows the content's size (the item, the "+2 more" line).
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
            BubbleController.shared.contentSize = size
        }
    }

    private func content(_ item: AttentionItem) -> some View {
        HStack(alignment: .top, spacing: 2) {
            mascot(item)
            BubbleCard(item: item, more: model.more)
        }
        .opacity(model.visible ? 1 : 0)
        .offset(x: model.visible ? 0 : 28, y: model.visible ? 0 : -4)
        .scaleEffect(model.visible ? 1 : 0.94, anchor: .topTrailing)
    }

    private func mascot(_ item: AttentionItem) -> some View {
        CloudFace(mood: item.kind == .waiting ? .surprised : .happy, size: BubbleMetrics.mascot, zoom: 1.2)
            .shadow(color: .black.opacity(0.22), radius: 6, y: 3)
            .opacity(model.mascotAway ? 0 : 1)
            .keyframeAnimator(initialValue: Hop(), trigger: model.hop) { view, hop in
                view.scaleEffect(x: hop.squashX, y: hop.squashY, anchor: .bottom)
                    .offset(y: hop.y)
                    .rotationEffect(.degrees(hop.tilt))
            } keyframes: { _ in
                KeyframeTrack(\.y) {
                    CubicKeyframe(0, duration: 0.08)
                    SpringKeyframe(-14, duration: 0.2, spring: .snappy)
                    SpringKeyframe(0, duration: 0.42, spring: .bouncy(duration: 0.42, extraBounce: 0.25))
                }
                KeyframeTrack(\.squashY) {
                    CubicKeyframe(0.9, duration: 0.08)
                    CubicKeyframe(1.06, duration: 0.18)
                    CubicKeyframe(1, duration: 0.22)
                    CubicKeyframe(0.95, duration: 0.08)
                    SpringKeyframe(1, duration: 0.2)
                }
                KeyframeTrack(\.squashX) {
                    CubicKeyframe(1.08, duration: 0.08)
                    CubicKeyframe(0.96, duration: 0.18)
                    CubicKeyframe(1, duration: 0.22)
                    CubicKeyframe(1.04, duration: 0.08)
                    SpringKeyframe(1, duration: 0.2)
                }
                KeyframeTrack(\.tilt) {
                    CubicKeyframe(0, duration: 0.1)
                    CubicKeyframe(-6, duration: 0.2)
                    SpringKeyframe(0, duration: 0.4, spring: .bouncy)
                }
            }
            .padding(.top, 4)
            .accessibilityHidden(true)
    }
}

private struct Hop {
    var y: CGFloat = 0
    var squashX: CGFloat = 1
    var squashY: CGFloat = 1
    var tilt: Double = 0
}

/// The speech bubble with the item's words and its buttons.
struct BubbleCard: View {
    let item: AttentionItem
    let more: Int
    @State private var hover = false

    private var shape: SpeechBubbleShape { SpeechBubbleShape(tail: BubbleMetrics.tail, tailY: 32, radius: 20) }
    private var accent: Color { item.kind == .waiting ? Color(red: 0.96, green: 0.55, blue: 0.13) : Palette.green }
    private var statusText: String { item.kind == .waiting ? "Needs you" : "Finished" }
    private var titleText: String {
        if !item.title.isEmpty { return item.title }
        return item.kind == .waiting ? "A terminal needs you" : "A terminal finished"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Text(titleText)
                .font(.system(size: 14.5, weight: .bold, design: .rounded))
                .foregroundStyle(.primary)
                .lineLimit(1)
                .truncationMode(.tail)
                .padding(.top, 5)
            if let s = item.subtitle {
                Text(s)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.top, 2)
            }
            if let d = item.detail {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 8.5, weight: .heavy))
                        .foregroundStyle(accent)
                    Text(d)
                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                        .foregroundStyle(.primary.opacity(0.85))
                        .lineLimit(1)
                        .truncationMode(.tail)
                }
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 8, style: .continuous).fill(Color.primary.opacity(0.06)))
                .padding(.top, 9)
            }
            footer.padding(.top, 11)
        }
        .padding(.vertical, 13)
        .padding(.leading, 15 + BubbleMetrics.tail)
        .padding(.trailing, 13)
        .frame(width: BubbleMetrics.cardWidth, alignment: .leading)
        .background { background }
        .contentShape(shape)
        .onTapGesture { BubbleController.shared.showTapped() }
        .onHover { hover = $0 }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(statusText): \(titleText)")
    }

    private var header: some View {
        HStack(spacing: 6) {
            Circle().fill(accent).frame(width: 7, height: 7)
                .shadow(color: accent.opacity(0.6), radius: 3)
            Text(statusText.uppercased())
                .font(.system(size: 10, weight: .heavy, design: .rounded))
                .tracking(0.6)
                .foregroundStyle(accent)
            Spacer(minLength: 0)
            Button { BubbleController.shared.laterTapped() } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 8.5, weight: .bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(Color.primary.opacity(hover ? 0.08 : 0.05)))
                    .contentShape(Circle())
            }
            .buttonStyle(PressStyle())
            .accessibilityLabel("Dismiss")
            .accessibilityHint("Hides this alert and marks it seen")
        }
    }

    private var footer: some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                if let w = item.where {
                    Text(w)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                if more > 0 {
                    Text("+\(more) more")
                        .font(.system(size: 10.5, weight: .semibold, design: .rounded))
                        .foregroundStyle(.tertiary)
                        .accessibilityLabel("\(more) more waiting")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if item.kind == .waiting {
                BubbleButton(title: "Later", primary: false) { BubbleController.shared.laterTapped() }
                    .accessibilityLabel("Later")
                    .accessibilityHint("Hides this alert and marks it seen")
            }
            if item.canFocus {
                BubbleButton(title: "Show", primary: true) { BubbleController.shared.showTapped() }
                    .accessibilityLabel("Show")
                    .accessibilityHint("Brings this terminal tab to the front")
            }
        }
    }

    private var background: some View {
        ZStack {
            // Soft shadow drawn in the window (the vibrancy below samples the desktop, not this).
            shape.fill(Color.black.opacity(0.16)).blur(radius: 10).offset(y: 5)
            shape.fill(Color.black.opacity(0.08)).blur(radius: 1.5).offset(y: 0.5)
            VibrancyView(shape: shape)
            // Keeps the text readable over busy or dark windows, also in light mode.
            shape.fill(Color(nsColor: .windowBackgroundColor).opacity(0.55))
            shape.fill(LinearGradient(colors: [Color.white.opacity(hover ? 0.10 : 0.06), Color.white.opacity(0)],
                                      startPoint: .top, endPoint: .bottom))
            shape.stroke(Color.primary.opacity(0.10), lineWidth: 0.5)
        }
    }
}

struct BubbleButton: View {
    let title: String
    let primary: Bool
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12, weight: .bold, design: .rounded))
                .foregroundStyle(primary ? Color.white : Color.primary)
                .padding(.horizontal, 14)
                .frame(height: 26)
                .background {
                    Capsule().fill(primary ? AnyShapeStyle(LinearGradient(colors: [Color(red: 0.27, green: 0.56, blue: 0.93), Palette.blue],
                                                                          startPoint: .top, endPoint: .bottom))
                                           : AnyShapeStyle(Color.primary.opacity(hover ? 0.12 : 0.07)))
                        .brightness(primary && hover ? 0.05 : 0)
                }
                .shadow(color: primary ? Palette.blue.opacity(0.35) : .clear, radius: 4, y: 2)
                .contentShape(Capsule())
        }
        .buttonStyle(PressStyle())
        .onHover { hover = $0 }
    }
}

/// A rounded bubble with a small tail on the left, pointing at Clusty.
struct SpeechBubbleShape: Shape {
    var tail: CGFloat
    var tailY: CGFloat
    var radius: CGFloat

    func path(in rect: CGRect) -> Path {
        let bx = rect.minX + tail
        let r = min(radius, (rect.maxX - bx) / 2, rect.height / 2)
        let ty = min(max(tailY, rect.minY + r + 8), rect.maxY - r - 8)
        var p = Path()
        p.move(to: CGPoint(x: bx + r, y: rect.minY))
        p.addLine(to: CGPoint(x: rect.maxX - r, y: rect.minY))
        p.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.minY), tangent2End: CGPoint(x: rect.maxX, y: rect.minY + r), radius: r)
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - r))
        p.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.maxY), tangent2End: CGPoint(x: rect.maxX - r, y: rect.maxY), radius: r)
        p.addLine(to: CGPoint(x: bx + r, y: rect.maxY))
        p.addArc(tangent1End: CGPoint(x: bx, y: rect.maxY), tangent2End: CGPoint(x: bx, y: rect.maxY - r), radius: r)
        p.addLine(to: CGPoint(x: bx, y: ty + 8))
        // The tail: a soft point that leans up toward Clusty's face.
        p.addQuadCurve(to: CGPoint(x: rect.minX, y: ty - 3), control: CGPoint(x: bx - 1, y: ty + 3))
        p.addQuadCurve(to: CGPoint(x: bx, y: ty - 7), control: CGPoint(x: bx - 3, y: ty - 5))
        p.addLine(to: CGPoint(x: bx, y: rect.minY + r))
        p.addArc(tangent1End: CGPoint(x: bx, y: rect.minY), tangent2End: CGPoint(x: bx + r, y: rect.minY), radius: r)
        p.closeSubpath()
        return p
    }
}

/// Behind-window vibrancy cut to a shape (maskImage, so the blur follows the tail too).
/// Always active, because the panel is never key.
struct VibrancyView: NSViewRepresentable {
    let shape: SpeechBubbleShape

    func makeNSView(context: Context) -> ShapedEffectView {
        let v = ShapedEffectView()
        v.material = .popover
        v.blendingMode = .behindWindow
        v.state = .active
        v.shape = shape
        return v
    }

    func updateNSView(_ v: ShapedEffectView, context: Context) {
        v.shape = shape
        v.needsLayout = true
    }
}

final class ShapedEffectView: NSVisualEffectView {
    var shape: SpeechBubbleShape?
    private var maskedSize: CGSize = .zero

    override func layout() {
        super.layout()
        guard let shape, bounds.size != maskedSize, bounds.width > 0, bounds.height > 0 else { return }
        maskedSize = bounds.size
        let path = shape.path(in: CGRect(origin: .zero, size: bounds.size)).cgPath
        maskImage = NSImage(size: bounds.size, flipped: true) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            ctx.addPath(path)
            ctx.setFillColor(NSColor.black.cgColor)
            ctx.fillPath()
            return true
        }
    }
}
