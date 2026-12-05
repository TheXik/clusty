import XCTest

/// Takeover of one Chrome tab (ROUND7 Part B) against MockBridge: the offer banner, the sheet with the real
/// origin, Take over (mock mode skips Face ID, nothing else does), a tap on the live frame that focuses the
/// page's email field, typing that reaches the page, and Done. Also the Mac tab rows.
/// `TEST_RUNNER_SCREENSHOT_DIR=<dir>` on xcodebuild writes r7-takeover-*.png there.
final class TakeoverUITests: XCTestCase {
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

    /// The field takes the keyboard by itself, but a loaded simulator can be slow: wait, then tap like a user.
    private func focus(_ field: XCUIElement) {
        func has() -> Bool { (field.value(forKey: "hasKeyboardFocus") as? Bool) ?? false }
        for _ in 0..<6 where !has() { usleep(500_000) }
        if !has() { field.tap() }
    }

    /// Taps the banner until its sheet is up (a tap during the banner's slide-in can miss it).
    private func openSheet(_ banner: XCUIElement, until sheetButton: XCUIElement) {
        for _ in 0..<4 {
            // The banner is a container (not "hittable" to XCUITest): tap its text area, left of the close button.
            if banner.exists { banner.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.5)).tap() }
            if sheetButton.waitForExistence(timeout: 4) { return }
        }
    }

    func testOfferAcceptTapTypeDone() {
        app.launchArguments = ["-mock", "-screen", "takeover"]
        app.launch()

        let banner = any("takeover-banner")
        XCTAssertTrue(banner.waitForExistence(timeout: 60), "the offer banner shows")
        XCTAssertTrue(app.staticTexts["Sign in to example.com"].exists, "the banner names the site with fixed words")
        sleep(1)
        shot("r7-takeover-banner")
        let take = app.buttons["Take over"]
        openSheet(banner, until: take)
        XCTAssertTrue(take.waitForExistence(timeout: 10), "the offer sheet opens")
        XCTAssertTrue(app.buttons["Not now"].exists, "Not now is offered")
        XCTAssertEqual(any("takeover-offer-site").label, "example.com", "the site is the main element of the card")
        XCTAssertEqual(any("takeover-offer-origin").label, "https://accounts.example.com", "the exact origin is shown under it")
        XCTAssertTrue(app.staticTexts["https://login.example.com"].exists, "the allowed redirect is listed under May also go to")
        XCTAssertFalse(any("takeover-other-debugger").exists, "no shared-control warning when no other tool holds the tab")
        sleep(1)
        shot("r7-takeover-sheet")
        take.tap()

        // Full screen: connecting placeholder, then live frames.
        XCTAssertTrue(any("takeover-done").waitForExistence(timeout: 15), "the takeover screen opens")
        XCTAssertEqual(any("takeover-origin").label, "accounts.example.com", "the top bar shows the origin")
        XCTAssertTrue(any("takeover-countdown").exists, "the countdown shows")
        let image = app.images["takeover-image"]
        XCTAssertTrue(image.waitForExistence(timeout: 15), "frames arrive")
        sleep(1)
        shot("r7-takeover-live")

        // The mock page's email field sits at x 24...366, y 236...286 of a 390 x 760 viewport.
        image.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 261.0 / 760)).tap()
        let field = app.textFields["takeover-field"]
        XCTAssertTrue(field.waitForExistence(timeout: 10), "a text field opens for the focused email field")
        XCTAssertTrue(app.secureTextFields["takeover-field"].exists == false, "email is not a secure field")
        focus(field)
        field.typeText("lukas@example.com")
        sleep(1)
        shot("r7-takeover-typing")
        // Enter on a filled email field moves the page to the password (the mock stays put when it got no text).
        field.typeText("\n")
        let secure = app.secureTextFields["takeover-field"]
        XCTAssertTrue(secure.waitForExistence(timeout: 10), "the page got the email: focus moved to the password, secure entry")
        focus(secure)
        secure.typeText("hunter22")
        sleep(1)
        shot("r7-takeover-password")

        any("takeover-done").tap()
        let reason = app.staticTexts["Done. Claude takes it from here."]
        let shown = reason.waitForExistence(timeout: 5)
        XCTAssertTrue(shown, "the end card shows the reason")
        shot("r7-takeover-done")
        XCTAssertTrue(any("takeover-done").waitForNonExistence(timeout: 10), "the takeover screen closes")
        XCTAssertFalse(banner.exists, "the used offer is gone")
    }

    func testNotNowHidesBanner() {
        app.launchArguments = ["-mock", "-screen", "takeover"]
        app.launch()
        let banner = any("takeover-banner")
        XCTAssertTrue(banner.waitForExistence(timeout: 60), "the offer banner shows")
        openSheet(banner, until: app.buttons["Not now"])
        XCTAssertTrue(app.buttons["Not now"].waitForExistence(timeout: 10), "the sheet opens")
        app.buttons["Not now"].tap()
        XCTAssertTrue(banner.waitForNonExistence(timeout: 5), "Not now hides the banner")
        // The offer is still on the Mac tab until it expires.
        app.tabBars.buttons["Mac"].tap()
        XCTAssertTrue(app.staticTexts["Sign in to example.com"].waitForExistence(timeout: 10), "the snoozed offer is listed on the Mac tab")
    }

    /// Claude in Chrome still holds the tab: the card warns, and Take over needs a second confirm (shared).
    func testSharedTabNeedsSecondConfirm() {
        app.launchArguments = ["-mock", "-screen", "takeover-shared"]
        app.launch()
        let warning = any("takeover-other-debugger")
        XCTAssertTrue(warning.waitForExistence(timeout: 60), "the sheet warns that another tool controls the tab")
        XCTAssertTrue(warning.label.contains("Another tool (Claude in Chrome) is controlling this tab and could read what you type"), "the warning text: \(warning.label)")
        sleep(1)
        shot("r7-takeover-shared-warning")
        app.buttons["Take over"].tap()
        let share = app.buttons["Share and take over"]
        XCTAssertTrue(share.waitForExistence(timeout: 10), "Take over asks a second time")
        XCTAssertFalse(any("takeover-done").exists, "nothing started before the second confirm")
        shot("r7-takeover-shared-confirm")
        share.tap()
        XCTAssertTrue(any("takeover-done").waitForExistence(timeout: 15), "the shared accept starts the takeover")
        XCTAssertTrue(app.images["takeover-image"].waitForExistence(timeout: 15), "frames arrive")
        any("takeover-done").tap()
        XCTAssertTrue(any("takeover-done").waitForNonExistence(timeout: 10), "Done closes it")
    }

    func testMacTabRows() {
        app.launchArguments = ["-mock", "-screen", "mac"]
        app.launch()
        let desktop = app.buttons["takeover-desktop"]
        XCTAssertTrue(desktop.waitForExistence(timeout: 60), "Take over Mac screen is listed")
        XCTAssertTrue(app.staticTexts["Take over Mac screen"].exists)
        XCTAssertTrue(app.staticTexts["Chrome tab takeover is ready"].exists, "the Chrome takeover is shown as ready")
        sleep(1)
        shot("r7-takeover-mac-tab")
        desktop.tap()
        // No Screens or VNC app on the simulator: the explanation shows.
        XCTAssertTrue(app.alerts["No screen sharing app"].waitForExistence(timeout: 10), "no app handles screens:// or vnc://, so it explains")
        shot("r7-takeover-desktop-help")
        app.alerts.buttons["OK"].tap()
    }

    func testMacTabSetupWithoutExtension() {
        app.launchArguments = ["-mock", "-screen", "mac-notakeover"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Takeover"].waitForExistence(timeout: 60), "the setup row shows when the bridge has no takeover")
        XCTAssertFalse(app.buttons["takeover-desktop"].exists, "no desktop row without takeover.desktop")
        app.staticTexts["Takeover"].tap()
        XCTAssertTrue(app.staticTexts["On the Mac, run pajama takeover install."].waitForExistence(timeout: 5), "the setup steps open")
        sleep(1)
        shot("r7-takeover-setup")
    }
}
