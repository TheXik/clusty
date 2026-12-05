import XCTest

/// A picky user's pass over ROUND8 against MockBridge: the four tabs with one Mac entry, the + menu's
/// providers, the Yap Lord voice line without an OpenAI key and Quiet stopping a spoken reply, plus a
/// screenshot of every tab. `TEST_RUNNER_SCREENSHOT_DIR=<dir>` writes qa-*.png there (run it again in
/// dark mode and at large Dynamic Type with `xcrun simctl ui`).
final class QAUITests: XCTestCase {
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

    private func item(_ prefix: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
    }

    private func text(containing s: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", s)).firstMatch
    }

    /// Exactly the four tabs, in order, and one Mac entry. Then every tab once, for the layout shots.
    func testTabsAndEveryScreen() {
        app.launchArguments = ["-mock", "-screen", "home"]
        app.launch()
        let bar = app.tabBars.firstMatch
        XCTAssertTrue(bar.waitForExistence(timeout: 60), "tab bar")
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 30), "Agents list loaded")
        let labels = bar.buttons.allElementsBoundByIndex.map(\.label)
        XCTAssertEqual(labels.map { $0.components(separatedBy: ",").first ?? $0 }, ["Agents", "Assistant", "Briefing", "Mac"], "tabs: \(labels)")
        XCTAssertEqual(bar.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Mac'")).count, 1, "one Mac tab")
        sleep(1)
        shot("qa-claudes")
        bar.buttons["Assistant"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["brain-menu"].waitForExistence(timeout: 15), "Yap Lord with its brain line")
        sleep(1)
        shot("qa-yaplord")
        bar.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Briefing'")).firstMatch.tap()
        sleep(2)
        shot("qa-briefing")
        bar.buttons["Mac"].tap()
        XCTAssertTrue(app.buttons["takeover-desktop"].waitForExistence(timeout: 15), "Mac tab rows")
        sleep(1)
        shot("qa-mac")
    }

    /// Holding New lists Claude (used last) and Codex and Gemini as their own entries.
    func testNewMenuOffersEveryProvider() {
        app.launchArguments = ["-mock", "-screen", "home"]
        app.launch()
        let new = app.descendants(matching: .any)["new-menu"]
        XCTAssertTrue(new.waitForExistence(timeout: 60), "New in the toolbar")
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 30), "Agents list loaded")
        // A loaded simulator sometimes delivers the hold as a tap (the New tab sheet): close it, hold again.
        // At accessibility text sizes a tap opens the menu (a hold there only shows the large content viewer).
        let accessibilitySize = (ProcessInfo.processInfo.environment["QA_AX"] ?? "") == "1"
        for _ in 0..<3 {
            if accessibilitySize { new.tap() } else { new.press(forDuration: 2.0) }
            if text(containing: "Another agent").waitForExistence(timeout: 5) { break }
            if app.buttons["Cancel"].exists { app.buttons["Cancel"].tap(); _ = app.buttons["Cancel"].waitForNonExistence(timeout: 5) }
        }
        // The provider used last leads as a section ("New Codex in…" with its folders), the others are
        // submenus under "Another agent". Which one leads depends on what this simulator started last.
        XCTAssertTrue(text(containing: "Another agent").waitForExistence(timeout: 5), "the menu opened")
        for name in ["Claude", "Codex", "Gemini"] {
            XCTAssertTrue(text(containing: "New \(name) in").exists, "\(name) offered")
        }
        sleep(1)
        shot("qa-new-menu")
        let sub = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'New ' AND label ENDSWITH 'in…'")).firstMatch
        XCTAssertTrue(sub.exists, "another agent is a submenu")
        let name = sub.label.replacingOccurrences(of: "New ", with: "").replacingOccurrences(of: " in…", with: "")
        sub.tap()
        // Menu rows expose their title: the folder name. The mock's recents include ~/code/acme/release-notes.
        let folder = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'release-notes' OR label BEGINSWITH %@", "Start \(name) once")).firstMatch
        XCTAssertTrue(folder.waitForExistence(timeout: 5), "the \(name) submenu lists folders")
        sleep(1)
        shot("qa-new-submenu")
    }

    /// A tap on New opens the sheet: its agent picker offers every provider, Codex asks for the account,
    /// and Create starts Codex (its badge on the terminal header).
    func testNewTabSheetPicksProvider() {
        app.launchArguments = ["-mock", "-screen", "home"]
        app.launch()
        let new = app.descendants(matching: .any)["new-menu"]
        XCTAssertTrue(new.waitForExistence(timeout: 60), "New in the toolbar")
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 30), "Agents list loaded")
        if (ProcessInfo.processInfo.environment["QA_AX"] ?? "") == "1" {
            new.tap()
            let choose = item("Choose folder")
            XCTAssertTrue(text(containing: "Another agent").waitForExistence(timeout: 10) || choose.exists, "the New menu at accessibility sizes")
            // The menu is taller than the screen at these sizes: scroll to its last section.
            for _ in 0..<4 where !choose.isHittable { app.swipeUp() }
            choose.tap()
        } else {
            new.tap()
        }
        let picker = app.buttons["newtab-agent"]
        XCTAssertTrue(picker.waitForExistence(timeout: 10), "the sheet has an agent picker")
        // The provider used last on this machine is preselected (Claude on a fresh install).
        XCTAssertTrue(["Claude", "Codex", "Gemini"].contains { picker.label.hasSuffix($0) }, "a provider preselected: \(picker.label)")
        sleep(1)
        shot("qa-newtab-sheet")
        picker.tap()
        XCTAssertTrue(item("Codex").waitForExistence(timeout: 5), "Codex offered")
        XCTAssertTrue(item("Gemini").exists, "Gemini offered")
        XCTAssertTrue(item("None, plain shell").exists, "plain shell offered")
        item("Codex").tap()
        let account = app.buttons["newtab-account"]
        // The form only builds rows on screen: at large type the account row is further down.
        for _ in 0..<3 where !account.waitForExistence(timeout: 3) { app.swipeUp() }
        XCTAssertTrue(account.exists, "Codex has two accounts, so the sheet asks which")
        sleep(1)
        shot("qa-newtab-codex")
        app.buttons["Create"].tap()
        let badge = app.descendants(matching: .any).matching(identifier: "provider-badge-codex").firstMatch
        XCTAssertTrue(badge.waitForExistence(timeout: 15), "the new tab runs Codex")
        XCTAssertTrue(badge.label.contains("gpt-6.2-sol"), "with its model: \(badge.label)")
    }

    /// No OpenAI voice on this Mac: the options say the Apple voice speaks and why. A sent message is
    /// spoken, and Quiet stops it at once.
    func testAppleVoiceFallbackAndQuiet() {
        app.launchArguments = ["-mock", "-screen", "yaplord"]
        app.launch()
        let options = app.buttons["Assistant options"]
        XCTAssertTrue(options.waitForExistence(timeout: 60), "Yap Lord options")
        XCTAssertTrue(text(containing: "Brain: Claude Haiku 5.5").waitForExistence(timeout: 15), "brain line")
        options.tap()
        let voice = text(containing: "Voice: Apple")
        XCTAssertTrue(voice.waitForExistence(timeout: 5), "the voice line names the Apple voice")
        XCTAssertTrue(text(containing: "No OpenAI key on").exists, "and why, on its own row")
        sleep(1)
        shot("qa-voice-line")
        // Close the menu with a tap on the left edge (at large type the menu reaches the middle, where
        // a tap would land on New thread).
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.04, dy: 0.6)).tap()
        XCTAssertTrue(voice.waitForNonExistence(timeout: 5), "the options menu closed")

        let field = app.textFields["Message the assistant"]
        XCTAssertTrue(field.waitForExistence(timeout: 10), "composer")
        field.tap()
        for _ in 0..<5 where !((field.value(forKey: "hasKeyboardFocus") as? Bool) ?? false) {
            sleep(1)
            field.tap()
        }
        field.typeText("run the tests")
        // The keyboard's return key is also "Send": tap the composer's button.
        let kb = app.keyboards.firstMatch.frame
        let send = app.buttons.matching(NSPredicate(format: "label == 'Send'")).allElementsBoundByIndex
            .first { !kb.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }
        XCTAssertNotNil(send, "the composer's Send button")
        send?.tap()
        let quiet = app.buttons["Quiet"]
        XCTAssertTrue(quiet.waitForExistence(timeout: 20), "the reply is spoken with a Quiet button")
        sleep(1)
        shot("qa-speaking")
        // The mock speaks again when the hand-off is done: silence that last line, so nothing follows it.
        XCTAssertTrue(text(containing: "run the tests: done").waitForExistence(timeout: 30), "the hand-off finished")
        XCTAssertTrue(quiet.waitForExistence(timeout: 10), "the last line is spoken")
        quiet.tap()
        XCTAssertTrue(quiet.waitForNonExistence(timeout: 3), "Quiet stops playback")
        XCTAssertTrue(app.staticTexts["Speaking"].waitForNonExistence(timeout: 3), "no Speaking caption after Quiet")
    }

    /// The takeover sheet with another debugger on the tab: the site first, then the second warning.
    func testTakeoverSharedShot() {
        app.launchArguments = ["-mock", "-screen", "takeover-shared"]
        app.launch()
        let warning = app.descendants(matching: .any)["takeover-other-debugger"]
        XCTAssertTrue(warning.waitForExistence(timeout: 60), "shared warning")
        let site = app.descendants(matching: .any)["takeover-offer-site"]
        XCTAssertTrue(site.exists, "site shown")
        XCTAssertLessThan(site.frame.minY, warning.frame.minY, "the site is above the warning")
        // The sheet opens tall enough that the whole warning sits above Take over (also at large type).
        let take = app.buttons["Take over"]
        XCTAssertTrue(take.waitForExistence(timeout: 5), "Take over")
        XCTAssertLessThanOrEqual(warning.frame.maxY, take.frame.minY, "the warning is not under the buttons")
        sleep(1)
        shot("qa-takeover-shared")
    }
}
