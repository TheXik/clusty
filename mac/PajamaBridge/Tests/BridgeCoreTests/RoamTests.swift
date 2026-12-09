import CoreGraphics
import XCTest
@testable import BridgeCore

/// Deterministic generator so waypoint tests repeat exactly.
struct SplitMix64: RandomNumberGenerator {
    var state: UInt64
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

final class RoamTests: XCTestCase {
    let size = CGSize(width: 90, height: 90)
    let main = CGRect(x: 0, y: 0, width: 1512, height: 944)
    /// A second screen to the left, lower and smaller (negative x like a real arrangement).
    let side = CGRect(x: -1280, y: -200, width: 1280, height: 775)

    func testClampKeepsBoxInside() {
        let r = CGRect(x: 100, y: 50, width: 400, height: 300)
        XCTAssertEqual(RoamMath.clamp(CGPoint(x: 0, y: 0), size: size, in: r), CGPoint(x: 100, y: 50))
        XCTAssertEqual(RoamMath.clamp(CGPoint(x: 999, y: 999), size: size, in: r), CGPoint(x: 410, y: 260))
        XCTAssertEqual(RoamMath.clamp(CGPoint(x: 200, y: 100), size: size, in: r), CGPoint(x: 200, y: 100))
    }

    func testClampBoxBiggerThanRectSticksToMinEdge() {
        let r = CGRect(x: 10, y: 20, width: 50, height: 40)
        XCTAssertEqual(RoamMath.clamp(CGPoint(x: 300, y: -300), size: size, in: r), CGPoint(x: 10, y: 20))
    }

    func testWaypointsAlwaysFitOnSomeScreen() {
        var rng = SplitMix64(state: 42)
        var current = CGPoint(x: 700, y: 400)
        var visitedSide = false, visitedMain = false
        for _ in 0..<500 {
            guard let p = RoamMath.waypoint(screens: [main, side], size: size, from: current, using: &rng) else {
                return XCTFail("no waypoint")
            }
            let box = CGRect(origin: p, size: size)
            let onMain = main.contains(box), onSide = side.contains(box)
            XCTAssertTrue(onMain || onSide, "\(box) is not fully on a screen")
            visitedMain = visitedMain || onMain
            visitedSide = visitedSide || onSide
            current = p
        }
        XCTAssertTrue(visitedMain && visitedSide, "both screens get visits")
    }

    func testWaypointPrefersARealHop() {
        var rng = SplitMix64(state: 7)
        let current = CGPoint(x: 700, y: 400)
        for _ in 0..<200 {
            let p = RoamMath.waypoint(screens: [main], size: size, from: current, minHop: 160, using: &rng)!
            XCTAssertGreaterThanOrEqual(hypot(p.x - current.x, p.y - current.y), 160)
        }
    }

    func testWaypointNilWithoutScreens() {
        var rng = SplitMix64(state: 1)
        XCTAssertNil(RoamMath.waypoint(screens: [], size: size, from: .zero, using: &rng))
        XCTAssertNil(RoamMath.waypoint(screens: [.zero], size: size, from: .zero, using: &rng))
    }

    func testWaypointOnScreenSmallerThanClustyStaysAtOrigin() {
        var rng = SplitMix64(state: 3)
        let tiny = CGRect(x: 5, y: 6, width: 40, height: 40)
        XCTAssertEqual(RoamMath.waypoint(screens: [tiny], size: size, from: .zero, using: &rng), CGPoint(x: 5, y: 6))
    }

    func testEaseInOutEndsAndMiddle() {
        XCTAssertEqual(RoamMath.easeInOut(0), 0)
        XCTAssertEqual(RoamMath.easeInOut(1), 1)
        XCTAssertEqual(RoamMath.easeInOut(0.5), 0.5, accuracy: 1e-9)
        XCTAssertEqual(RoamMath.easeInOut(-1), 0)
        XCTAssertEqual(RoamMath.easeInOut(2), 1)
        // Slow at the ends, monotonic.
        XCTAssertLessThan(RoamMath.easeInOut(0.1), 0.1)
        XCTAssertGreaterThan(RoamMath.easeInOut(0.9), 0.9)
        var last = 0.0
        for i in 1...100 {
            let v = RoamMath.easeInOut(Double(i) / 100)
            XCTAssertGreaterThanOrEqual(v, last)
            last = v
        }
    }

    func testDurationClamped() {
        XCTAssertEqual(RoamMath.duration(distance: 700, speed: 70, min: 3, max: 16), 10)
        XCTAssertEqual(RoamMath.duration(distance: 20, speed: 70, min: 3, max: 16), 3)
        XCTAssertEqual(RoamMath.duration(distance: 5000, speed: 70, min: 3, max: 16), 16)
        XCTAssertEqual(RoamMath.duration(distance: 100, speed: 0, min: 3, max: 16), 16)
    }

    func testBobIsZeroAtTakeOffAndLanding() {
        XCTAssertEqual(RoamMath.bob(time: 0.6, progress: 0), 0, accuracy: 1e-9)
        XCTAssertEqual(RoamMath.bob(time: 0.6, progress: 1), 0, accuracy: 1e-9)
        XCTAssertLessThanOrEqual(abs(RoamMath.bob(time: 0.6, progress: 0.5)), 5)
        XCTAssertEqual(RoamMath.bob(time: 0.6, progress: 0.5), 5, accuracy: 1e-9) // peak of the sine at period/4
    }

    func testTiltFollowsDirectionAndIsLimited() {
        XCTAssertGreaterThan(RoamMath.tilt(velocityX: 50), 0)
        XCTAssertLessThan(RoamMath.tilt(velocityX: -50), 0)
        XCTAssertEqual(RoamMath.tilt(velocityX: 0), 0)
        XCTAssertEqual(RoamMath.tilt(velocityX: 10_000), 7)
        XCTAssertEqual(RoamMath.tilt(velocityX: -10_000), -7)
    }

    func testBesideIsLeftOfTargetWithTopsAligned() {
        let bubble = CGRect(x: 1100, y: 780, width: 380, height: 130)
        let p = RoamMath.beside(bubble, size: size, gap: 4, in: main)
        XCTAssertEqual(p, CGPoint(x: 1100 - 4 - 90, y: 910 - 90))
        XCTAssertLessThanOrEqual(p.x + size.width, bubble.minX)
    }

    func testBesideClampsWhenTargetHugsTheLeftEdge() {
        let bubble = CGRect(x: 20, y: 900, width: 300, height: 100)
        let p = RoamMath.beside(bubble, size: size, in: main)
        XCTAssertTrue(main.contains(CGRect(origin: p, size: size)))
    }

    func testParkSitsRightOfIslandUnderMenuBar() {
        let visible = CGRect(x: 0, y: 0, width: 1512, height: 912)
        let p = RoamMath.park(frame: main, visible: visible, size: size)
        XCTAssertEqual(p, CGPoint(x: 756 + 240, y: 912 - 90 - 8))
        XCTAssertTrue(visible.contains(CGRect(origin: p, size: size)))
    }

    // MARK: along the edges

    func testEdgeTrackKeepsTheInset() {
        let t = RoamMath.edgeTrack(screen: main, size: size, inset: 40)
        XCTAssertEqual(t, CGRect(x: 40, y: 40, width: 1512 - 80 - 90, height: 944 - 80 - 90))
    }

    func testEdgeTrackOnATinyScreenCollapses() {
        let tiny = CGRect(x: 10, y: 10, width: 100, height: 300)
        let t = RoamMath.edgeTrack(screen: tiny, size: size, inset: 40)
        XCTAssertEqual(t.width, 0)
        XCTAssertEqual(t.minX, 15) // centred: (100 - 90) / 2
        XCTAssertEqual(t.minY, 50)
        XCTAssertEqual(RoamMath.perimeterLength(t), 2 * t.height)
    }

    func testPerimeterPointGoesAroundCounterClockwise() {
        let t = CGRect(x: 0, y: 0, width: 100, height: 50)
        XCTAssertEqual(RoamMath.perimeterLength(t), 300)
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 0), CGPoint(x: 0, y: 0))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 60), CGPoint(x: 60, y: 0))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 120), CGPoint(x: 100, y: 20))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 170), CGPoint(x: 80, y: 50))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 270), CGPoint(x: 0, y: 30))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 300), CGPoint(x: 0, y: 0))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: -30), CGPoint(x: 0, y: 30))
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: 360), CGPoint(x: 60, y: 0))
    }

    func testPerimeterPositionRoundTrips() {
        let t = RoamMath.edgeTrack(screen: main, size: size, inset: 30)
        let total = RoamMath.perimeterLength(t)
        for i in 0..<50 {
            let s = total * CGFloat(i) / 50 + 3
            let p = RoamMath.perimeterPoint(t, at: s)
            let back = RoamMath.perimeterPoint(t, at: RoamMath.perimeterPosition(t, of: p))
            XCTAssertEqual(back.x, p.x, accuracy: 1e-6)
            XCTAssertEqual(back.y, p.y, accuracy: 1e-6)
        }
    }

    func testPerimeterPositionSnapsToTheNearestEdge() {
        let t = CGRect(x: 0, y: 0, width: 100, height: 50)
        // Near the top edge, inside: straight up.
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: RoamMath.perimeterPosition(t, of: CGPoint(x: 30, y: 45))),
                       CGPoint(x: 30, y: 50))
        // Outside to the right: clamped onto the right edge.
        XCTAssertEqual(RoamMath.perimeterPoint(t, at: RoamMath.perimeterPosition(t, of: CGPoint(x: 400, y: 20))),
                       CGPoint(x: 100, y: 20))
    }

    func testPerimeterPathTurnsCorners() {
        let t = CGRect(x: 0, y: 0, width: 100, height: 50)
        XCTAssertEqual(RoamMath.perimeterPath(t, from: 80, distance: 60),
                       [CGPoint(x: 80, y: 0), CGPoint(x: 100, y: 0), CGPoint(x: 100, y: 40)])
        // Backwards (clockwise) across the start corner.
        XCTAssertEqual(RoamMath.perimeterPath(t, from: 10, distance: -30),
                       [CGPoint(x: 10, y: 0), CGPoint(x: 0, y: 0), CGPoint(x: 0, y: 20)])
        // Past two corners, its length is the distance.
        let long = RoamMath.perimeterPath(t, from: 90, distance: 120)
        XCTAssertEqual(long, [CGPoint(x: 90, y: 0), CGPoint(x: 100, y: 0), CGPoint(x: 100, y: 50), CGPoint(x: 40, y: 50)])
        XCTAssertEqual(RoamMath.polylineLength(long), 120, accuracy: 1e-9)
    }

    func testEdgeWalkStaysInTheBandAndNeverCrossesTheMiddle() {
        var rng = SplitMix64(state: 11)
        var at = CGPoint(x: 700, y: 400) // dropped in the middle
        var direction: CGFloat = 1
        for step in 0..<300 {
            let inset = CGFloat.random(in: 20...60, using: &rng)
            let distance = CGFloat.random(in: 160...420, using: &rng) * direction
            if Double.random(in: 0...1, using: &rng) < 0.2 { direction = -direction }
            let walk = RoamMath.edgeWalk(screen: main, size: size, from: at, inset: inset, distance: distance)
            XCTAssertEqual(walk.first, at)
            let track = RoamMath.edgeTrack(screen: main, size: size, inset: inset)
            // Every point after the first is on the track's outline, so the box is 20 to 60 pt from an edge.
            for p in walk.dropFirst() {
                XCTAssertTrue(main.contains(CGRect(origin: p, size: size)))
                let onOutline = abs(p.x - track.minX) < 1e-6 || abs(p.x - track.maxX) < 1e-6
                    || abs(p.y - track.minY) < 1e-6 || abs(p.y - track.maxY) < 1e-6
                XCTAssertTrue(onOutline, "\(p) is off the edge track")
            }
            // Onto the track first, then along the outline for the asked distance.
            let entry = RoamMath.perimeterPoint(track, at: RoamMath.perimeterPosition(track, of: at))
            let along = RoamMath.polylineLength(walk) - hypot(entry.x - at.x, entry.y - at.y)
            XCTAssertEqual(along, abs(distance), accuracy: 1, "step \(step)") // dedupe drops sub-half-point legs
            // Each leg after the first runs along one edge (horizontal or vertical), never diagonally.
            for (a, b) in zip(walk.dropFirst(), walk.dropFirst(2)) {
                XCTAssertTrue(abs(a.x - b.x) < 1e-6 || abs(a.y - b.y) < 1e-6, "\(a) to \(b) cuts across")
            }
            at = walk.last!
        }
    }

    func testEdgeSpotIsOnTheOtherScreensTrack() {
        var rng = SplitMix64(state: 5)
        for _ in 0..<100 {
            let p = RoamMath.edgeSpot(screen: side, size: size, inset: 40, using: &rng)
            XCTAssertTrue(side.contains(CGRect(origin: p, size: size)))
            let t = RoamMath.edgeTrack(screen: side, size: size, inset: 40)
            XCTAssertTrue(abs(p.x - t.minX) < 1e-6 || abs(p.x - t.maxX) < 1e-6
                          || abs(p.y - t.minY) < 1e-6 || abs(p.y - t.maxY) < 1e-6)
        }
    }

    func testPointAlongPolyline() {
        let line = [CGPoint(x: 0, y: 0), CGPoint(x: 100, y: 0), CGPoint(x: 100, y: 50)]
        XCTAssertEqual(RoamMath.polylineLength(line), 150)
        XCTAssertEqual(RoamMath.point(along: line, at: 0), CGPoint(x: 0, y: 0))
        XCTAssertEqual(RoamMath.point(along: line, at: 40), CGPoint(x: 40, y: 0))
        XCTAssertEqual(RoamMath.point(along: line, at: 125), CGPoint(x: 100, y: 25))
        XCTAssertEqual(RoamMath.point(along: line, at: 999), CGPoint(x: 100, y: 50))
        XCTAssertEqual(RoamMath.point(along: line, at: -5), CGPoint(x: 0, y: 0))
        XCTAssertEqual(RoamMath.point(along: [], at: 5), .zero)
    }

    // MARK: screens and the body

    func testScreenIndexPicksTheScreenOrTheNearest() {
        XCTAssertEqual(RoamMath.screenIndex(for: CGPoint(x: 100, y: 100), size: size, screens: [main, side]), 0)
        XCTAssertEqual(RoamMath.screenIndex(for: CGPoint(x: -600, y: 0), size: size, screens: [main, side]), 1)
        // Off every screen, far to the right: the main screen is nearest.
        XCTAssertEqual(RoamMath.screenIndex(for: CGPoint(x: 3000, y: 300), size: size, screens: [main, side]), 0)
        XCTAssertNil(RoamMath.screenIndex(for: .zero, size: size, screens: []))
    }

    func testClampToScreensKeepsTheBoxOnTheNearestScreen() {
        let p = RoamMath.clampToScreens(CGPoint(x: 1600, y: 1200), size: size, screens: [main, side])
        XCTAssertEqual(p, CGPoint(x: 1512 - 90, y: 944 - 90))
        let q = RoamMath.clampToScreens(CGPoint(x: -1400, y: -400), size: size, screens: [main, side])
        XCTAssertEqual(q, CGPoint(x: -1280, y: -200))
    }

    func testInBodyIsACircleAroundTheCentre() {
        let box = CGRect(x: 100, y: 100, width: 90, height: 90)
        XCTAssertTrue(RoamMath.inBody(CGPoint(x: 145, y: 145), box: box))
        XCTAssertTrue(RoamMath.inBody(CGPoint(x: 145 + 31, y: 145), box: box))
        XCTAssertFalse(RoamMath.inBody(CGPoint(x: 145 + 32, y: 145), box: box))
        // The corners of the panel let clicks through.
        XCTAssertFalse(RoamMath.inBody(CGPoint(x: 102, y: 102), box: box))
    }

    // MARK: throwing

    func testProjectAndVelocity() {
        XCTAssertEqual(RoamMath.project(1000), 499, accuracy: 1e-6)
        XCTAssertEqual(RoamMath.project(-200), -99.8, accuracy: 1e-6)
        let v = RoamMath.velocity([(CGPoint(x: 0, y: 0), 1.0), (CGPoint(x: 30, y: -10), 1.05), (CGPoint(x: 50, y: -20), 1.1)])
        XCTAssertEqual(v.dx, 500, accuracy: 1e-6)
        XCTAssertEqual(v.dy, -200, accuracy: 1e-6)
        XCTAssertEqual(RoamMath.velocity([(CGPoint(x: 5, y: 5), 1.0)]), .zero)
    }

    func testThrowTargetIsClampedOnScreen() {
        let t = RoamMath.throwTarget(from: CGPoint(x: 1300, y: 400), velocity: CGVector(dx: 4000, dy: 0),
                                     size: size, screens: [main])
        XCTAssertEqual(t, CGPoint(x: 1512 - 90, y: 400))
        let g = RoamMath.throwTarget(from: CGPoint(x: 500, y: 400), velocity: CGVector(dx: 100, dy: -100),
                                     size: size, screens: [main])
        XCTAssertEqual(g.x, 549.9, accuracy: 1e-6)
        XCTAssertEqual(g.y, 350.1, accuracy: 1e-6)
    }

    func testThrowSpringBouncesOnlyWhenFast() {
        XCTAssertEqual(RoamMath.throwSpring(speed: 200).damping, 1)
        XCTAssertLessThan(RoamMath.throwSpring(speed: 2000).damping, 1)
    }

    /// Runs a spring to rest and returns how far it overshot the target along x.
    private func settle(from p: CGPoint, velocity v: CGVector, to target: CGPoint, damping: CGFloat,
                        response: CGFloat) -> (overshoot: CGFloat, seconds: Double) {
        var pos = p, vel = v, over: CGFloat = 0, t = 0.0
        let sign: CGFloat = target.x >= p.x ? 1 : -1
        while !RoamMath.settled(position: pos, velocity: vel, target: target) {
            (pos, vel) = RoamMath.springStep(position: pos, velocity: vel, target: target, damping: damping,
                                             response: response, dt: 1.0 / 30)
            over = max(over, (pos.x - target.x) * sign)
            t += 1.0 / 30
            if t > 10 { break }
        }
        return (over, t)
    }

    func testCriticalSpringSettlesWithoutOvershoot() {
        let r = settle(from: CGPoint(x: 0, y: 0), velocity: CGVector(dx: 300, dy: 0), to: CGPoint(x: 150, y: 0),
                       damping: 1, response: 0.45)
        XCTAssertLessThan(r.seconds, 3)
        XCTAssertLessThan(r.overshoot, 0.5)
    }

    func testFastThrowSpringBouncesGently() {
        let s = RoamMath.throwSpring(speed: 2400)
        let r = settle(from: CGPoint(x: 0, y: 0), velocity: CGVector(dx: 2400, dy: 0), to: CGPoint(x: 1198, y: 0),
                       damping: s.damping, response: s.response)
        XCTAssertLessThan(r.seconds, 4)
        XCTAssertGreaterThan(r.overshoot, 1)
        XCTAssertLessThan(r.overshoot, 120)
    }
}
