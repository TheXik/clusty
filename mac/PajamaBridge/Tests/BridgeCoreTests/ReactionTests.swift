import XCTest
@testable import BridgeCore

final class ReactionTests: XCTestCase {
    enum Mood: Equatable { case calm, happy, wink, love }

    func testReactionLastsThenFallsBackToTheBase() {
        var r = MoodReaction<Mood>()
        XCTAssertEqual(r.current(base: .calm, now: 0), .calm)
        r.react(.happy, seconds: 1.5, now: 10)
        XCTAssertEqual(r.current(base: .calm, now: 10), .happy)
        XCTAssertEqual(r.current(base: .calm, now: 11.4), .happy)
        XCTAssertEqual(r.current(base: .calm, now: 11.5), .calm)
        XCTAssertNil(r.active(now: 12))
    }

    func testNewReactionReplacesTheOld() {
        var r = MoodReaction<Mood>()
        r.react(.happy, seconds: 5, now: 0)
        r.react(.wink, seconds: 1, now: 1)
        XCTAssertEqual(r.current(base: .calm, now: 1.5), .wink)
        XCTAssertEqual(r.current(base: .calm, now: 2.5), .calm)
    }

    func testDurationsAreClamped() {
        var r = MoodReaction<Mood>()
        r.react(.love, seconds: 0, now: 0)
        XCTAssertEqual(r.until, 0.2)
        r.react(.love, seconds: 99_999, now: 0)
        XCTAssertEqual(r.until, 600)
        r.clear()
        XCTAssertNil(r.active(now: 1))
    }

    func testTapCounterCountsTapsInTheWindow() {
        var t = TapCounter(window: 1.2)
        XCTAssertEqual(t.tap(at: 0), 1)
        XCTAssertEqual(t.tap(at: 0.3), 2)
        XCTAssertEqual(t.tap(at: 0.6), 3)
        // The first tap is older than 1.2 s by now.
        XCTAssertEqual(t.tap(at: 1.3), 3)
        XCTAssertEqual(t.tap(at: 5), 1)
        t.reset()
        XCTAssertEqual(t.tap(at: 5.1), 1)
    }

    func testDozeAfterNinetySeconds() {
        XCTAssertFalse(RoamTiming.dozes(lastMove: 100, now: 189))
        XCTAssertTrue(RoamTiming.dozes(lastMove: 100, now: 190))
    }

    func testRestIsCalm() {
        var rng = SplitMix64(state: 9)
        var long = 0
        for _ in 0..<1000 {
            let r = RoamTiming.rest(using: &rng)
            XCTAssertTrue((3...10).contains(r) || (14...20).contains(r), "\(r)")
            if r >= 14 { long += 1 }
        }
        XCTAssertGreaterThan(long, 80)
        XCTAssertLessThan(long, 250)
    }
}
