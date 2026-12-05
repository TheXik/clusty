import XCTest
@testable import BridgeCore

final class BridgeLaunchTests: XCTestCase {
    private var tmp: URL!

    override func setUpWithError() throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("bridgelaunch-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: tmp)
    }

    func testSourceAutomaticPrefersEmbedded() {
        XCTAssertEqual(BridgeLaunch.source(setting: nil, embeddedAvailable: true), .embedded)
        XCTAssertEqual(BridgeLaunch.source(setting: nil, embeddedAvailable: false), .repo)
        XCTAssertEqual(BridgeLaunch.source(setting: "", embeddedAvailable: true), .embedded)
        XCTAssertEqual(BridgeLaunch.source(setting: "repo", embeddedAvailable: true), .repo, "the developer override wins")
        XCTAssertEqual(BridgeLaunch.source(setting: "embedded", embeddedAvailable: false), .embedded)
    }

    func testEmbeddedBinaryNeedsAnExecutable() throws {
        let app = tmp.appendingPathComponent("Clusty.app")
        let macos = app.appendingPathComponent("Contents/MacOS")
        try FileManager.default.createDirectory(at: macos, withIntermediateDirectories: true)
        XCTAssertNil(BridgeLaunch.embeddedBinary(bundle: app))
        let bin = macos.appendingPathComponent("clusty")
        FileManager.default.createFile(atPath: bin.path, contents: Data("#!/bin/sh\n".utf8), attributes: [.posixPermissions: 0o644])
        XCTAssertNil(BridgeLaunch.embeddedBinary(bundle: app), "not executable")
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: bin.path)
        XCTAssertEqual(BridgeLaunch.embeddedBinary(bundle: app), bin.path)
    }

    func testEmbeddedPlanRunsServeWithoutNode() {
        let r = BridgeLaunch.plan(source: .embedded, embedded: "/Applications/Clusty.app/Contents/MacOS/clusty", repo: "/nowhere", node: nil, home: "/Users/x")
        XCTAssertEqual(r, .success(LaunchPlan(executable: "/Applications/Clusty.app/Contents/MacOS/clusty", arguments: ["serve"], workingDirectory: "/Users/x", pathPrefix: [])))
        XCTAssertEqual(BridgeLaunch.plan(source: .embedded, embedded: nil, repo: "/nowhere", node: nil), .failure(.noEmbeddedBinary))
    }

    func testPrecheck() throws {
        XCTAssertEqual(BridgeLaunch.precheck(source: .embedded, embedded: nil, repo: "/x"), .noEmbeddedBinary)
        XCTAssertNil(BridgeLaunch.precheck(source: .embedded, embedded: "/a/clusty", repo: "/x"))
        XCTAssertEqual(BridgeLaunch.precheck(source: .repo, embedded: "/a/clusty", repo: tmp.path), .noRepoBridge(cli: "\(tmp.path)/bridge/src/cli.ts"))
    }

    func testRepoPlanNeedsTheCheckoutAndNode() throws {
        let repo = tmp.path
        XCTAssertEqual(BridgeLaunch.plan(source: .repo, embedded: nil, repo: repo, node: nil), .failure(.noRepoBridge(cli: "\(repo)/bridge/src/cli.ts")))
        try FileManager.default.createDirectory(at: tmp.appendingPathComponent("bridge/src"), withIntermediateDirectories: true)
        FileManager.default.createFile(atPath: "\(repo)/bridge/src/cli.ts", contents: Data())
        XCTAssertEqual(BridgeLaunch.plan(source: .repo, embedded: nil, repo: repo, node: nil), .failure(.noNode))
        let node = NodeInfo(path: "/opt/homebrew/bin/node", loginPath: nil)
        XCTAssertEqual(BridgeLaunch.plan(source: .repo, embedded: "/x/clusty", repo: repo, node: node), .success(LaunchPlan(
            executable: "/opt/homebrew/bin/node",
            arguments: ["--disable-sigusr1", "--disable-warning=ExperimentalWarning", "\(repo)/bridge/src/cli.ts", "serve"],
            workingDirectory: "\(repo)/bridge",
            pathPrefix: ["/opt/homebrew/bin"])))
    }
}
