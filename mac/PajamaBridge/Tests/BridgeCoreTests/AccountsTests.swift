import XCTest
@testable import BridgeCore

final class AccountsTests: XCTestCase {
    private func procArgs(argc: Int32, exec: String, args: [String], env: [String]) -> [UInt8] {
        var b = withUnsafeBytes(of: argc.littleEndian) { Array($0) }
        b += Array(exec.utf8) + [0, 0, 0, 0]
        for a in args { b += Array(a.utf8) + [0] }
        for e in env { b += Array(e.utf8) + [0] }
        b += [0, 0, 0]
        return b
    }

    func testProcArgsEnvironment() {
        let buf = procArgs(argc: 2, exec: "/Users/x/.local/share/claude/versions/2.1.328",
                           args: ["claude", "--resume"],
                           env: ["ITERM_SESSION_ID=w1t13p0:e59b21e5-1267-469c-aecf-e13b536b6dee",
                                 "CLAUDE_CONFIG_DIR=/Users/x/.claude-accounts/work",
                                 "WEIRD=a=b", "=skipped", "PATH=/usr/bin:/bin"])
        let env = ProcEnv.parseProcArgs2(buf)
        XCTAssertEqual(env?["CLAUDE_CONFIG_DIR"], "/Users/x/.claude-accounts/work")
        XCTAssertEqual(env?["WEIRD"], "a=b")
        XCTAssertEqual(env?["PATH"], "/usr/bin:/bin")
        XCTAssertNil(env?["claude"], "argv is not environment")
        XCTAssertEqual(ProcEnv.sessionUUID(fromItermSessionID: env?["ITERM_SESSION_ID"]), "E59B21E5-1267-469C-AECF-E13B536B6DEE")
        XCTAssertNil(ProcEnv.sessionUUID(fromItermSessionID: nil))
        XCTAssertNil(ProcEnv.parseProcArgs2([1, 0]))
    }

    func testOwnProcessEnvironmentReadable() {
        let env = ProcEnv.environment(pid: getpid())
        XCTAssertNotNil(env)
        XCTAssertEqual(env?["HOME"], ProcessInfo.processInfo.environment["HOME"])
    }

    func testOAuthReadsOnlyAccountBlock() throws {
        let json = #"{"oauthAccount":{"accountUuid":"u-1","emailAddress":"lukas@example.com","billingType":"stripe_subscription","organizationType":"claude_max","seatTier":null},"projects":{"x":{}},"primaryApiKey":"never-used"}"#
        let a = try XCTUnwrap(OAuthAccount.parse(claudeJSON: Data(json.utf8)))
        XCTAssertEqual(a.emailAddress, "lukas@example.com")
        XCTAssertEqual(a.plan, "Max")
        XCTAssertNil(OAuthAccount(billingType: "stripe_subscription").plan)
        XCTAssertEqual(OAuthAccount(organizationType: "claude_max", organizationRateLimitTier: "default_claude_max_5x").plan, "Max 5x")
        XCTAssertEqual(OAuthAccount(organizationType: "claude_pro", userRateLimitTier: "default_claude_max_20x").plan, "Max 20x")
        XCTAssertEqual(OAuthAccount(organizationType: "claude_pro").plan, "Pro")
        XCTAssertNil(OAuthAccount.parse(claudeJSON: Data(#"{"projects":{}}"#.utf8)))
    }

    func testLabelChoice() {
        let home = "/Users/x"
        let reg = AccountRegistry.parse(Data(#"{"accounts":[{"id":"work","label":"work","dir":"/Users/x/.claude-accounts/work","createdAt":""}]}"#.utf8))
        XCTAssertEqual(reg, [RegistryEntry(id: "work", label: "work", dir: "/Users/x/.claude-accounts/work")])
        // A bare array with configDir is accepted too.
        XCTAssertEqual(AccountRegistry.parse(Data(#"[{"id":"p","label":"personal","configDir":"/a/b/"}]"#.utf8)),
                       [RegistryEntry(id: "p", label: "personal", dir: "/a/b")])
        XCTAssertEqual(AccountRegistry.parse(Data("not json".utf8)), [])

        let personal = OAuthAccount(accountUuid: "u-1", emailAddress: "lukas@example.com")
        let work = OAuthAccount(accountUuid: "u-2", emailAddress: "lh@corp.example")

        // Registered folder: registry label and id (the usage file name).
        let w = AccountResolver.resolve(configDir: "/Users/x/.claude-accounts/work/", oauth: work, registry: reg, home: home)
        XCTAssertEqual(w.label, "work")
        XCTAssertEqual(w.id, "work")
        XCTAssertEqual(w.email, "lh@corp.example")
        // Default ~/.claude, not in the registry: the email before @, usage id "main".
        let m = AccountResolver.resolve(configDir: nil, oauth: personal, registry: reg, home: home)
        XCTAssertEqual(m.label, "lukas")
        XCTAssertEqual(m.id, "main")
        XCTAssertEqual(AccountResolver.resolve(configDir: "/Users/x/.claude", oauth: personal, registry: reg, home: home).id, "main")
        // Unregistered folder without an account file: "unknown", no usage id.
        let u = AccountResolver.resolve(configDir: "/tmp/other", oauth: nil, registry: reg, home: home)
        XCTAssertNil(u.id)
        XCTAssertEqual(u.label, "unknown")
        // Colours are stable per account and differ between these two.
        XCTAssertEqual(m.hue, AccountResolver.resolve(configDir: nil, oauth: personal, registry: [], home: home).hue)
        XCTAssertNotEqual(m.hue, w.hue)

        XCTAssertEqual(AccountResolver.claudeJSONPath(configDir: nil, home: home), "/Users/x/.claude.json")
        XCTAssertEqual(AccountResolver.claudeJSONPath(configDir: "/Users/x/.claude-accounts/work", home: home),
                       "/Users/x/.claude-accounts/work/.claude.json")
    }

    func testUsageParsing() throws {
        // 14:10 UTC on 2026-11-25
        let resets = 1_795_615_800.0
        let json = #"{"rate_limits":{"five_hour":{"used_percentage":41.6,"resets_at":\#(Int(resets))},"seven_day":{"used_percentage":18}},"model":"x","ts":1795600000000}"#
        let u = try XCTUnwrap(UsageSnapshot.parse(Data(json.utf8)))
        XCTAssertEqual(u.fiveHour?.pct, 41.6)
        XCTAssertEqual(u.fiveHour?.resetsAt, Date(timeIntervalSince1970: resets))
        XCTAssertNil(u.sevenDay?.resetsAt)
        XCTAssertEqual(u.updatedAt, Date(timeIntervalSince1970: 1_795_600_000))
        XCTAssertEqual(u.line(timeZone: TimeZone(identifier: "UTC")!), "5h 42% · resets 14:10 · 7d 18%")
        XCTAssertNil(UsageSnapshot.parse(Data(#"{"rate_limits":{},"ts":1}"#.utf8)))
        XCTAssertNil(UsageSnapshot.parse(Data(#"{"rate_limits":{"five_hour":{"used_percentage":"x"}}}"#.utf8)))
        XCTAssertNil(UsageSnapshot.load(pajamaHome: "/tmp", id: "../etc"))
    }
}
