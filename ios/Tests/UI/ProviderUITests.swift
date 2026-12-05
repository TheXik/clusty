import XCTest

/// ROUND8 B and C against MockBridge: holding Start picks a provider and then an account, the new agent's
/// badge shows on the terminal header and the Claudes list, and the Yap Lord header always names its
/// brain, with a brain that lacks its API key shown locked. `TEST_RUNNER_SCREENSHOT_DIR=<dir>` on
/// xcodebuild writes r8-*.png there.
final class ProviderUITests: XCTestCase {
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

    /// A menu item: context menu rows carry their title as the label, not the SwiftUI identifier.
    private func item(_ prefix: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
    }

    private func label(containing text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }

    /// Hold Start in a plain shell tab, pick Codex, then its second account: Codex starts there and the
    /// header says so.
    func testStartPicksProviderThenAccount() {
        app.launchArguments = ["-mock", "-screen", "terminal", "-tab", "t-home"]
        app.launch()
        let start = any("start-agent")
        XCTAssertTrue(start.waitForExistence(timeout: 60), "Start chip in a shell tab")
        XCTAssertTrue(start.label.hasPrefix("Start "), "the chip names the provider a tap starts: \(start.label)")
        // At accessibility text sizes a tap opens the menu (a hold there shows the large content viewer).
        if (ProcessInfo.processInfo.environment["QA_AX"] ?? "") == "1" { start.tap() } else { start.press(forDuration: 2.0) }
        let codex = item("Codex")
        XCTAssertTrue(codex.waitForExistence(timeout: 5), "the hold menu lists Codex")
        XCTAssertTrue(item("Gemini").exists, "and Gemini (agy)")
        XCTAssertTrue(item("Claude").exists, "and Claude")
        XCTAssertFalse(item("Gemini CLI").exists, "the Gemini CLI is not installed on this Mac, so it is not offered")
        shot("r8-start-menu")
        codex.tap()
        let work = item("Codex work")
        XCTAssertTrue(work.waitForExistence(timeout: 5), "Codex has two accounts, so it asks which")
        work.tap()
        let badge = app.descendants(matching: .any).matching(identifier: "provider-badge-codex").firstMatch
        XCTAssertTrue(badge.waitForExistence(timeout: 15), "the terminal header shows the Codex badge")
        XCTAssertTrue(badge.label.contains("gpt-6.2-sol"), "with its model: \(badge.label)")
        XCTAssertFalse(any("start-agent").exists, "no Start while Codex runs")
        shot("r8-terminal-codex")
    }

    /// Every agent tab on the Claudes list shows its provider and model.
    func testTabRowsShowProviderBadges() {
        app.launchArguments = ["-mock", "-screen", "home"]
        app.launch()
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 60), "Agents list loaded")
        XCTAssertTrue(label(containing: "Claude, model claude-").waitForExistence(timeout: 10), "Claude rows have a badge")
        let gemini = label(containing: "Gemini, model gemini-3.8-flash-medium")
        shot("r8-tab-badges")
        // At large Dynamic Type the DOCS group's rows are further down.
        for _ in 0..<3 where !gemini.exists { app.swipeUp() }
        XCTAssertTrue(gemini.waitForExistence(timeout: 5), "Gemini row badge")
        // The PRODUCT group is further down the list.
        let codex = label(containing: "Codex, model gpt-6.2-sol")
        for _ in 0..<4 where !codex.exists { app.swipeUp() }
        XCTAssertTrue(codex.waitForExistence(timeout: 5), "Codex row badge")
    }

    /// The header names the brain. A brain without its key is locked with the help line, an enabled one
    /// switches and the header follows the Mac's answer.
    func testBrainMenuSwitchesAndLocksMissingKeys() {
        app.launchArguments = ["-mock", "-screen", "yaplord", "-brainkeys", "gemini"]
        app.launch()
        let menu = any("brain-menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 60), "the brain line is in the Yap Lord header")
        XCTAssertTrue(label(containing: "Brain: Claude Haiku 5.5").waitForExistence(timeout: 10), "it names the brain")
        menu.tap()
        let openai = item("OpenAI GPT 6.1 Terra")
        XCTAssertTrue(openai.waitForExistence(timeout: 5), "OpenAI is listed")
        XCTAssertFalse(openai.isEnabled, "OpenAI has no key, so it is locked")
        XCTAssertTrue(openai.label.hasSuffix("needs key"), "and says it needs a key: \(openai.label)")
        XCTAssertTrue(label(containing: "OpenAI: Add key: ~/.pajama/keys/openai (missing)").exists, "with where the key goes")
        let gemini = item("Gemini 3.8 Flash")
        XCTAssertTrue(gemini.isEnabled && !gemini.label.contains("needs key"), "Gemini has its key")
        shot("r8-brain-menu")
        gemini.tap()
        XCTAssertTrue(label(containing: "Brain: Gemini 3.8 Flash").waitForExistence(timeout: 10), "the header shows the new brain")
        shot("r8-brain-switched")
    }

    func testBrainNeedsKeyState() {
        app.launchArguments = ["-mock", "-screen", "yaplord"]
        app.launch()
        let menu = any("brain-menu")
        XCTAssertTrue(menu.waitForExistence(timeout: 60), "the brain line is in the Yap Lord header")
        menu.tap()
        let gemini = item("Gemini 3.8 Flash")
        XCTAssertTrue(gemini.waitForExistence(timeout: 5), "Gemini listed")
        XCTAssertFalse(gemini.isEnabled, "a key file with the wrong mode locks it")
        XCTAssertTrue(gemini.label.hasSuffix("needs key"), "and says it needs a key: \(gemini.label)")
        XCTAssertTrue(label(containing: "must be 600").exists, "and why the Mac refused the key file")
        shot("r8-brain-needs-key")
    }
}
