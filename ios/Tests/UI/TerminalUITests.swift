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
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.25)).press(forDuration: 0.8)
        let text = app.textViews["terminal.selectable"]
        XCTAssertTrue(text.waitForExistence(timeout: 10), "selectable text opened")
        XCTAssertTrue((text.value as? String ?? "").contains("http://localhost:3000"), "screen text is in it")
        text.press(forDuration: 1.0)
        shot("term-select")
        app.buttons["Done"].firstMatch.tap()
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
