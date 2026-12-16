import XCTest

/// Terminal copy and landscape against MockBridge: a long press opens the selectable text, and the phone
/// on its side shows the terminal left and the controls in a column on the right.
/// `SCREENSHOT_DIR=<dir>` writes term-*.png there.
final class TerminalUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        XCUIDevice.shared.orientation = .portrait
    }

    override func tearDown() {
        XCUIDevice.shared.orientation = .portrait
    }

    private func shot(_ name: String) {
        let s = XCUIScreen.main.screenshot()
        let a = XCTAttachment(screenshot: s)
        a.name = name
        a.lifetime = .keepAlways
        add(a)
        if let dir = ProcessInfo.processInfo.environment["SCREENSHOT_DIR"], !dir.isEmpty {
            try? s.pngRepresentation.write(to: URL(fileURLWithPath: dir).appendingPathComponent("\(name).png"))
        }
    }

    private func openDevTab() {
        app.launchArguments = ["-mock", "-screen", "terminal", "-tab", "t-dev"]
        app.launch()
        XCTAssertTrue(app.textFields.firstMatch.waitForExistence(timeout: 90), "composer")
        sleep(2)
    }

    func testLongPressOpensSelectableText() {
        openDevTab()
        // The copy sheet opens on the view picked last (Clean text by default, MockBridge has replies),
        // so pick Terminal for the raw screen text. On a loaded simulator a synthesized press is now and
        // then dropped (nothing opens), so it gets three tries.
        let picker = app.segmentedControls.firstMatch
        for _ in 0..<3 {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.25)).press(forDuration: 0.8)
            if picker.waitForExistence(timeout: 8) { break }
        }
        XCTAssertTrue(picker.exists, "copy sheet opened with its view picker")
        XCTAssertTrue(picker.buttons["Clean text"].exists, "Clean text view offered")
        picker.buttons["Terminal"].tap()
        let text = app.textViews["terminal.selectable"]
        XCTAssertTrue(text.waitForExistence(timeout: 10), "selectable text opened")
        XCTAssertTrue((text.value as? String ?? "").contains("http://localhost:3000"), "screen text is in it")
        text.press(forDuration: 1.0)
        shot("term-select")
        // The pick is remembered across launches: put the default back for the next run.
        picker.buttons["Clean text"].tap()
        app.buttons["Done"].firstMatch.tap()
    }

    func testPullDownShowsHistory() {
        openDevTab()
        // A pull down on the terminal opens its history in place, a tap on Live brings the mirror back.
        // On a loaded simulator the first synthesized drag can register only a few points, so it retries.
        let live = app.buttons["terminal.history.live"]
        for _ in 0..<3 {
            let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
            top.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75)))
            if live.waitForExistence(timeout: 5) { break }
        }
        XCTAssertTrue(live.exists, "history opened with its Live button")
        let text = app.textViews["terminal.selectable"]
        XCTAssertTrue(text.waitForExistence(timeout: 10), "history text shown")
        XCTAssertTrue((text.value as? String ?? "").contains("http://localhost:3000"), "screen text is in it")
        shot("term-history")
        live.tap()
        XCTAssertTrue(live.waitForNonExistence(timeout: 5), "back to the live terminal")
    }

    func testWaitingMenuShowsAnswerButtons() {
        app.launchArguments = ["-mock", "-screen", "terminal", "-tab", "t-ios"]
        app.launch()
        // Claude's permission menu on screen becomes tap buttons, the highlighted option first.
        let yes = app.buttons["choice.1"]
        XCTAssertTrue(yes.waitForExistence(timeout: 90), "menu shown as buttons")
        XCTAssertTrue(app.buttons["choice.2"].exists, "second option")
        XCTAssertTrue(yes.label.contains("Yes"), "option label read from the screen")
        // Enter leads the key row, before Escape.
        let enter = app.buttons["Return"], esc = app.buttons["Escape"]
        XCTAssertTrue(enter.exists && esc.exists, "keys shown")
        XCTAssertLessThan(enter.frame.minX, esc.frame.minX, "Enter comes first")
        shot("term-menu")
    }

    func testLandscapeSidePanel() {
        openDevTab()
        shot("term-portrait")
        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(app.buttons["Back"].waitForExistence(timeout: 10), "side panel back button")
        XCTAssertTrue(app.buttons["Terminal menu"].exists, "side panel menu")
        XCTAssertTrue(app.textFields.firstMatch.isHittable, "composer reachable in landscape")
        sleep(1)
        shot("term-landscape")
        app.textFields.firstMatch.tap()
        sleep(2)
        shot("term-landscape-keyboard")
        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(app.navigationBars.firstMatch.waitForExistence(timeout: 10), "nav bar back in portrait")
        sleep(1)
        shot("term-portrait-again")
    }
}
