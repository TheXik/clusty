import XCTest
@testable import BridgeCore

final class RestartTests: XCTestCase {
    func testBackoffAndGiveUp() {
        var p = RestartPolicy()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        XCTAssertEqual(p.recordFailure(at: t0, ranStable: false), 2)
        XCTAssertEqual(p.recordFailure(at: t0 + 3, ranStable: false), 5)
        XCTAssertEqual(p.recordFailure(at: t0 + 9, ranStable: false), 15)
        XCTAssertEqual(p.recordFailure(at: t0 + 25, ranStable: false), 30)
        // fifth failure within 3 minutes: give up
        XCTAssertNil(p.recordFailure(at: t0 + 56, ranStable: false))
    }

    func testOldFailuresExpireAndDelayCaps() {
        var p = RestartPolicy()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        for i in 0..<4 { _ = p.recordFailure(at: t0 + Double(i) * 100, ranStable: false) }
        // only 2 failures in the last 180 s, so it keeps trying, now at 60 s
        XCTAssertEqual(p.recordFailure(at: t0 + 400, ranStable: false), 60)
        XCTAssertEqual(p.recordFailure(at: t0 + 500, ranStable: false), 60)
    }

    func testStableRunStartsOver() {
        var p = RestartPolicy()
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        _ = p.recordFailure(at: t0, ranStable: false)
        _ = p.recordFailure(at: t0 + 3, ranStable: false)
        XCTAssertEqual(p.recordFailure(at: t0 + 100, ranStable: true), 2)
        p.reset()
        XCTAssertEqual(p.failures.count, 0)
    }

    func testReasonFromNodeCrash() {
        let stderr = [
            "file:///Users/x/phone-agent/bridge/src/cli.ts:276",
            "  case \"serve\": await serve(); break;",
            "                ^",
            "",
            "Error: listen EADDRINUSE: address already in use 100.64.0.11:7878",
            "    at Server.setupListenHandle [as _listen2] (node:net:1940:16)",
            "    at listenInCluster (node:net:1997:12)",
            "  code: 'EADDRINUSE',",
            "",
            "Node.js v24.13.0",
        ]
        XCTAssertEqual(CrashReason.from(stderr: stderr), "EADDRINUSE 7878")
    }

    func testReasonPlainError() {
        XCTAssertEqual(CrashReason.from(stderr: ["Error: unexpected tailscale ip: ", "    at tailscaleSelf (x.ts:17:3)", "Node.js v24.13.0"]),
                       "unexpected tailscale ip:")
        XCTAssertEqual(CrashReason.from(stderr: ["TypeError: Cannot read properties of undefined (reading 'x')", "    at a (b.ts:1:1)"]),
                       "Cannot read properties of undefined (reading 'x')")
    }

    func testReasonBridgeErrorLineAndNothing() {
        XCTAssertEqual(CrashReason.from(stderr: ["[warn] tls client error {\"err\":\"x\"}", "[error] uncaught exception {\"err\":\"boom\"}"]),
                       "uncaught exception")
        XCTAssertNil(CrashReason.from(stderr: ["[warn] tls client error {\"err\":\"x\"}", "", "Node.js v24.13.0"]))
    }
}
