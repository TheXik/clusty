import XCTest
@testable import BridgeCore

final class BaseMoodTests: XCTestCase {
    private func mood(_ s: MoodSignals) -> MoodName { BaseMood.choose(s) }

    func testQuietIsCalmAndAPhoneMakesHappy() {
        XCTAssertEqual(mood(MoodSignals()), .calm)
        XCTAssertEqual(mood(MoodSignals(phoneConnected: true)), .happy)
    }

    func testBridgeStates() {
        XCTAssertEqual(mood(MoodSignals(bridge: .stopped)), .sleepy)
        XCTAssertEqual(mood(MoodSignals(bridge: .starting)), .thinking)
        XCTAssertEqual(mood(MoodSignals(bridge: .failed(seconds: 5))), .confused)
        XCTAssertEqual(mood(MoodSignals(bridge: .failed(seconds: 60))), .disappointed)
    }

    func testAngryOnlyAfterThreeCrashesInARow() {
        XCTAssertEqual(mood(MoodSignals(bridge: .starting, crashStreak: 2)), .thinking)
        XCTAssertEqual(mood(MoodSignals(bridge: .starting, crashStreak: 3)), .angry)
        XCTAssertEqual(mood(MoodSignals(bridge: .failed(seconds: 300), crashStreak: 5)), .angry)
        // Running again: the old streak does not count.
        XCTAssertEqual(mood(MoodSignals(bridge: .running, crashStreak: 3)), .calm)
    }

    func testAngryAndFuriousAreRare() {
        // Across a grid of every other signal, angry only ever comes from the crash streak, furious never.
        for waiting in [0, 1, 3] {
            for age in [0.0, 200] {
                for done in [0, 1, 2] {
                    for usage in [nil, 50.0, 85, 99] as [Double?] {
                        for bridge in [MoodSignals.Bridge.stopped, .starting, .running, .failed(seconds: 10), .failed(seconds: 90)] {
                            for idle in [0.0, 100] {
                                let s = MoodSignals(waitingCount: waiting, oldestWaitingAge: age, recentDone: done,
                                                    usage5h: usage, phoneConnected: true, bridge: bridge,
                                                    crashStreak: 0, idleSeconds: idle, hour: 3)
                                XCTAssertNotEqual(mood(s), .angry)
                            }
                        }
                    }
                }
            }
        }
        XCTAssertNil(MoodName(rawValue: "furious"))
    }

    func testWaitingAgents() {
        XCTAssertEqual(mood(MoodSignals(waitingCount: 1, oldestWaitingAge: 10)), .surprised)
        XCTAssertEqual(mood(MoodSignals(waitingCount: 2, oldestWaitingAge: 121)), .scared)
        XCTAssertEqual(mood(MoodSignals(waitingCount: 3, oldestWaitingAge: 10)), .confused)
        // Waiting beats idle, late, done, usage and the phone.
        XCTAssertEqual(mood(MoodSignals(waitingCount: 1, recentDone: 2, usage5h: 99, phoneConnected: true,
                                        idleSeconds: 500, hour: 2)), .surprised)
    }

    func testIdleAndLateNightAreSleepy() {
        XCTAssertEqual(mood(MoodSignals(phoneConnected: true, idleSeconds: 90)), .sleepy)
        XCTAssertEqual(mood(MoodSignals(phoneConnected: true, idleSeconds: 89)), .happy)
        XCTAssertEqual(mood(MoodSignals(hour: 1)), .sleepy)
        XCTAssertEqual(mood(MoodSignals(hour: 5)), .sleepy)
        XCTAssertEqual(mood(MoodSignals(hour: 0)), .calm)
        XCTAssertEqual(mood(MoodSignals(hour: 6)), .calm)
    }

    func testBusyDoneAndUsage() {
        XCTAssertEqual(mood(MoodSignals(recentDone: 1, busy: true)), .thinking)
        XCTAssertEqual(mood(MoodSignals(recentDone: 1, usage5h: 99)), .happy)
        XCTAssertEqual(mood(MoodSignals(recentDone: 2)), .excited)
        XCTAssertEqual(mood(MoodSignals(usage5h: 80, phoneConnected: true)), .happy)
        XCTAssertEqual(mood(MoodSignals(usage5h: 81, phoneConnected: true)), .scared)
        XCTAssertEqual(mood(MoodSignals(usage5h: 96)), .sad)
    }

    func testAttentionCounts() {
        func item(_ id: String, _ kind: AttentionKind, _ since: Double) -> AttentionItem {
            AttentionItem(id: id, sessionId: id, tabId: nil, kind: kind, title: "t", since: since, canFocus: false)
        }
        let now = 1_000_000_000.0
        let a = BaseMood.attention([item("a", .waiting, now - 30_000), item("b", .waiting, now - 150_000),
                                    item("c", .done, now - 10_000), item("d", .done, now - 61_000)], nowMs: now)
        XCTAssertEqual(a.waiting, 2)
        XCTAssertEqual(a.oldestWaitingAge, 150, accuracy: 1e-9)
        XCTAssertEqual(a.recentDone, 1)
        let none = BaseMood.attention([], nowMs: now)
        XCTAssertEqual(none.waiting, 0)
        XCTAssertEqual(none.oldestWaitingAge, 0)
        XCTAssertEqual(none.recentDone, 0)
    }

    func testWorstFiveHourSkipsResetAndStaleFiles() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func snap(_ pct: Double, resets: Double?, updated: Double?) -> UsageSnapshot {
            UsageSnapshot(fiveHour: UsageWindow(pct: pct, resetsAt: resets.map { now.addingTimeInterval($0) }),
                          sevenDay: nil, updatedAt: updated.map { now.addingTimeInterval($0) })
        }
        XCTAssertEqual(UsageSnapshot.worstFiveHour([snap(40, resets: 600, updated: -60), snap(85, resets: 600, updated: -60)],
                                                   now: now), 85)
        // Already reset, or written a day ago: ignored.
        XCTAssertEqual(UsageSnapshot.worstFiveHour([snap(97, resets: -5, updated: -60), snap(30, resets: nil, updated: nil),
                                                    snap(99, resets: 600, updated: -86_400)], now: now), 30)
        XCTAssertNil(UsageSnapshot.worstFiveHour([], now: now))
        XCTAssertNil(UsageSnapshot.worstFiveHour([UsageSnapshot(fiveHour: nil, sevenDay: UsageWindow(pct: 99, resetsAt: nil),
                                                                updatedAt: nil)], now: now))
    }
}
