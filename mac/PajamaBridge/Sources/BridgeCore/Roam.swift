import CoreGraphics
import Foundation

// The pure parts of roaming Clusty: the walk along the screen edges, how fast, the small bob and tilt,
// and the spring that settles him after a throw.
// Rects are AppKit screen coordinates (y up), origins are the bottom left corner of Clusty's panel.

public enum RoamMath {
    /// Moves `origin` so a box of `size` lies fully inside `rect`. A box wider or taller than `rect` sticks to its min edge.
    public static func clamp(_ origin: CGPoint, size: CGSize, in rect: CGRect) -> CGPoint {
        let maxX = max(rect.minX, rect.maxX - size.width)
        let maxY = max(rect.minY, rect.maxY - size.height)
        return CGPoint(x: min(max(origin.x, rect.minX), maxX), y: min(max(origin.y, rect.minY), maxY))
    }

    /// A random origin on a random screen where the whole box fits. Screens are picked by area, so a big
    /// display gets more visits than a small one. Tries for a spot at least `minHop` away from `current`,
    /// then takes the last try. Nil when there is no screen.
    public static func waypoint<R: RandomNumberGenerator>(screens: [CGRect], size: CGSize, from current: CGPoint,
                                                         minHop: CGFloat = 160, using rng: inout R) -> CGPoint? {
        let usable = screens.filter { $0.width > 0 && $0.height > 0 }
        guard !usable.isEmpty else { return nil }
        let areas = usable.map { Double($0.width * $0.height) }
        let total = areas.reduce(0, +)
        var pick = CGPoint.zero
        for _ in 0..<8 {
            var roll = Double.random(in: 0..<total, using: &rng)
            var screen = usable[usable.count - 1]
            for (i, a) in areas.enumerated() {
                if roll < a { screen = usable[i]; break }
                roll -= a
            }
            let spanX = max(0, screen.width - size.width)
            let spanY = max(0, screen.height - size.height)
            pick = CGPoint(x: screen.minX + CGFloat.random(in: 0...spanX, using: &rng),
                           y: screen.minY + CGFloat.random(in: 0...spanY, using: &rng))
            if hypot(pick.x - current.x, pick.y - current.y) >= minHop { break }
        }
        return pick
    }

    /// Smooth start and stop (cubic). 0 and 1 map to themselves, speed is zero at both ends.
    public static func easeInOut(_ t: Double) -> Double {
        let t = min(max(t, 0), 1)
        return t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2
    }

    /// Seconds for a flight of `distance` at `speed` points per second, kept between `min` and `max`.
    public static func duration(distance: CGFloat, speed: CGFloat, min lo: Double, max hi: Double) -> Double {
        guard speed > 0 else { return hi }
        return Swift.min(Swift.max(Double(distance / speed), lo), hi)
    }

    /// The up and down float during a flight. It fades in after take off and out before landing,
    /// so Clusty never jumps when it stops.
    public static func bob(time: Double, progress: Double, amplitude: CGFloat = 5, period: Double = 2.4) -> CGFloat {
        let envelope = sin(Double.pi * min(max(progress, 0), 1))
        return amplitude * CGFloat(sin(time * 2 * .pi / period) * envelope)
    }

    /// Lean into the direction of travel, in degrees (positive leans right).
    public static func tilt(velocityX: CGFloat, perPoint: CGFloat = 1.0 / 25, limit: CGFloat = 7) -> CGFloat {
        min(max(velocityX * perPoint, -limit), limit)
    }

    /// Just left of `target` with the tops lined up, inside `screen`.
    public static func beside(_ target: CGRect, size: CGSize, gap: CGFloat = 4, in screen: CGRect) -> CGPoint {
        clamp(CGPoint(x: target.minX - gap - size.width, y: target.maxY - size.height), size: size, in: screen)
    }

    /// Where Clusty rests without roaming: right of the island at the top centre of the main screen.
    /// `frame` is the full screen, `visible` its visibleFrame (below the menu bar).
    public static func park(frame: CGRect, visible: CGRect, size: CGSize, islandHalfWidth: CGFloat = 240) -> CGPoint {
        clamp(CGPoint(x: frame.midX + islandHalfWidth, y: visible.maxY - size.height - 8), size: size, in: visible)
    }

    // MARK: along the edges

    /// The rectangle Clusty's origin follows along the edges of `screen`: every origin on its outline keeps the box
    /// `inset` inside the nearest screen edge. On a screen too small for that the inset shrinks, and the track
    /// can collapse to a line or a point.
    public static func edgeTrack(screen: CGRect, size: CGSize, inset: CGFloat) -> CGRect {
        let ix = min(inset, max(0, (screen.width - size.width) / 2))
        let iy = min(inset, max(0, (screen.height - size.height) / 2))
        return CGRect(x: screen.minX + ix, y: screen.minY + iy,
                      width: max(0, screen.width - 2 * ix - size.width), height: max(0, screen.height - 2 * iy - size.height))
    }

    /// Once around the track.
    public static func perimeterLength(_ track: CGRect) -> CGFloat {
        2 * (track.width + track.height)
    }

    /// The point `s` points along the outline, counter clockwise from the bottom left corner
    /// (bottom edge, right edge, top edge, left edge). Any `s` wraps around.
    public static func perimeterPoint(_ track: CGRect, at s: CGFloat) -> CGPoint {
        let w = track.width, h = track.height, total = perimeterLength(track)
        guard total > 0 else { return track.origin }
        var d = s.truncatingRemainder(dividingBy: total)
        if d < 0 { d += total }
        if d <= w { return CGPoint(x: track.minX + d, y: track.minY) }
        d -= w
        if d <= h { return CGPoint(x: track.maxX, y: track.minY + d) }
        d -= h
        if d <= w { return CGPoint(x: track.maxX - d, y: track.maxY) }
        d -= w
        return CGPoint(x: track.minX, y: track.maxY - d)
    }

    /// Where on the outline the point nearest to `p` lies, as a distance for `perimeterPoint`.
    public static func perimeterPosition(_ track: CGRect, of p: CGPoint) -> CGFloat {
        let w = track.width, h = track.height
        let c = CGPoint(x: min(max(p.x, track.minX), track.maxX), y: min(max(p.y, track.minY), track.maxY))
        let bottom = c.y - track.minY, right = track.maxX - c.x, top = track.maxY - c.y, left = c.x - track.minX
        let nearest = min(bottom, right, top, left)
        if nearest == bottom { return c.x - track.minX }
        if nearest == right { return w + (c.y - track.minY) }
        if nearest == top { return w + h + (track.maxX - c.x) }
        return 2 * w + h + (track.maxY - c.y)
    }

    /// The way from `s` for `distance` points along the outline (negative goes clockwise), with every corner
    /// passed on the way. Starts at `s` and ends at `s + distance`. At most one lap.
    public static func perimeterPath(_ track: CGRect, from s: CGFloat, distance: CGFloat) -> [CGPoint] {
        let total = perimeterLength(track)
        guard total > 0 else { return [track.origin] }
        let d = min(max(distance, -total), total)
        let end = s + d
        let w = track.width, h = track.height
        let base = (s / total).rounded(.down) * total
        var corners: [CGFloat] = []
        for lap in -1...2 {
            for c in [0, w, w + h, 2 * w + h] {
                let at = base + CGFloat(lap) * total + c
                if d > 0 ? (at > s && at < end) : (at < s && at > end) { corners.append(at) }
            }
        }
        corners.sort(by: d > 0 ? (<) : (>))
        return dedupe([perimeterPoint(track, at: s)] + corners.map { perimeterPoint(track, at: $0) } + [perimeterPoint(track, at: end)])
    }

    /// The next walk on `screen`: from `current` onto the edge track `inset` inside, then `distance` points
    /// along it, around corners and never through the middle. The first point is `current`.
    public static func edgeWalk(screen: CGRect, size: CGSize, from current: CGPoint, inset: CGFloat,
                                distance: CGFloat) -> [CGPoint] {
        let track = edgeTrack(screen: screen, size: size, inset: inset)
        let start = perimeterPosition(track, of: current)
        // Less than a full lap, so he never ends where he started.
        let total = perimeterLength(track)
        let d = min(max(distance, -0.9 * total), 0.9 * total)
        return dedupe([current] + perimeterPath(track, from: start, distance: d))
    }

    /// A random spot on the edge track of `screen`, for arriving on another screen.
    public static func edgeSpot<R: RandomNumberGenerator>(screen: CGRect, size: CGSize, inset: CGFloat,
                                                         using rng: inout R) -> CGPoint {
        let track = edgeTrack(screen: screen, size: size, inset: inset)
        let total = perimeterLength(track)
        return perimeterPoint(track, at: total > 0 ? CGFloat.random(in: 0..<total, using: &rng) : 0)
    }

    /// Drops points that repeat the one before them.
    public static func dedupe(_ points: [CGPoint], within tolerance: CGFloat = 0.5) -> [CGPoint] {
        var out: [CGPoint] = []
        for p in points {
            if let last = out.last, hypot(p.x - last.x, p.y - last.y) < tolerance { continue }
            out.append(p)
        }
        return out
    }

    public static func polylineLength(_ points: [CGPoint]) -> CGFloat {
        zip(points, points.dropFirst()).reduce(0) { $0 + hypot($1.1.x - $1.0.x, $1.1.y - $1.0.y) }
    }

    /// The point `distance` points along the polyline, held at both ends.
    public static func point(along points: [CGPoint], at distance: CGFloat) -> CGPoint {
        guard var last = points.first else { return .zero }
        var left = max(0, distance)
        for p in points.dropFirst() {
            let seg = hypot(p.x - last.x, p.y - last.y)
            if left <= seg, seg > 0 {
                let t = left / seg
                return CGPoint(x: last.x + (p.x - last.x) * t, y: last.y + (p.y - last.y) * t)
            }
            left -= seg
            last = p
        }
        return last
    }

    // MARK: screens

    /// The screen that holds the centre of the box at `origin`, else the nearest one. Nil without screens.
    public static func screenIndex(for origin: CGPoint, size: CGSize, screens: [CGRect]) -> Int? {
        let c = CGPoint(x: origin.x + size.width / 2, y: origin.y + size.height / 2)
        if let i = screens.firstIndex(where: { $0.contains(c) }) { return i }
        func gap(_ r: CGRect) -> CGFloat {
            hypot(max(r.minX - c.x, 0, c.x - r.maxX), max(r.minY - c.y, 0, c.y - r.maxY))
        }
        return screens.indices.min { gap(screens[$0]) < gap(screens[$1]) }
    }

    /// Keeps the box fully on the screen nearest to it.
    public static func clampToScreens(_ origin: CGPoint, size: CGSize, screens: [CGRect]) -> CGPoint {
        guard let i = screenIndex(for: origin, size: size, screens: screens) else { return origin }
        return clamp(origin, size: size, in: screens[i])
    }

    /// True when `point` is over the cloud's body: a circle `fraction` as wide as the smaller side of `box`.
    public static func inBody(_ point: CGPoint, box: CGRect, fraction: CGFloat = 0.7) -> Bool {
        let r = min(box.width, box.height) * fraction / 2
        return hypot(point.x - box.midX, point.y - box.midY) <= r
    }

    // MARK: throwing

    /// How far a flick at `velocity` (points per second) would coast before it stops, like a scroll view.
    public static func project(_ velocity: CGFloat, decelerationRate: CGFloat = 0.998) -> CGFloat {
        velocity / 1000 * decelerationRate / (1 - decelerationRate)
    }

    /// Velocity from the last pointer samples (time in seconds). Zero with fewer than two samples.
    public static func velocity(_ samples: [(point: CGPoint, time: Double)]) -> CGVector {
        guard let a = samples.first, let z = samples.last, samples.count >= 2 else { return .zero }
        let dt = max(0.001, z.time - a.time)
        return CGVector(dx: (z.point.x - a.point.x) / CGFloat(dt), dy: (z.point.y - a.point.y) / CGFloat(dt))
    }

    /// Where a throw comes to rest: the coast of the velocity, kept fully on a screen.
    public static func throwTarget(from origin: CGPoint, velocity: CGVector, size: CGSize, screens: [CGRect]) -> CGPoint {
        clampToScreens(CGPoint(x: origin.x + project(velocity.dx), y: origin.y + project(velocity.dy)),
                       size: size, screens: screens)
    }

    /// The spring after a throw: a gentle bounce only when it was fast, otherwise no overshoot.
    public static func throwSpring(speed: CGFloat, fast: CGFloat = 700) -> (damping: CGFloat, response: CGFloat) {
        speed > fast ? (0.72, 0.55) : (1, 0.45)
    }

    /// One step of a damped spring (damping ratio and response in seconds, like SwiftUI), x and y apart.
    /// Steps longer than 1/120 s are split so it stays stable.
    public static func springStep(position: CGPoint, velocity: CGVector, target: CGPoint, damping: CGFloat,
                                  response: CGFloat, dt: CGFloat) -> (position: CGPoint, velocity: CGVector) {
        let k = pow(2 * .pi / response, 2)
        let c = 4 * .pi * damping / response
        var p = position, v = velocity, left = max(0, dt)
        while left > 0 {
            let h = min(left, 1.0 / 120)
            v.dx += (-k * (p.x - target.x) - c * v.dx) * h
            v.dy += (-k * (p.y - target.y) - c * v.dy) * h
            p.x += v.dx * h
            p.y += v.dy * h
            left -= h
        }
        return (p, v)
    }

    /// The spring has come to rest on its target.
    public static func settled(position: CGPoint, velocity: CGVector, target: CGPoint) -> Bool {
        hypot(position.x - target.x, position.y - target.y) < 0.5 && hypot(velocity.dx, velocity.dy) < 8
    }
}
