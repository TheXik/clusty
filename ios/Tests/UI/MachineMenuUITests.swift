import XCTest

/// Real taps on the Claudes tab with MockBridge and `-machines 2`: the Mac paired twice (an old slot
/// plus the newer one) and a distinct Devbox. The launch migration must merge the Mac into one slot,
/// the machine menu must open before and after scrolling, and rows must never repeat a machine name.
final class MachineMenuUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["-mock", "-machines", "2", "-screen", "home"]
        app.launch()
    }

    private var machineMenu: XCUIElement { app.buttons["machine-menu"] }

    /// The menu entries for a machine (the label may also carry its connection state). The title
    /// itself and the tab bar's "Mac" tab are not menu entries.
    private func menuItems(_ name: String) -> [XCUIElement] {
        let bar = app.tabBars.firstMatch.frame
        return app.buttons.matching(NSPredicate(format: "(label == %@ OR label BEGINSWITH %@) AND identifier != 'machine-menu'", name, name + ","))
            .allElementsBoundByIndex
            .filter { !bar.contains(CGPoint(x: $0.frame.midX, y: $0.frame.midY)) }
    }

    private func menuItem(_ name: String) -> XCUIElement {
        menuItems(name).first ?? app.buttons["no menu entry for \(name)"]
    }

    private func openMenu(_ step: String) {
        XCTAssertTrue(machineMenu.waitForExistence(timeout: 30), "\(step): machine menu is on screen")
        XCTAssertTrue(machineMenu.isHittable, "\(step): machine menu is hittable")
        machineMenu.tap()
        XCTAssertTrue(app.buttons["Machines and settings"].waitForExistence(timeout: 5), "\(step): the machine menu opened")
    }

    private func closeMenu() {
        print("TREEDUMP-BEGIN\n" + app.debugDescription + "\nTREEDUMP-END") // DEBUG-TEMP
        // A tap on the empty left end of the navigation bar closes the menu without choosing anything
        // (a tap lower down could land on a row and open a terminal).
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.06, dy: 0.075)).tap()
        // With the title collapsed that point is in the status bar, which takes the tap. While the menu is
        // open a tap anywhere outside it only closes it, so a lower point on the left edge is safe.
        if !app.buttons["Machines and settings"].waitForNonExistence(timeout: 2) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.04, dy: 0.5)).tap()
        }
        XCTAssertTrue(app.buttons["Machines and settings"].waitForNonExistence(timeout: 5), "menu closed")
        XCTAssertTrue(app.collectionViews.firstMatch.waitForExistence(timeout: 5), "still on the Claudes list")
    }

    private func rowLabels() -> [String] {
        app.collectionViews.firstMatch.buttons.allElementsBoundByIndex.map(\.label)
    }

    private func assertRowsHaveNoMachine(_ step: String) {
        let rows = rowLabels()
        XCTAssertFalse(rows.isEmpty, "\(step): rows are listed")
        for r in rows {
            XCTAssertFalse(r.contains("Mac ("), "\(step): no hostname suffix in a row: \(r)")
            XCTAssertFalse(r.contains("alex-mac"), "\(step): no hostname in a row: \(r)")
            XCTAssertFalse(r.contains("Devbox"), "\(step): no machine name in a row: \(r)")
            XCTAssertFalse(r.hasPrefix("Mac"), "\(step): no machine prefix in a row: \(r)")
        }
    }

    func testMachineMenuSurvivesScrollAndSwitches() {
        XCTAssertTrue(machineMenu.waitForExistence(timeout: 60), "Claudes tab loaded")
        // One slot per machine: the duplicated Mac is merged, so its label carries no suffix.
        XCTAssertTrue(machineMenu.label.hasPrefix("Machine: Mac,"), "title is plain Mac: \(machineMenu.label)")
        XCTAssertTrue(app.staticTexts["ios app"].waitForExistence(timeout: 30), "Mac rows loaded")
        assertRowsHaveNoMachine("Mac")

        openMenu("first open")
        XCTAssertTrue(menuItem("Mac").exists, "Mac listed")
        XCTAssertTrue(menuItem("Devbox").exists, "Devbox listed")
        XCTAssertEqual(menuItems("Mac").count, 1, "Mac listed exactly once")
        closeMenu()

        // Scroll down (the title collapses) and open the menu there.
        let list = app.collectionViews.firstMatch
        list.swipeUp()
        list.swipeUp()
        openMenu("collapsed title")
        closeMenu()

        // Back up (the title expands again) and open it again: the reported bug.
        list.swipeDown()
        list.swipeDown()
        list.swipeDown()
        openMenu("after scrolling back up")

        menuItem("Devbox").tap()
        let switched = NSPredicate(format: "label BEGINSWITH 'Machine: Devbox,'")
        expectation(for: switched, evaluatedWith: machineMenu)
        waitForExpectations(timeout: 10)
        XCTAssertTrue(app.staticTexts["api tests"].waitForExistence(timeout: 30), "Devbox rows loaded")
        assertRowsHaveNoMachine("Devbox")

        // And back to the Mac from the switched state.
        openMenu("after switching")
        menuItem("Mac").tap()
        expectation(for: NSPredicate(format: "label BEGINSWITH 'Machine: Mac,'"), evaluatedWith: machineMenu)
        waitForExpectations(timeout: 10)
    }
}
