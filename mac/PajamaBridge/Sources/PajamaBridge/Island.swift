import AppKit
import BridgeCore
import SwiftUI

// The island: a small black shape at the top centre of the main screen.
// On a notch MacBook it sits over the menu bar around the camera, its two ears sticking out
// left and right. Elsewhere it is a pill just under the menu bar. It expands on hover or click.
// The panel is transparent and lets clicks through everywhere except over the shape itself.

/// Sizes of the island, in points.
struct IslandMetrics: Equatable {
    var notch: CGSize?
    /// Height of the open island's content, measured from the SwiftUI layout (never a fixed guess).
    var panelHeight: CGFloat = 200

    static let windowSize = CGSize(width: 460, height: 600)
    static let ear: CGFloat = 56
    static let fillet: CGFloat = 10
    static let expandedWidth: CGFloat = 380
    static let pillWidth: CGFloat = 150
    /// Room left under the open island inside the panel, for the drop shadow and the pulse glow.
    static let bottomRoom: CGFloat = 32

    var topPad: CGFloat { notch == nil ? 6 : 0 }
    var topRowHeight: CGFloat { notch?.height ?? 34 }
    /// The open pill drops its top row (the big cloud takes over), the notch keeps the menu bar band.
    var expandedTopRow: CGFloat { notch?.height ?? 4 }
    var collapsed: CGSize { notch.map { CGSize(width: $0.width + 2 * Self.ear, height: $0.height) } ?? CGSize(width: Self.pillWidth, height: 34) }
    /// The tallest the open island may get inside the panel.
    var maxPanelHeight: CGFloat { Self.windowSize.height - topPad - expandedTopRow - Self.bottomRoom }
    var expanded: CGSize { CGSize(width: Self.expandedWidth, height: expandedTopRow + min(panelHeight, maxPanelHeight)) }
    /// Horizontal room the concave top corners take on each side (notch mode only).
    var sideFillet: CGFloat { notch == nil ? 0 : Self.fillet }
}

@MainActor
final class IslandState: ObservableObject {
    @Published var expanded = false
    /// The "Details" section of the open island. Closed again whenever the island closes.
    @Published var detailsOpen = false
    @Published var metrics = IslandMetrics()
}

/// Shows the full window from anywhere. The menu bar label and the window register the SwiftUI action.
@MainActor
enum WindowOpener {
    static var open: (() -> Void)?

    static func show() {
        DockPolicy.windowOpen = true
        if let open {
            open()
        } else if let w = NSApp.windows.first(where: { $0.title == "Clusty" && !($0 is NSPanel) }) {
            w.makeKeyAndOrderFront(nil)
        }
        NSApp.activate(ignoringOtherApps: true)
    }
}

/// Dock icon: hidden (accessory) while the full window is closed, if the setting says so.
@MainActor
enum DockPolicy {
    static var windowOpen = false { didSet { apply() } }
    static var hideDock: Bool { UserDefaults.standard.object(forKey: "hideDock") as? Bool ?? true }

    static func apply() {
        let want: NSApplication.ActivationPolicy = (!hideDock || windowOpen) ? .regular : .accessory
        if NSApp.activationPolicy() != want { NSApp.setActivationPolicy(want) }
    }
}

final class IslandPanel: NSPanel {
    init() {
        super.init(contentRect: NSRect(origin: .zero, size: IslandMetrics.windowSize),
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = true
        hidesOnDeactivate = false
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isMovable = false
        isReleasedWhenClosed = false
        ignoresMouseEvents = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    /// Keep the frame where it is put, also over the menu bar.
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// The first click on a button acts right away, the panel never becomes key.
final class FirstMouseHostingView<Content: View>: NSHostingView<Content> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class IslandController {
    static let shared = IslandController()

    let state = IslandState()
    private var panel: IslandPanel?
    private var timer: Timer?
    private var hoverSince: Date?
    private var leftSince: Date?
    /// Opened from elsewhere (a double click on the roaming Clusty): stays open until then without a hover.
    private var holdOpenUntil = Date.distantPast

    var enabled: Bool { UserDefaults.standard.object(forKey: "showIsland") as? Bool ?? true }
    /// Test hook: `-islandPinned YES` keeps the island open.
    private var pinned: Bool { UserDefaults.standard.bool(forKey: "islandPinned") }
    /// Test hook: `-islandDetails YES` opens the Details section.
    private var detailsPinned: Bool { UserDefaults.standard.bool(forKey: "islandDetails") }

    func refresh() {
        if enabled { show() } else { hide() }
    }

    private func show() {
        if panel == nil {
            let p = IslandPanel()
            let view = IslandView(bridge: BridgeController.shared, state: state, focus: FocusWatcher.shared)
            p.contentView = FirstMouseHostingView(rootView: view)
            panel = p
            NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                                   object: nil, queue: .main) { _ in
                Task { @MainActor in IslandController.shared.place() }
            }
        }
        place()
        FocusWatcher.shared.begin()
        if pinned { state.expanded = true }
        if detailsPinned { state.detailsOpen = true }
        panel?.orderFrontRegardless()
        if timer == nil {
            let t = Timer(timeInterval: 1.0 / 30, repeats: true) { _ in
                Task { @MainActor in IslandController.shared.tick() }
            }
            RunLoop.main.add(t, forMode: .common)
            timer = t
        }
    }

    private func hide() {
        FocusWatcher.shared.end()
        timer?.invalidate()
        timer = nil
        panel?.orderOut(nil)
        collapse()
    }

    /// Main screen (the one with the menu bar). Notch from the auxiliary top areas, else a pill.
    func place() {
        guard let panel, let screen = NSScreen.screens.first else { return }
        var notch: CGSize?
        var midX = screen.frame.midX
        // Test hook: `-islandNoNotch YES` shows the pill even on a notch screen.
        let noNotch = UserDefaults.standard.bool(forKey: "islandNoNotch")
        if !noNotch, screen.safeAreaInsets.top > 0, let l = screen.auxiliaryTopLeftArea, let r = screen.auxiliaryTopRightArea, r.minX > l.maxX {
            notch = CGSize(width: r.minX - l.maxX, height: l.height)
            midX = screen.frame.minX + (l.maxX + r.minX) / 2
        }
        state.metrics.notch = notch
        let size = IslandMetrics.windowSize
        let top = notch == nil ? screen.visibleFrame.maxY : screen.frame.maxY
        panel.level = notch == nil ? .floating : .screenSaver
        panel.setFrame(NSRect(x: (midX - size.width / 2).rounded(), y: top - size.height, width: size.width, height: size.height),
                       display: true)
    }

    /// The visible shape in screen coordinates (its target size, not the animated one).
    private func shapeRect() -> NSRect {
        guard let panel else { return .zero }
        let m = state.metrics
        let size = state.expanded ? m.expanded : m.collapsed
        let f = panel.frame
        return NSRect(x: f.midX - size.width / 2, y: f.maxY - m.topPad - size.height, width: size.width, height: size.height)
    }

    private func tick() {
        guard let panel, panel.isVisible else { return }
        let inside = shapeRect().insetBy(dx: -2, dy: -2).contains(NSEvent.mouseLocation)
        if panel.ignoresMouseEvents == inside { panel.ignoresMouseEvents = !inside }
        if pinned { return }
        let now = Date()
        if inside {
            leftSince = nil
            if !state.expanded {
                if let h = hoverSince {
                    if now.timeIntervalSince(h) > 0.25 { state.expanded = true }
                } else { hoverSince = now }
            }
        } else {
            hoverSince = nil
            if state.expanded, now >= holdOpenUntil {
                if let l = leftSince {
                    if now.timeIntervalSince(l) > 0.3 { collapse(); leftSince = nil }
                } else { leftSince = now }
            }
        }
    }

    func toggle() {
        if state.expanded { collapse() } else { state.expanded = true }
        hoverSince = nil
        leftSince = nil
    }

    /// Opens the island for a few seconds, also while the pointer is elsewhere. Hovering keeps it open after that
    /// as usual. With the island off it shows the full window instead.
    func openBriefly(seconds: TimeInterval = 4) {
        guard enabled, panel?.isVisible == true else {
            WindowOpener.show()
            return
        }
        state.expanded = true
        hoverSince = nil
        leftSince = nil
        holdOpenUntil = Date().addingTimeInterval(seconds)
    }

    private func collapse() {
        state.expanded = false
        if !detailsPinned { state.detailsOpen = false }
    }

    func openWindow() {
        if !pinned { collapse() }
        WindowOpener.show()
    }
}

/// Flat top, rounded bottom corners, and concave joins at the top corners so the black
/// flows out of the menu bar. `fillet` 0 draws a plain rounded rectangle (pill mode).
struct IslandShape: Shape {
    var fillet: CGFloat
    var radius: CGFloat

    var animatableData: CGFloat {
        get { radius }
        set { radius = newValue }
    }

    func path(in rect: CGRect) -> Path {
        if fillet == 0 {
            return RoundedRectangle(cornerRadius: radius, style: .continuous).path(in: rect)
        }
        let f = fillet, w = rect.width, h = rect.height
        let r = min(radius, (w - 2 * f) / 2, h / 2)
        var p = Path()
        p.move(to: CGPoint(x: 0, y: 0))
        p.addLine(to: CGPoint(x: w, y: 0))
        p.addQuadCurve(to: CGPoint(x: w - f, y: f), control: CGPoint(x: w - f, y: 0))
        p.addLine(to: CGPoint(x: w - f, y: h - r))
        p.addQuadCurve(to: CGPoint(x: w - f - r, y: h), control: CGPoint(x: w - f, y: h))
        p.addLine(to: CGPoint(x: f + r, y: h))
        p.addQuadCurve(to: CGPoint(x: f, y: h - r), control: CGPoint(x: f, y: h))
        p.addLine(to: CGPoint(x: f, y: f))
        p.addQuadCurve(to: CGPoint(x: 0, y: 0), control: CGPoint(x: f, y: 0))
        p.closeSubpath()
        return p.offsetBy(dx: rect.minX, dy: rect.minY)
    }
}


struct IslandView: View {
    @ObservedObject var bridge: BridgeController
    @ObservedObject private var mood = ClustyMood.shared
    @ObservedObject var state: IslandState
    @ObservedObject var focus: FocusWatcher
    @State private var pulsing = false

    private var m: IslandMetrics { state.metrics }
    private var size: CGSize { state.expanded ? m.expanded : m.collapsed }
    private var radius: CGFloat {
        if m.notch != nil { return state.expanded ? 26 : 10 }
        return state.expanded ? 26 : 17
    }
    private var spring: Animation { .spring(response: 0.36, dampingFraction: 0.84) }

    var body: some View {
        VStack(spacing: 0) {
            island
            Spacer(minLength: 0)
        }
        .padding(.top, m.topPad)
        .frame(width: IslandMetrics.windowSize.width, height: IslandMetrics.windowSize.height, alignment: .top)
        .onChange(of: bridge.pulse) { _, _ in pulse() }
        // An invisible copy of the open content, laid out at its final width, gives the height the shape needs.
        .background(alignment: .top) {
            IslandPanelContent(bridge: bridge, state: state, focus: focus, measuring: true)
                .frame(width: IslandMetrics.expandedWidth)
                .fixedSize(horizontal: false, vertical: true)
                .hidden()
                .allowsHitTesting(false)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { h in
                    let h = ceil(h)
                    if abs(state.metrics.panelHeight - h) >= 0.5 { state.metrics.panelHeight = h }
                }
        }
    }

    private var shape: IslandShape { IslandShape(fillet: m.sideFillet, radius: radius) }

    private var island: some View {
        VStack(spacing: 0) {
            topRow
            if state.expanded {
                IslandPanelContent(bridge: bridge, state: state, focus: focus)
                    .frame(width: IslandMetrics.expandedWidth, height: min(m.panelHeight, m.maxPanelHeight), alignment: .top)
                    .clipped()
                    .transition(.opacity.combined(with: .offset(y: -6)))
            }
        }
        .frame(width: size.width, height: size.height, alignment: .top)
        .padding(.horizontal, m.sideFillet)
        .background(shape.fill(Color.black))
        .overlay {
            // A faint rim of light along the lower edge of the open island.
            shape.stroke(LinearGradient(colors: [.clear, .white.opacity(state.expanded ? 0.09 : 0)],
                                        startPoint: .top, endPoint: .bottom), lineWidth: 1)
                .allowsHitTesting(false)
        }
        .clipShape(shape)
        .shadow(color: .black.opacity(state.expanded ? 0.4 : 0), radius: 16, y: 10)
        .shadow(color: pulseColor.opacity(pulsing ? 0.9 : 0), radius: pulsing ? 9 : 0)
        .scaleEffect(x: pulsing ? 1.05 : 1, y: pulsing ? 1.12 : 1, anchor: .top)
        .animation(spring, value: state.expanded)
        .animation(spring, value: m)
        .environment(\.colorScheme, .dark)
    }

    /// Notch mode: tiny cloud, the notch itself, status dot. Pill mode: tiny cloud, name, status dot.
    /// The open island shows the big cloud instead, so the top row fades out.
    private var topRow: some View {
        Group {
            if let notch = m.notch {
                HStack(spacing: 0) {
                    tinyCloud.frame(maxWidth: .infinity)
                    Color.clear.frame(width: notch.width)
                    rightEar.frame(maxWidth: .infinity)
                }
            } else {
                HStack(spacing: 7) {
                    tinyCloud
                    Text("Clusty")
                        .font(.system(size: 13, weight: .bold, design: .rounded))
                        .foregroundStyle(.white)
                        .fixedSize()
                    Spacer(minLength: 0)
                    rightEar
                }
                .padding(.leading, 9)
                .padding(.trailing, 14)
            }
        }
        .opacity(state.expanded ? 0 : 1)
        .frame(height: state.expanded ? m.expandedTopRow : m.topRowHeight)
        .contentShape(Rectangle())
        .onTapGesture { IslandController.shared.toggle() }
    }

    private var tinyCloud: some View {
        CloudFace(mood: mood.base, size: m.notch == nil ? 30 : 34, zoom: 1.45)
    }

    /// The status dot. Switching tabs never flashes anything here: the account shows only in the open island.
    private var rightEar: some View {
        StatusDot(indicator: bridge.indicator)
    }

    private var pulseColor: Color {
        switch bridge.pulseKind {
        case .connected: return Palette.blue
        case .disconnected: return .gray
        case .crashed: return Palette.alert
        }
    }

    private func pulse() {
        withAnimation(.spring(response: 0.16, dampingFraction: 0.7)) { pulsing = true }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.22) {
            withAnimation(.spring(response: 0.45, dampingFraction: 0.6)) { pulsing = false }
        }
    }
}

/// A small coloured capsule with the account label.
struct AccountTag: View {
    let account: AccountInfo
    var maxWidth: CGFloat = 120

    static func color(_ a: AccountInfo) -> Color { Color(hue: a.hue, saturation: 0.62, brightness: 0.92) }

    var body: some View {
        Text(account.label)
            .font(.system(size: 10, weight: .bold, design: .rounded))
            .foregroundStyle(.black)
            .lineLimit(1)
            .truncationMode(.tail)
            .padding(.horizontal, 6)
            .frame(height: 16)
            .background(Capsule().fill(Self.color(account)))
            .frame(maxWidth: maxWidth)
            .fixedSize(horizontal: false, vertical: true)
    }
}

/// What the island shows when it is open: the mood cloud with one line of status and one button,
/// the Claude account with its usage, and the rest behind "Details".
struct IslandPanelContent: View {
    @ObservedObject var bridge: BridgeController
    @ObservedObject private var mood = ClustyMood.shared
    @ObservedObject var state: IslandState
    @ObservedObject var focus: FocusWatcher
    /// The hidden copy that only measures the height: no animation timers.
    var measuring = false
    @State private var copied = false

    static let inset: CGFloat = 18
    /// Content width inside the open island.
    static let width = IslandMetrics.expandedWidth - 2 * inset

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            if let a = focus.account { account(a) }
            HStack(spacing: 0) {
                detailsToggle
                Spacer(minLength: 8)
                RoamSwitch(roamer: RoamerController.shared)
            }
            if state.detailsOpen {
                details.transition(.opacity.combined(with: .offset(y: -4)))
            }
        }
        .frame(width: Self.width, alignment: .topLeading)
        .padding(.horizontal, Self.inset)
        .padding(.top, 14)
        .padding(.bottom, 16)
    }

    // MARK: header

    private var header: some View {
        HStack(spacing: 14) {
            CloudFace(mood: mood.base, size: 64, zoom: 1.3, floating: !measuring)
                .background {
                    Circle()
                        .fill(mood.base.glow.opacity(0.32))
                        .frame(width: 70, height: 70)
                        .blur(radius: 18)
                        .animation(.easeInOut(duration: 0.5), value: mood.base)
                }
            VStack(alignment: .leading, spacing: 3) {
                Text(bridge.moodTitle)
                    .font(.system(size: 18, weight: .bold, design: .rounded))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                Text(bridge.moodSubtitle)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(subtitleColor)
                    .lineLimit(2)
                    .truncationMode(.tail)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            primaryButton
        }
    }

    private var subtitleColor: Color {
        switch bridge.phase {
        case .failed: return Color(red: 1, green: 0.62, blue: 0.62)
        case .listening where bridge.clients > 0: return Palette.lightBlue
        default: return Palette.muted
        }
    }

    /// Start while nothing runs, Stop while this app's bridge runs. A bridge from a terminal cannot be stopped here.
    @ViewBuilder private var primaryButton: some View {
        switch bridge.phase {
        case .stopped, .failed:
            IslandButton(title: "Start", style: .primary) { bridge.start() }.disabled(!bridge.canStart)
        case .starting:
            IslandButton(title: "Stop") { bridge.stop() }.disabled(!bridge.ownsProcess)
        case .stopping, .external:
            IslandButton(title: "Stop") {}.disabled(true)
        case .restarting:
            IslandButton(title: "Stop") { bridge.stop() }
        case .listening:
            IslandButton(title: "Stop") { bridge.stop() }.disabled(!bridge.ownsProcess)
        }
    }

    // MARK: account

    private func account(_ a: AccountInfo) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 7) {
                Circle().fill(AccountTag.color(a)).frame(width: 7, height: 7)
                Text(([a.label, a.plan].compactMap { $0 }).joined(separator: " · "))
                    .font(.system(size: 12.5, weight: .semibold, design: .rounded))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .truncationMode(.tail)
                Spacer(minLength: 0)
                Text("Claude")
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(Palette.muted.opacity(0.8))
            }
            if let u = focus.usage {
                UsageMeter(label: "5h", window: u.fiveHour, showReset: true)
                UsageMeter(label: "7d", window: u.sevenDay)
            } else {
                Text("No usage numbers yet for this account")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(Palette.muted.opacity(0.75))
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(card)
    }

    private var card: some View {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
            .fill(LinearGradient(colors: [Color.white.opacity(0.075), Color.white.opacity(0.035)],
                                 startPoint: .top, endPoint: .bottom))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.hairline))
    }

    // MARK: details

    private var detailsToggle: some View {
        Button {
            withAnimation(.spring(response: 0.34, dampingFraction: 0.86)) { state.detailsOpen.toggle() }
        } label: {
            HStack(spacing: 4) {
                Text("Details")
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .bold))
                    .rotationEffect(.degrees(state.detailsOpen ? 90 : 0))
            }
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Palette.muted)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(state.detailsOpen ? "Hide details" : "Show details")
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 5) {
                fact("URL") {
                    Text(bridge.url ?? "-")
                        .font(.system(size: 11, design: .monospaced))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }
                fact("Port") { Text(verbatim: String(bridge.port)).monospacedDigit() }
                fact("Uptime") {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text(bridge.startedAt.map { uptime(since: $0, now: ctx.date) } ?? "-").monospacedDigit()
                    }
                }
            }
            HStack(spacing: 8) {
                IslandButton(title: "Restart", small: true) { bridge.restart() }.disabled(!bridge.ownsProcess)
                IslandButton(title: "Open window", small: true) { IslandController.shared.openWindow() }
                IslandButton(title: copied ? "Copied" : "Copy log", small: true) {
                    bridge.copyLog()
                    copied = true
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { copied = false }
                }
                Spacer(minLength: 0)
            }
            VStack(alignment: .leading, spacing: 2) {
                ForEach(bridge.recentLines) { line in
                    Text(line.text)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(lineColor(line))
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if bridge.recentLines.isEmpty {
                    Text("No output yet").font(.system(size: 10, design: .monospaced)).foregroundStyle(.gray)
                }
            }
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .padding(9)
            .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Palette.card)
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.hairline)))
        }
    }

    private func fact<V: View>(_ title: String, @ViewBuilder _ value: () -> V) -> some View {
        HStack(spacing: 10) {
            Text(title)
                .foregroundStyle(Palette.muted)
                .frame(width: 48, alignment: .leading)
            value().foregroundStyle(.white)
            Spacer(minLength: 0)
        }
        .font(.system(size: 11.5, weight: .semibold))
    }

    private func lineColor(_ line: LogEntry) -> Color {
        switch line.level {
        case .warn: return Palette.amber
        case .error: return Color(red: 1, green: 0.42, blue: 0.42)
        default: return line.fromApp ? Color(white: 0.6) : Color(white: 0.88)
        }
    }

    private func uptime(since start: Date, now: Date) -> String {
        let s = max(0, Int(now.timeIntervalSince(start)))
        let h = s / 3600, m = (s % 3600) / 60, sec = s % 60
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, sec) : String(format: "%d:%02d", m, sec)
    }
}

struct IslandButton: View {
    enum Style { case primary, secondary }
    let title: String
    var style: Style = .secondary
    var small = false
    let action: () -> Void
    @Environment(\.isEnabled) private var isEnabled
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: small ? 12 : 13, weight: .bold, design: .rounded))
                .foregroundStyle(style == .primary ? Color.black : Color.white)
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, small ? 12 : 16)
                .frame(minWidth: small ? 0 : 68)
                .frame(height: small ? 28 : 34)
                .background(background)
                .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .opacity(isEnabled ? 1 : 0.4)
        .onHover { hover = $0 }
    }

    private var background: some View {
        let shape = RoundedRectangle(cornerRadius: small ? 9 : 11, style: .continuous)
        return Group {
            if style == .primary {
                shape.fill(LinearGradient(colors: [Color(red: 0.42, green: 0.82, blue: 0.27), Palette.green],
                                          startPoint: .top, endPoint: .bottom))
                    .brightness(hover && isEnabled ? -0.04 : 0)
            } else {
                shape.fill(hover && isEnabled ? Color(red: 0x26 / 255, green: 0x32 / 255, blue: 0x3A / 255) : Palette.button)
                    .overlay(shape.strokeBorder(Palette.hairline))
            }
        }
    }
}

/// Scales a button down a little while pressed.
struct PressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.96 : 1)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}
