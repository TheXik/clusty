import XCTest
@testable import BridgeCore

final class LogParserTests: XCTestCase {
    func testListening() {
        let p = LogParser.parse(#"[info] bridge listening {"url":"wss://macbook-air.tail0c0ffee.ts.net:7878/v1","ip":"100.64.0.11","fp":"71d7aa00bb11cc22dd33ee44ff550000"}"#)
        XCTAssertEqual(p.level, .info)
        XCTAssertEqual(p.message, "bridge listening")
        XCTAssertEqual(p.event, .listening(url: "wss://macbook-air.tail0c0ffee.ts.net:7878/v1",
                                           ip: "100.64.0.11", fp: "71d7aa00bb11cc22dd33ee44ff550000"))
        XCTAssertEqual(LogParser.shortFingerprint("71d7aa00bb11cc22dd33ee44ff550000"), "71d7aa00bb11cc22…")
    }

    func testClients() {
        let a = LogParser.parse(#"[info] client authenticated {"deviceId":"d1","node":"iphone.tail0c0ffee.ts.net","clients":1}"#)
        XCTAssertEqual(a.event, .clientAuthenticated(clients: 1))
        let d = LogParser.parse(#"[info] client disconnected {"deviceId":"d1","clients":0}"#)
        XCTAssertEqual(d.event, .clientDisconnected(clients: 0))
    }

    func testPairingAndShutdown() {
        XCTAssertEqual(LogParser.parse(#"[info] pairing waiting for confirmation on the Mac {"name":"iPhone","node":"n"}"#).event,
                       .pairingWaiting(name: "iPhone"))
        XCTAssertEqual(LogParser.parse(#"[info] device paired {"deviceId":"d","name":"iPhone","node":"n"}"#).event,
                       .devicePaired(name: "iPhone"))
        let s = LogParser.parse("[info] shutting down")
        XCTAssertEqual(s.message, "shutting down")
        XCTAssertEqual(s.event, .shuttingDown)
    }

    func testWarnAndPlain() {
        let w = LogParser.parse(#"[warn] tls client error {"from":"100.1.2.3","err":"socket hang up"}"#)
        XCTAssertEqual(w.level, .warn)
        XCTAssertEqual(w.event, .tlsClientError(err: "socket hang up"))
        let e = LogParser.parse(#"[error] something broke {"err":"x"}"#)
        XCTAssertEqual(e.level, .error)
        XCTAssertNil(e.event)
        let plain = LogParser.parse("    at BridgeServer.start (file:///x/server.ts:190:5)")
        XCTAssertEqual(plain.level, .plain)
        XCTAssertNil(plain.event)
        // A brace that is not JSON stays part of the message.
        XCTAssertEqual(LogParser.parse("[info] odd {not json").message, "odd {not json")
    }

    func testNvmCandidatesNewestFirst() throws {
        let home = NSTemporaryDirectory() + "pb-test-\(UUID().uuidString)"
        for v in ["v22.22.2", "v24.11.1", "v24.13.0", "v24.9.0"] {
            try FileManager.default.createDirectory(atPath: "\(home)/.nvm/versions/node/\(v)/bin", withIntermediateDirectories: true)
        }
        defer { try? FileManager.default.removeItem(atPath: home) }
        let c = NodeLocator.nvmCandidates(home: home).map { ($0 as NSString).pathComponents.dropLast(2).last! }
        XCTAssertEqual(c, ["v24.13.0", "v24.11.1", "v24.9.0"])
    }

    func testBridgePortOrder() throws {
        let home = NSTemporaryDirectory() + "pb-port-\(UUID().uuidString)"
        try FileManager.default.createDirectory(atPath: "\(home)/.pajama", withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: home) }
        XCTAssertEqual(PortCheck.bridgePort(env: [:], home: home), 7878)
        try #"{"port":9999}"#.write(toFile: "\(home)/.pajama/config.json", atomically: true, encoding: .utf8)
        XCTAssertEqual(PortCheck.bridgePort(env: [:], home: home), 9999)
        XCTAssertEqual(PortCheck.bridgePort(env: ["PAJAMA_PORT": "17878"], home: home), 17878)
    }

    /// Read only: binds a throwaway listener and checks that lsof sees this test process on it.
    func testPortCheckSeesListener() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        XCTAssertGreaterThanOrEqual(fd, 0)
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")
        addr.sin_port = 0
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let bound = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(fd, $0, len) == 0 && Darwin.listen(fd, 1) == 0 && getsockname(fd, $0, &len) == 0 }
        }
        XCTAssertTrue(bound)
        let port = Int(UInt16(bigEndian: addr.sin_port))
        guard case .success(let pids) = PortCheck.listeners(port: port) else { return XCTFail("lsof failed") }
        XCTAssertEqual(pids, [getpid()])
        close(fd)
        guard case .success(let after) = PortCheck.listeners(port: port) else { return XCTFail("lsof failed") }
        XCTAssertEqual(after, [])
    }
}
