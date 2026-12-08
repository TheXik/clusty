import XCTest
@testable import BridgeCore

final class AttentionTests: XCTestCase {
    let iterm = BubblePolicy.itermBundle
    let now: Double = 1_795_600_000_000
    var start: Double { now - 600_000 }

    func item(_ n: Int, _ kind: AttentionKind = .waiting, since: Double? = nil, session: String? = nil) -> AttentionItem {
        let s = since ?? now - Double(n) * 1000
        let sid = session ?? "SESSION-\(n)"
        return AttentionItem(id: "\(sid):\(kind.rawValue):\(Int(s))", sessionId: sid, tabId: "tab\(n)", kind: kind,
                             title: "Task \(n)", since: s, canFocus: true)
    }

    // MARK: decoding

    func testParsesContractExampleAndIgnoresUnknownKeys() {
        let json = """
        {"v":1,"at":1795600000000,"machine":"MacBook","future":{"x":1},"items":[
          {"id":"S1:waiting:1795599990000","sessionId":"S1","tabId":"T1","kind":"waiting","title":"Apple Watch terminal notifications",
           "subtitle":"phone-agent · feat/attention-labels","detail":"Bash: npm test","where":"Tab 3 · iTerm2","since":1795599990000,
           "canFocus":true,"newField":"ignored"},
          {"id":"S2:done:1","sessionId":"S2","tabId":null,"kind":"done","title":"x","detail":null,"since":1795599000000,"canFocus":true}
        ]}
        """
        let f = AttentionFile.parse(Data(json.utf8))
        XCTAssertEqual(f?.machine, "MacBook")
        XCTAssertEqual(f?.items.count, 2)
        let a = f!.items[0]
        XCTAssertEqual(a.kind, .waiting)
        XCTAssertEqual(a.subtitle, "phone-agent · feat/attention-labels")
        XCTAssertEqual(a.detail, "Bash: npm test")
        XCTAssertEqual(a.where, "Tab 3 · iTerm2")
        XCTAssertTrue(a.canFocus)
        // No tab id means nothing to focus, whatever canFocus says.
        XCTAssertNil(f!.items[1].tabId)
        XCTAssertFalse(f!.items[1].canFocus)
        XCTAssertNil(f!.items[1].detail)
    }

    func testWriterPidDecodes() {
        XCTAssertEqual(AttentionFile.parse(Data(#"{"v":1,"at":1,"pid":4242,"items":[]}"#.utf8))?.pid, 4242)
        XCTAssertNil(AttentionFile.parse(Data(#"{"v":1,"at":1,"items":[]}"#.utf8))?.pid)
    }

    func testBadItemsAreSkippedNotFatal() {
        let json = """
        {"v":1,"items":[{"id":"a","sessionId":"S","kind":"waiting","title":"ok","since":1},
          {"id":"b","sessionId":"S","kind":"someday","title":"unknown kind"},
          {"sessionId":"S","kind":"done"}, 42, null]}
        """
        let f = AttentionFile.parse(Data(json.utf8))
        XCTAssertEqual(f?.items.map(\.id), ["a"])
        XCTAssertNil(AttentionFile.parse(Data("not json".utf8)))
        XCTAssertEqual(AttentionFile.parse(Data("{}".utf8))?.items, [])
    }

    func testSecondsAreReadAsMilliseconds() {
        let json = #"{"items":[{"id":"a","sessionId":"S","kind":"done","since":1795600000}]}"#
        XCTAssertEqual(AttentionFile.parse(Data(json.utf8))?.items.first?.since, 1_795_600_000_000)
    }

    func testDesktopStateRoundTripWritesNulls() throws {
        let d = DesktopState(pid: 123, at: now, idleS: 3.24, locked: false, frontApp: iterm, focusedSession: nil,
                             seen: ["x": now], focus: nil)
        let data = d.encoded()
        let obj = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        XCTAssertTrue(obj["focusedSession"] is NSNull)
        XCTAssertTrue(obj["focus"] is NSNull)
        XCTAssertEqual(obj["idleS"] as? Double, 3.2)
        XCTAssertEqual(obj["v"] as? Int, 1)
        let back = DesktopState.parse(data)
        XCTAssertEqual(back?.seen, ["x": now])
        XCTAssertEqual(back?.frontApp, iterm)
        XCTAssertNil(back?.focus)

        var f = d
        f.focus = DesktopFocus(tabId: "T", nonce: "n1", at: now)
        XCTAssertEqual(DesktopState.parse(f.encoded())?.focus, f.focus)
    }

    func testSeenPrunedAfter30Minutes() {
        let seen = ["old": now - 30 * 60 * 1000 - 1, "fresh": now - 29 * 60 * 1000]
        XCTAssertEqual(DesktopState.pruned(seen, now: now), ["fresh": now - 29 * 60 * 1000])
    }

    // MARK: policy

    func testNewestWaitingFirstThenDone() {
        let items = [item(1, .done), item(5), item(2), item(3, .done)]
        let d = BubblePolicy.decide(BubbleInput(items: items, appStart: start, now: now))
        XCTAssertEqual(d.show?.id, item(2).id)
        XCTAssertEqual(d.more, 3)
        XCTAssertEqual(BubblePolicy.ordered(items).map(\.id), [item(2), item(5), item(1, .done), item(3, .done)].map(\.id))
    }

    func testSkipsSeenAndAlreadyShown() {
        let items = [item(1), item(2), item(3)]
        let d = BubblePolicy.decide(BubbleInput(items: items, shown: [item(1).id], seen: [item(2).id: now], appStart: start, now: now))
        XCTAssertEqual(d.show?.id, item(3).id)
        XCTAssertEqual(d.more, 0)
        XCTAssertEqual(d.hide, [], "shown but neither gone nor seen")
    }

    func testOneBubbleAtATime() {
        let items = [item(1), item(2)]
        let d = BubblePolicy.decide(BubbleInput(items: items, shown: [item(2).id], current: item(2).id, appStart: start, now: now))
        XCTAssertNil(d.show)
        XCTAssertEqual(d.more, 1)
    }

    func testHidesGoneAndSeenAndShowsNextInSamePass() {
        let items = [item(1), item(3)]
        let shown: Set = [item(1).id, item(2).id]
        let d = BubblePolicy.decide(BubbleInput(items: items, shown: shown, current: item(1).id,
                                                seen: [item(1).id: now], appStart: start, now: now))
        XCTAssertEqual(d.hide, [item(1).id, item(2).id].sorted())
        XCTAssertEqual(d.show?.id, item(3).id)
    }

    func testSkipsFocusedSessionOnlyWhileItermIsFrontmost() {
        let items = [item(1, session: "abc-1")]
        var input = BubbleInput(items: items, frontApp: iterm, focusedSession: "ABC-1", appStart: start, now: now)
        XCTAssertNil(BubblePolicy.decide(input).show)
        input.frontApp = "com.apple.Safari"
        XCTAssertEqual(BubblePolicy.decide(input).show?.id, items[0].id)
        // iTerm2 frontmost on another session: still nothing new, the user works in a terminal.
        input.frontApp = iterm
        input.focusedSession = "OTHER"
        XCTAssertNil(BubblePolicy.decide(input).show)
        // A bubble already up for that session goes away when the user looks at it.
        input.focusedSession = "ABC-1"
        input.shown = [items[0].id]
        input.current = items[0].id
        XCTAssertEqual(BubblePolicy.decide(input).hide, [items[0].id])
    }

    func testTerminalFrontmostShowsNothingNew() {
        let items = [item(1), item(2)]
        for bundle in ["com.googlecode.iterm2", "com.apple.Terminal", "com.mitchellh.ghostty", "com.microsoft.VSCode",
                       "com.todesktop.230313mzl4w4u92"] {
            XCTAssertTrue(BubblePolicy.isTerminal(bundle), bundle)
            let d = BubblePolicy.decide(BubbleInput(items: items, frontApp: bundle, appStart: start, now: now))
            XCTAssertNil(d.show, bundle)
            XCTAssertEqual(d.more, 2, bundle)
        }
        XCTAssertFalse(BubblePolicy.isTerminal(nil))
        XCTAssertFalse(BubblePolicy.isTerminal("com.google.Chrome"))
    }

    func testBrowserFrontmostShows() {
        let items = [item(1)]
        let d = BubblePolicy.decide(BubbleInput(items: items, frontApp: "com.google.Chrome", appStart: start, now: now))
        XCTAssertEqual(d.show?.id, items[0].id)
    }

    func testTerminalFrontmostKeepsVisibleBubble() {
        let items = [item(1), item(2)]
        let d = BubblePolicy.decide(BubbleInput(items: items, shown: [item(1).id], current: item(1).id,
                                                frontApp: "com.apple.Terminal", appStart: start, now: now))
        XCTAssertEqual(d.hide, [], "a terminal in front does not hide what is already up")
        XCTAssertNil(d.show)
    }

    func testIdleOrLockedShowsNothing() {
        let items = [item(1)]
        var input = BubbleInput(items: items, idleS: 120, appStart: start, now: now)
        XCTAssertNil(BubblePolicy.decide(input).show)
        input.idleS = 119.9
        XCTAssertNotNil(BubblePolicy.decide(input).show)
        input.locked = true
        XCTAssertNil(BubblePolicy.decide(input).show)
        XCTAssertEqual(BubblePolicy.decide(input).more, 1)
    }

    func testOldItemsOnAppStartAreSkipped() {
        let appStart = now - 5000
        let old = item(1, since: appStart - 120_001)
        let edge = item(2, since: appStart - 120_000)
        let d = BubblePolicy.decide(BubbleInput(items: [old, edge], appStart: appStart, now: now))
        XCTAssertEqual(d.show?.id, edge.id)
        XCTAssertEqual(d.more, 0)
    }

    func testNothingToShow() {
        let d = BubblePolicy.decide(BubbleInput(items: [], shown: ["gone"], appStart: start, now: now))
        XCTAssertNil(d.show)
        XCTAssertEqual(d.hide, ["gone"])
        XCTAssertEqual(d.more, 0)
    }
}
