import AppKit
import BridgeCore
import Combine
import SwiftUI

// Roaming Clusty, like the hackathon cloud. A small Clusty walks slowly along the edges of the screens (never through
// the middle), rests often, and every few minutes fades over to another screen. He reacts to the pointer: hovering
// stops him, a click makes him wink and hop, three quick clicks get love, a double click opens the island, a right
// click shows a small menu, and he can be picked up and thrown. His face is the bridge mood with short reactions on
// top (MoodReaction in BridgeCore). The base comes from real signals (ClustyMood, BaseMood in BridgeCore).
// After 90 s without pointer movement he dozes off until the pointer moves.
// The panel lets clicks through everywhere except over his body and never takes focus.
// He rushes to the attention bubble while one is up and becomes its mascot. With Reduce Motion he stays parked next
// to the island. UserDefaults `roam` (default on) turns him off, also with `-roam NO`.
// The motion timer runs only while he flies or settles after a throw. A 10 Hz pointer check runs while he is shown.

@MainActor
final class RoamerState: ObservableObject {
    /// The face: the base mood (ClustyMood), or a short reaction on top of it.
    @Published var mood: CloudMood = .calm
    /// Degrees, positive leans right.
    @Published var tilt: CGFloat = 0
    /// Bumped to make him hop.
    @Published var hop = 0
}

final class RoamerPanel: NSPanel {
    init(size: CGSize) {
        super.init(contentRect: NSRect(origin: .zero, size: size),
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
        isExcludedFromWindowsMenu = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        animationBehavior = .none
        setAccessibilityElement(false)
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

/// Takes the pointer only over Clusty's body (a circle), the corners of the panel stay click-through.
final class RoamerHitView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        let p = superview.map { convert(point, from: $0) } ?? point
        return RoamMath.inBody(p, box: bounds) ? self : nil
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    override func mouseDown(with event: NSEvent) {
        if event.modifierFlags.contains(.control) {
            RoamerController.shared.showMenu(event, in: self)
        } else {
            RoamerController.shared.pointerDown()
        }
    }

    override func mouseDragged(with event: NSEvent) { RoamerController.shared.pointerDragged() }
    override func mouseUp(with event: NSEvent) { RoamerController.shared.pointerUp(event) }
    override func rightMouseDown(with event: NSEvent) { RoamerController.shared.showMenu(event, in: self) }
}

/// Target for the right click menu.
@MainActor
final class RoamerMenuTarget: NSObject {
    @objc func toggleRoam() { RoamerController.shared.setEnabled(!RoamerController.shared.on) }
    @objc func toggleSleep() { RoamerController.shared.toggleSleep() }
    @objc func openClusty() { WindowOpener.show() }
}

@MainActor
final class RoamerController: ObservableObject {
    static let shared = RoamerController()

    /// Mirrors UserDefaults `roam`, for the toggles.
    @Published private(set) var on = RoamerController.stored

    let state = RoamerState()
    static let size = CGSize(width: 90, height: 90)
    /// The calm walk along the edges and the rush to the bubble, in points per second.
    private static let cruise: CGFloat = 24
    private static let rush: CGFloat = 600
    /// A throw faster than this (points per second) bounces a little and makes him excited.
    private static let fastThrow: CGFloat = 700

    private struct Flight {
        var path: [CGPoint]
        var length: CGFloat
        var start: Double
        var duration: Double
        var bobs: Bool
    }

    /// Settling on a spring after a throw.
    private struct Glide {
        var target: CGPoint
        var velocity: CGVector
        var damping: CGFloat
        var response: CGFloat
        var last: Double
    }

    /// The left button is down on him.
    private struct Press {
        var downAt: Double
        var downMouse: CGPoint
        var grab: CGVector
        var samples: [(point: CGPoint, time: Double)]
        /// Set once the pointer moved more than a few points: he is being carried.
        var carriedSince: Double?
    }

    private var panel: RoamerPanel?
    private var timer: Timer?
    private var pointerTimer: Timer?
    private var resume: DispatchWorkItem?
    private var flight: Flight?
    private var glide: Glide?
    /// Bottom left of the panel as drawn last.
    private var origin = CGPoint.zero
    private var lastTick: (time: Double, x: CGFloat)?
    private var attending = false
    private var attendKind: AttentionKind = .waiting
    /// Inside the bubble as its mascot, the flying one is hidden.
    private var handedOff = false
    private var started = false
    private var bag: Set<AnyCancellable> = []
    private var rng = SystemRandomNumberGenerator()

    // Walking.
    private var direction: CGFloat = 1
    private var nextScreenHop: Double = 0
    private var fading = false
    private var fadeToken = 0

    // The pointer.
    private var hovering = false
    private var press: Press?
    private var taps = TapCounter()
    private var pendingOpen: DispatchWorkItem?
    private var lastMouse = CGPoint(x: -1e9, y: -1e9)
    private var lastMove: Double = 0
    private var dozing = false
    /// Put down by the user: he stays there until then.
    private var pausedUntil: Double = 0
    /// Under Reduce Motion the spot where the user put him replaces the park spot.
    private var parkOverride: CGPoint?
    /// "Sleep for an hour" from the right click menu.
    private(set) var sleepingUntil: Date?

    // The face.
    private var reaction = MoodReaction<CloudMood>()
    private var nextFlavour: Double = 0
    private var lastClients = 0
    private let menuTarget = RoamerMenuTarget()

    /// Default on. `object == nil` keeps the default, `bool(forKey:)` also reads `-roam NO` from the launch arguments.
    static var stored: Bool {
        let d = UserDefaults.standard
        return d.object(forKey: "roam") == nil ? true : d.bool(forKey: "roam")
    }

    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    private var bubbleUp: Bool { BubbleController.shared.model.visible }
    private var now: Double { CACurrentMediaTime() }

    func start() {
        guard !started else { return }
        started = true
        BubbleController.shared.model.$visible
            .removeDuplicates()
            .sink { up in Task { @MainActor in RoamerController.shared.bubbleChanged(up) } }
            .store(in: &bag)
        lastClients = BridgeController.shared.clients
        BridgeController.shared.$clients
            .removeDuplicates()
            .sink { n in Task { @MainActor in RoamerController.shared.clientsChanged(n) } }
            .store(in: &bag)
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in RoamerController.shared.environmentChanged() }
        }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification,
                                               object: nil, queue: .main) { _ in
            Task { @MainActor in RoamerController.shared.environmentChanged() }
        }
        refresh()
    }

    func setEnabled(_ value: Bool) {
        UserDefaults.standard.set(value, forKey: "roam")
        refresh()
    }

    func refresh() {
        let want = Self.stored
        if on != want { on = want }
        if want { show() } else { hide() }
    }

    // MARK: showing and hiding

    private func show() {
        if panel == nil {
            let p = RoamerPanel(size: Self.size)
            let container = RoamerHitView(frame: NSRect(origin: .zero, size: Self.size))
            let host = NSHostingView(rootView: RoamerView(state: state))
            host.sizingOptions = []
            host.frame = container.bounds
            host.autoresizingMask = [.width, .height]
            container.addSubview(host)
            p.contentView = container
            panel = p
        }
        guard let panel, !panel.isVisible else { return }
        origin = parkPoint()
        draw(origin)
        panel.alphaValue = 1
        panel.ignoresMouseEvents = true
        panel.orderFrontRegardless()
        let t = now
        lastMove = t
        nextFlavour = t + Double.random(in: 60...120, using: &rng)
        nextScreenHop = t + Double.random(in: 120...240, using: &rng)
        startPointerTimer()
        updateMood()
        next()
    }

    /// Off: gone at once, no timers, nothing scheduled.
    private func hide() {
        stopTimer()
        stopPointerTimer()
        resume?.cancel()
        resume = nil
        pendingOpen?.cancel()
        pendingOpen = nil
        flight = nil
        glide = nil
        press = nil
        hovering = false
        dozing = false
        attending = false
        fading = false
        fadeToken += 1
        state.tilt = 0
        reaction.clear()
        takeBack()
        panel?.ignoresMouseEvents = true
        panel?.orderOut(nil)
    }

    private var active: Bool { on && panel?.isVisible == true }

    // MARK: what to do next

    /// Walk on, wait by the bubble, or stay put, from the current situation.
    private func next() {
        guard active else { return }
        resume?.cancel()
        resume = nil
        if bubbleUp {
            attend()
            return
        }
        attending = false
        // Held, hovered, settling, fading, dozing or asleep: whatever ends that starts him again.
        if press != nil || hovering || glide != nil || fading || dozing || sleepingUntil != nil { return }
        let t = now
        if t < pausedUntil {
            schedule(after: pausedUntil - t)
            return
        }
        if reduceMotion {
            land(at: parkOverride ?? parkPoint())
            return
        }
        let screens = NSScreen.screens.map(\.visibleFrame)
        guard let here = RoamMath.screenIndex(for: origin, size: Self.size, screens: screens) else { return }
        if screens.count > 1, t >= nextScreenHop {
            nextScreenHop = t + Double.random(in: 180...360, using: &rng)
            hopScreen(from: here, screens: screens)
            return
        }
        if Double.random(in: 0...1, using: &rng) < 0.2 { direction = -direction }
        let walk = RoamMath.edgeWalk(screen: screens[here], size: Self.size, from: origin,
                                     inset: CGFloat.random(in: 20...60, using: &rng),
                                     distance: CGFloat.random(in: 160...420, using: &rng) * direction)
        fly(along: walk, speed: Self.cruise, min: 3, max: 40, bobs: true)
    }

    /// Fades out, comes back at an edge of another screen.
    private func hopScreen(from here: Int, screens: [CGRect]) {
        guard let panel, let to = screens.indices.filter({ $0 != here }).randomElement(using: &rng) else { return }
        let spot = RoamMath.edgeSpot(screen: screens[to], size: Self.size,
                                     inset: CGFloat.random(in: 20...60, using: &rng), using: &rng)
        fadeToken += 1
        let token = fadeToken
        fading = true
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.6
            panel.animator().alphaValue = 0
        }, completionHandler: {
            Task { @MainActor in RoamerController.shared.hopLanded(token: token, at: spot) }
        })
    }

    private func hopLanded(token: Int, at spot: CGPoint) {
        guard token == fadeToken, active else { return }
        fading = false
        guard !attending else { return }
        origin = spot
        draw(spot)
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.6
            panel?.animator().alphaValue = 1
        }
        schedule(after: 0.6 + RoamTiming.rest(using: &rng))
    }

    private func attend() {
        attending = true
        attendKind = BubbleController.shared.model.item?.kind ?? .waiting
        fadeToken += 1
        fading = false
        glide = nil
        // A short beat first, then worried while a terminal waits, or glad when an agent is done.
        reaction.react(attendKind == .done ? .excited : .surprised, seconds: 0.7, now: now)
        updateMood()
        // Held by the user: he goes once he is let go.
        guard press == nil, let target = bubbleSpot() else { return }
        panel?.alphaValue = 1
        if reduceMotion {
            // No flight under Reduce Motion: Clusty stays by the island and only reacts.
            land(at: parkOverride ?? parkPoint())
        } else {
            // Clusty flies into the bubble and becomes its mascot, so there are never two of him.
            BubbleController.shared.model.mascotAway = true
            fly(along: [origin, target], speed: Self.rush, min: 0.8, max: 2, bobs: false)
            if flight == nil { handoff() }
        }
    }

    /// Landed on the bubble's mascot spot: the bubble shows its own Clusty, the flying one hides.
    private func handoff() {
        handedOff = true
        hovering = false
        BubbleController.shared.model.mascotAway = false
        panel?.alphaValue = 0
        panel?.ignoresMouseEvents = true
    }

    /// Back from the bubble (or switched off): visible again, the bubble keeps its own mascot.
    private func takeBack() {
        handedOff = false
        BubbleController.shared.model.mascotAway = false
        panel?.alphaValue = 1
    }

    private func bubbleChanged(_ up: Bool) {
        guard active else { return }
        if up {
            resume?.cancel()
            resume = nil
            attend()
        } else if attending {
            attending = false
            takeBack()
            updateMood()
            // Let the bubble fade first, then walk off again.
            schedule(after: 0.8)
        }
    }

    private func clientsChanged(_ n: Int) {
        defer { lastClients = n }
        guard active, n > lastClients else { return }
        reaction.react(.excited, seconds: 2.5, now: now)
        updateMood()
    }

    private func environmentChanged() {
        guard active else { return }
        // Screens moved or Reduce Motion flipped: start over from where Clusty is now.
        stopTimer()
        flight = nil
        glide = nil
        next()
    }

    /// On the bubble's mascot on the main screen (centres match), from the same frame math as BubbleController.place().
    private func bubbleSpot() -> CGPoint? {
        guard let screen = NSScreen.screens.first else { return nil }
        let vf = screen.visibleFrame
        let m = BubbleMetrics.margin, inset = BubbleMetrics.screenInset
        var size = BubbleController.shared.contentSize
        if size.width <= 0 {
            size = CGSize(width: BubbleMetrics.mascot + 2 + BubbleMetrics.cardWidth + 2 * m, height: 120 + 2 * m)
        }
        let panelFrame = CGRect(x: vf.maxX - inset + m - size.width, y: vf.maxY - inset + m - size.height,
                                width: size.width, height: size.height)
        // The mascot is the top left of the content, which sits `margin` inside the panel.
        let half = BubbleMetrics.mascot / 2
        let centre = CGPoint(x: panelFrame.minX + m + half, y: panelFrame.maxY - m - half)
        return RoamMath.clamp(CGPoint(x: centre.x - Self.size.width / 2, y: centre.y - Self.size.height / 2),
                              size: Self.size, in: vf)
    }

    private func parkPoint() -> CGPoint {
        guard let screen = NSScreen.screens.first else { return .zero }
        return RoamMath.park(frame: screen.frame, visible: screen.visibleFrame, size: Self.size)
    }

    // MARK: the pointer

    /// 10 times a second while he is shown: hover, dozing, the hour of sleep, idle faces and reactions running out.
    private func heartbeat() {
        guard active, let panel else { return }
        let t = now
        let mouse = NSEvent.mouseLocation
        if hypot(mouse.x - lastMouse.x, mouse.y - lastMouse.y) > 0.5 {
            lastMouse = mouse
            lastMove = t
            if dozing { wake() }
        }
        if press == nil {
            let touchable = !handedOff && !fading && panel.alphaValue > 0.5
            let over = touchable && RoamMath.inBody(mouse, box: panel.frame)
            if panel.ignoresMouseEvents == over { panel.ignoresMouseEvents = !over }
            if over != hovering { hoverChanged(over) }
            if !dozing, !attending, RoamTiming.dozes(lastMove: lastMove, now: t) { doze() }
        }
        if let until = sleepingUntil, Date() >= until {
            sleepingUntil = nil
            schedule(after: 1)
        }
        if t >= nextFlavour {
            // A little life while nothing happens: a short cool, thinking or wink face.
            nextFlavour = t + Double.random(in: 60...120, using: &rng)
            if press == nil, !hovering, mood(at: t) == .calm,
               let pick = [CloudMood.cool, .thinking, .wink].randomElement(using: &rng) {
                reaction.react(pick, seconds: Double.random(in: 1.5...2.5, using: &rng), now: t)
            }
        }
        updateMood()
    }

    private func hoverChanged(_ over: Bool) {
        hovering = over
        let t = now
        if over {
            let sleepy = dozing || state.mood == .calm || state.mood == .sleepy
            dozing = false
            guard !attending else { return }
            // He stops to look at the pointer.
            if flight != nil {
                stopTimer()
                flight = nil
                state.tilt = 0
            }
            resume?.cancel()
            resume = nil
            if sleepy { reaction.react(.happy, seconds: 1.5, now: t) }
        } else if !attending, glide == nil {
            schedule(after: max(1.5, pausedUntil - t))
        }
    }

    private func doze() {
        dozing = true
        if flight != nil {
            stopTimer()
            flight = nil
            state.tilt = 0
        }
        resume?.cancel()
        resume = nil
    }

    private func wake() {
        dozing = false
        reaction.react(.surprised, seconds: 0.9, now: now)
        schedule(after: 1.5)
    }

    func pointerDown() {
        guard active, !handedOff else { return }
        let mouse = NSEvent.mouseLocation
        resume?.cancel()
        resume = nil
        stopTimer()
        flight = nil
        glide = nil
        state.tilt = 0
        press = Press(downAt: now, downMouse: mouse, grab: CGVector(dx: mouse.x - origin.x, dy: mouse.y - origin.y),
                      samples: [(mouse, now)], carriedSince: nil)
        panel?.ignoresMouseEvents = false
    }

    func pointerDragged() {
        guard var p = press else { return }
        let t = now
        let mouse = NSEvent.mouseLocation
        if p.carriedSince == nil, hypot(mouse.x - p.downMouse.x, mouse.y - p.downMouse.y) > 6 {
            p.carriedSince = t
            dozing = false
        }
        if p.carriedSince != nil {
            // 1:1 with the pointer, holding him where he was grabbed.
            origin = CGPoint(x: mouse.x - p.grab.dx, y: mouse.y - p.grab.dy)
            draw(origin)
        }
        p.samples.append((mouse, t))
        while p.samples.count > 2, t - p.samples[0].time > 0.1 { p.samples.removeFirst() }
        press = p
        updateMood()
    }

    func pointerUp(_ event: NSEvent) {
        guard let p = press else { return }
        press = nil
        let t = now
        if p.carriedSince == nil {
            tapped(event, at: t)
            // Caught on his way to the bubble: he goes on.
            if attending { attend() }
        } else {
            pausedUntil = t + RoamTiming.placedPause
            // Held still before letting go means no throw.
            let fresh = (p.samples.last.map { t - $0.time } ?? 1) < 0.08
            let v = fresh ? RoamMath.velocity(p.samples) : .zero
            let speed = hypot(v.dx, v.dy)
            let screens = NSScreen.screens.map(\.visibleFrame)
            if attending {
                attend()
            } else {
                reaction.react(speed > Self.fastThrow ? .excited : .happy, seconds: 1.8, now: t)
                if reduceMotion {
                    let spot = RoamMath.clampToScreens(origin, size: Self.size, screens: screens)
                    parkOverride = spot
                    land(at: spot)
                    schedule(after: RoamTiming.placedPause)
                } else {
                    let s = RoamMath.throwSpring(speed: speed, fast: Self.fastThrow)
                    glide = Glide(target: RoamMath.throwTarget(from: origin, velocity: v, size: Self.size, screens: screens),
                                  velocity: v, damping: s.damping, response: s.response, last: t)
                    startTimer()
                }
            }
        }
        updateMood()
    }

    /// A click: wink (or laugh) and hop. Three within 1.2 s: love. A double click opens the island, a moment
    /// later, so a third click can still turn it into love.
    private func tapped(_ event: NSEvent, at t: Double) {
        let count = taps.tap(at: t)
        if count >= 3 {
            pendingOpen?.cancel()
            pendingOpen = nil
            reaction.react(.love, seconds: 3, now: t)
            hop()
        } else if event.clickCount == 2 {
            pendingOpen?.cancel()
            let work = DispatchWorkItem { Task { @MainActor in RoamerController.shared.openIsland() } }
            pendingOpen = work
            DispatchQueue.main.asyncAfter(deadline: .now() + NSEvent.doubleClickInterval, execute: work)
        } else {
            let laugh = Double.random(in: 0...1, using: &rng) < 0.25
            reaction.react(laugh ? .laughing : .wink, seconds: 2, now: t)
            hop()
        }
    }

    private func openIsland() {
        pendingOpen = nil
        IslandController.shared.openBriefly()
    }

    private func hop() {
        guard !reduceMotion else { return }
        state.hop += 1
    }

    func showMenu(_ event: NSEvent, in view: NSView) {
        guard active, !handedOff else { return }
        let menu = NSMenu()
        menu.autoenablesItems = false
        let roam = NSMenuItem(title: "Clusty flies around", action: #selector(RoamerMenuTarget.toggleRoam), keyEquivalent: "")
        roam.state = on ? .on : .off
        let sleep = NSMenuItem(title: sleepingUntil == nil ? "Sleep for an hour" : "Wake up",
                               action: #selector(RoamerMenuTarget.toggleSleep), keyEquivalent: "")
        let open = NSMenuItem(title: "Open Clusty", action: #selector(RoamerMenuTarget.openClusty), keyEquivalent: "")
        for item in [roam, sleep, open] { item.target = menuTarget }
        menu.items = [roam, sleep, .separator(), open]
        NSMenu.popUpContextMenu(menu, with: event, for: view)
    }

    /// "Sleep for an hour": he stays where he is, sleepy, for 60 minutes. Again to wake him.
    func toggleSleep() {
        if sleepingUntil != nil {
            sleepingUntil = nil
            reaction.react(.surprised, seconds: 0.9, now: now)
            schedule(after: 1.5)
        } else {
            sleepingUntil = Date().addingTimeInterval(3600)
            reaction.clear()
            if !attending, flight != nil {
                stopTimer()
                flight = nil
                state.tilt = 0
            }
            resume?.cancel()
            resume = nil
        }
        updateMood()
    }

    // MARK: the face

    private func mood(at t: Double) -> CloudMood {
        if let p = press, let since = p.carriedSince { return t - since < 1 ? .surprised : .excited }
        if let r = reaction.active(now: t) { return r }
        if dozing || sleepingUntil != nil { return .sleepy }
        let base = ClustyMood.shared.base
        if attending {
            // Glad for a finished agent. For a waiting one the base already says how worried to be.
            if attendKind == .done { return .happy }
            return [.surprised, .scared, .confused].contains(base) ? base : .surprised
        }
        return base
    }

    private func updateMood() {
        let m = mood(at: now)
        if state.mood != m { state.mood = m }
    }

    // MARK: motion

    private func fly(along points: [CGPoint], speed: CGFloat, min lo: Double, max hi: Double, bobs: Bool) {
        let path = RoamMath.dedupe(points)
        let length = RoamMath.polylineLength(path)
        guard length > 1 else {
            land(at: path.last ?? origin)
            return
        }
        let t = now
        flight = Flight(path: path, length: length, start: t,
                        duration: RoamMath.duration(distance: length, speed: speed, min: lo, max: hi), bobs: bobs)
        lastTick = (t, origin.x)
        startTimer()
    }

    private func land(at point: CGPoint) {
        stopTimer()
        flight = nil
        glide = nil
        origin = point
        state.tilt = 0
        draw(point)
    }

    private func tick() {
        guard active else {
            stopTimer()
            return
        }
        let t = now
        if var g = glide {
            let dt = CGFloat(min(0.05, max(0, t - g.last)))
            g.last = t
            let step = RoamMath.springStep(position: origin, velocity: g.velocity, target: g.target,
                                           damping: g.damping, response: g.response, dt: dt)
            origin = step.position
            g.velocity = step.velocity
            let tilt = RoamMath.tilt(velocityX: g.velocity.dx, perPoint: 1.0 / 120, limit: 8)
            if abs(tilt - state.tilt) > 0.15 { state.tilt = tilt }
            if RoamMath.settled(position: origin, velocity: g.velocity, target: g.target) {
                glide = nil
                origin = g.target
                draw(origin)
                stopTimer()
                state.tilt = 0
                // He stays where he was put for a while.
                schedule(after: max(0.5, pausedUntil - t))
            } else {
                glide = g
                draw(origin)
            }
            return
        }
        guard let f = flight else {
            stopTimer()
            return
        }
        let p = min(1, (t - f.start) / f.duration)
        var point = RoamMath.point(along: f.path, at: f.length * CGFloat(RoamMath.easeInOut(p)))
        if f.bobs { point.y += RoamMath.bob(time: t, progress: p) }
        origin = point
        draw(origin)

        if let last = lastTick, t > last.time {
            let tilt = RoamMath.tilt(velocityX: (point.x - last.x) / CGFloat(t - last.time))
            if abs(tilt - state.tilt) > 0.15 { state.tilt = tilt }
        }
        lastTick = (t, point.x)

        if p >= 1 { arrived() }
    }

    private func arrived() {
        stopTimer()
        flight = nil
        state.tilt = 0
        if attending { // waits inside the bubble until it goes away
            handoff()
            return
        }
        schedule(after: RoamTiming.rest(using: &rng))
    }

    private func schedule(after seconds: Double) {
        resume?.cancel()
        let work = DispatchWorkItem { Task { @MainActor in RoamerController.shared.resumeFired() } }
        resume = work
        DispatchQueue.main.asyncAfter(deadline: .now() + max(0, seconds), execute: work)
    }

    private func resumeFired() {
        resume = nil
        next()
    }

    /// Whole device pixels, so a slow walk moves in even half point steps on Retina.
    private func draw(_ point: CGPoint) {
        guard let panel else { return }
        let scale = max(1, panel.backingScaleFactor)
        panel.setFrameOrigin(NSPoint(x: (point.x * scale).rounded() / scale, y: (point.y * scale).rounded() / scale))
    }

    private func startTimer() {
        guard timer == nil else { return }
        let t = Timer(timeInterval: 1.0 / 30, repeats: true) { _ in
            Task { @MainActor in RoamerController.shared.tick() }
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
    }

    private func stopTimer() {
        timer?.invalidate()
        timer = nil
        lastTick = nil
    }

    private func startPointerTimer() {
        guard pointerTimer == nil else { return }
        let t = Timer(timeInterval: 0.1, repeats: true) { _ in
            Task { @MainActor in RoamerController.shared.heartbeat() }
        }
        RunLoop.main.add(t, forMode: .common)
        pointerTimer = t
    }

    private func stopPointerTimer() {
        pointerTimer?.invalidate()
        pointerTimer = nil
    }
}

private struct RoamHop {
    var y: CGFloat = 0
}

/// Clusty in his panel: the mood with reactions, leaning a little while he flies, hopping when clicked.
struct RoamerView: View {
    @ObservedObject var state: RoamerState

    var body: some View {
        CloudFace(mood: state.mood, size: 70, zoom: 1.15)
            .keyframeAnimator(initialValue: RoamHop(), trigger: state.hop) { view, hop in
                view.offset(y: hop.y)
            } keyframes: { _ in
                KeyframeTrack(\.y) {
                    CubicKeyframe(0, duration: 0.05)
                    SpringKeyframe(-7, duration: 0.16, spring: .snappy)
                    SpringKeyframe(0, duration: 0.4, spring: .bouncy(duration: 0.4, extraBounce: 0.2))
                }
            }
            .shadow(color: .black.opacity(0.22), radius: 5, y: 3)
            .rotationEffect(.degrees(state.tilt))
            .animation(.easeOut(duration: 0.15), value: state.tilt)
            .frame(width: RoamerController.size.width, height: RoamerController.size.height)
            .allowsHitTesting(false)
    }
}

/// The small "Clusty flies" switch in the open island.
struct RoamSwitch: View {
    @ObservedObject var roamer: RoamerController

    var body: some View {
        Button {
            roamer.setEnabled(!roamer.on)
        } label: {
            HStack(spacing: 6) {
                Text("Clusty flies")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(Palette.muted)
                ZStack(alignment: roamer.on ? .trailing : .leading) {
                    Capsule().fill(roamer.on ? Palette.green : Color.white.opacity(0.16))
                    Circle().fill(.white).padding(2)
                }
                .frame(width: 26, height: 15)
                .animation(.spring(response: 0.25, dampingFraction: 0.8), value: roamer.on)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clusty flies around")
        .accessibilityValue(roamer.on ? "On" : "Off")
        .accessibilityAddTraits(.isToggle)
    }
}
