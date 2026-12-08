import XCTest

/// Any terminal, same phone UX: MockBridge `-tree mixed` has iTerm2 groups plus tabs and groups the PTY
/// holders run (Ghostty, Terminal, VS Code). Pickers offer only the tab's own terminal, a tab the bridge
/// can't raise has no "Show on", a refusal reads as a friendly alert, and the empty Home points at setup.
/// `TEST_RUNNER_SCREENSHOT_DIR=<dir>` writes parity-*.png there.
final class SourcesUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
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

    private func any(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id] }

    /// Home lists iTerm2 groups, the PTY group and the ungrouped PTY tab side by side.
    func testHomeShowsEverySource() {
        app.launchArguments = ["-mock", "-tree", "mixed", "-screen", "home"]
        app.launch()
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 60), "iTerm2 tabs listed")
        sleep(1)
        shot("parity-home-top")
        let blog = app.staticTexts["blog post"]
        for _ in 0..<6 where !blog.isHittable { app.swipeUp() }
        XCTAssertTrue(blog.isHittable, "the PTY group's tab is listed")
        XCTAssertTrue(app.staticTexts["notebook"].exists, "the ungrouped PTY tab is listed")
        sleep(1)
        shot("parity-home-pty")
    }

    /// Move to group for a PTY tab: only PTY groups (an empty one too), never an iTerm2 group.
    func testMoveSheetListsSameSourceGroups() {
        app.launchArguments = ["-mock", "-tree", "mixed", "-screen", "move", "-tab", "t-pty-blog"]
        app.launch()
        XCTAssertTrue(any("move-target-g-side").waitForExistence(timeout: 60), "its own PTY group offered")
        XCTAssertTrue(any("move-target-g-scratch").exists, "the empty PTY group offered")
        for g in ["g-docs", "g-personal", "g-server", "g-billing", "g-product"] {
            XCTAssertFalse(any("move-target-\(g)").exists, "iTerm2 group \(g) not offered")
        }
        XCTAssertTrue(app.staticTexts["Groups in other terminals are not listed. A tab stays in the terminal it runs in."].exists, "says why")
        sleep(1)
        shot("parity-move-sheet")
        any("move-target-g-scratch").tap()
        XCTAssertTrue(any("move-target-g-scratch").waitForNonExistence(timeout: 10), "the sheet closes after the move")
    }

    /// An iTerm2 tab is offered iTerm2 groups only.
    func testMoveSheetForItermTab() {
        app.launchArguments = ["-mock", "-tree", "mixed", "-screen", "move", "-tab", "t-ios"]
        app.launch()
        XCTAssertTrue(any("move-target-g-docs").waitForExistence(timeout: 60), "iTerm2 groups offered")
        XCTAssertFalse(any("move-target-g-side").exists, "a PTY group is not offered")
        XCTAssertFalse(any("move-target-g-scratch").exists, "an empty PTY group is not offered")
    }

    /// A move the bridge refuses (E_SOURCE_MISMATCH) shows its sentence under a friendly title.
    func testRefusedMoveShowsFriendlyAlert() {
        app.launchArguments = ["-mock", "-tree", "mixed", "-screen", "move-error", "-tab", "t-pty-blog"]
        app.launch()
        let alert = app.alerts["Can't do that here"]
        XCTAssertTrue(alert.waitForExistence(timeout: 60), "friendly title")
        XCTAssertTrue(alert.staticTexts["That tab is in Ghostty and this group is in iTerm2, so it can't move there."].exists, "the bridge's sentence")
        XCTAssertFalse(app.alerts["Something went sideways"].exists)
        sleep(1)
        shot("parity-friendly-error")
        alert.buttons["OK"].tap()
    }

    /// A PTY tab the bridge can't raise has no "Show on Mac", one it can raise keeps it.
    func testShowOnHiddenWhenTabCannotFocus() {
        app.launchArguments = ["-mock", "-tree", "mixed", "-screen", "home"]
        app.launch()
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 60), "Agents list loaded")
        let notebook = app.staticTexts["notebook"]
        for _ in 0..<6 where !notebook.isHittable { app.swipeUp() }
        notebook.press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Move to group"].waitForExistence(timeout: 10), "context menu open")
        XCTAssertFalse(app.buttons["Show on Mac"].exists, "no Show on for canFocus false")
        sleep(1)
        shot("parity-no-show-on")
        app.buttons["Move to group"].tap()
        XCTAssertTrue(any("move-target-g-side").waitForExistence(timeout: 10), "ungrouped PTY tab: PTY groups offered")
        XCTAssertFalse(any("move-target-g-product").exists, "ungrouped PTY tab: no iTerm2 group")
        app.buttons["Cancel"].tap()
        let blog = app.staticTexts["blog post"]
        XCTAssertTrue(blog.waitForExistence(timeout: 10))
        blog.press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["Show on Mac"].waitForExistence(timeout: 10), "a focusable PTY tab keeps Show on")
    }

    /// Nothing open: the empty state says how agents in other terminals get here.
    func testEmptyStateMentionsSetup() {
        app.launchArguments = ["-mock", "-tree", "empty", "-screen", "home"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Suspiciously quiet."].waitForExistence(timeout: 60), "empty state")
        let hint = any("empty-setup-hint")
        XCTAssertTrue(hint.exists, "setup hint shown")
        XCTAssertTrue(hint.label.contains("clusty setup") && hint.label.contains("Ghostty"), "hint text: \(hint.label)")
        sleep(1)
        shot("parity-empty")
    }
}
