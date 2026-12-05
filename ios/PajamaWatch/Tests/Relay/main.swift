import Foundation

// Relay checks (ROUND4): a gated Claude shortcut as the app sends it. Every pane write carries
// requireClaude + expect, steps run in order, the first error stops the rest, and a tab.create is
// never retried. Run: ios/PajamaWatch/Tests/run.sh.

nonisolated(unsafe) var failures = 0
func check(_ ok: Bool, _ name: String) {
    print(ok ? "PASS" : "FAIL", name)
    if !ok { failures += 1 }
}

struct FakeError: Error { var code: String? }

/// A fake bridge: records each request (type + fields as JSON) and answers from a script.
final class FakeBridge {
    var sent: [(type: String, fields: [String: Any])] = []
    var sleeps: [Int] = []
    var answers: [(String) -> Result<Data, FakeError>] = []

    func send(_ r: ClientRequest) throws -> Data {
        sent.append((r.type, r.fields))
        let a = answers.isEmpty ? { _ in .success(Data("{}".utf8)) } : answers.removeFirst()
        switch a(r.type) {
        case .success(let d): return d
        case .failure(let e): throw e
        }
    }
}

func run(_ s: WatchClaudeShortcut, _ b: FakeBridge, lastAccount: String? = nil) async -> WatchClaudeOutcome {
    await s.run(lastAccount: lastAccount, send: { try b.send($0) }, code: { ($0 as? FakeError)?.code }, sleep: { b.sleeps.append($0) })
}

let M = WatchMachine(id: "aaaaaaaaaaaaaaaa", name: "MacBook")
let tabs = [
    WatchTab(id: "t1", title: "ios app", groupId: nil, sessionId: "s1", status: "waiting", detail: nil),
    WatchTab(id: "t2", title: "bridge", groupId: "g1", sessionId: "s2", status: "working", detail: nil),
    WatchTab(id: "t5", title: "zsh", groupId: nil, sessionId: "s5", status: nil, detail: nil),
]
let H = String(repeating: "c", count: 64)
var book = WatchRecentsBook()
book.observe([.init(sessionId: "s2", cwd: "/Users/l/code/personal/phone-agent", accountId: "personal", accountLabel: "personal", groupId: "g1")], now: Date())

func plan(_ op: String, tab: String? = nil, sid: String? = nil, shown: String? = nil, hash: String? = nil, recent: String? = nil) -> WatchClaudeShortcut {
    let x = WatchClaudeOp(op: op, requestId: "0d6c6f2e-6b1a-4a0e", tabId: tab, sessionId: sid, shown: shown, dialogHash: hash, recentId: recent, machineId: M.id)
    guard case .success(let s) = ClaudeShortcutGate.plan(x, current: M, bridgeOnline: true, tabs: tabs, groups: [WatchGroup(id: "g1", name: "p", color: "#ffffff")],
                                                         promptAnswers: true, recents: book.current) else {
        print("FAIL plan \(op)"); exit(1)
    }
    return s
}

func describe(_ b: FakeBridge) -> [String] {
    b.sent.map { r in
        let keys = r.fields.keys.sorted().map { k in "\(k)=\(r.fields[k]!)" }
        return r.type + " " + keys.joined(separator: " ")
    }
}

let ok: (String) -> Result<Data, FakeError> = { _ in .success(Data("{}".utf8)) }
let changed: (String) -> Result<Data, FakeError> = { _ in .failure(FakeError(code: "E_TARGET_CHANGED")) }
let clearLines = ["\u{05}", "\u{15}", "\u{15}", "\u{15}"].map { "input expect=idle requireClaude=true sessionId=s2 text=\($0)" }

// Exit while working: esc, wait, clear the draft, wait, /exit, wait, Enter. All with requireClaude + expect idle.
do {
    let b = FakeBridge()
    let out = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), b)
    check(out.error == nil, "exit while working goes through")
    check(describe(b) == [
        "key expect=idle key=esc requireClaude=true sessionId=s2",
    ] + clearLines + [
        "input expect=idle requireClaude=true sessionId=s2 text=/exit",
        "key expect=idle key=enter requireClaude=true sessionId=s2",
    ], "exit: esc, Ctrl+E, Ctrl+U x3, /exit, enter, each with requireClaude and expect: \(describe(b))")
    check(b.sleeps == [800, 250, 300], "exit waits for Claude to stop, after the clear, then for the slash menu")
}

// Exit while waiting: Esc bound to the dialog hash first.
do {
    let b = FakeBridge()
    _ = await run(plan("exit", tab: "t1", sid: "s1", shown: "waiting", hash: H), b)
    check(describe(b).first == "key dialogHash=\(H) expect=waiting key=esc requireClaude=true sessionId=s1", "exit on a dialog: esc carries the hash")
    check(describe(b).dropFirst().allSatisfy { !$0.contains("dialogHash") }, "no dialogHash on the idle steps")
}

// The first error stops the sequence: Enter never follows a refused /exit, /exit never follows a refused clear.
do {
    let b = FakeBridge()
    b.answers = [ok, ok, ok, ok, ok, { _ in .failure(FakeError(code: "E_BAD")) }]
    let out = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), b)
    check(out.error == "E_BAD" && b.sent.count == 6 && describe(b).last?.hasSuffix("text=/exit") == true, "a refused /exit stops before Enter")
    let c = FakeBridge()
    c.answers = [ok, { _ in .failure(FakeError(code: "E_BAD")) }]
    let out2 = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), c)
    check(out2.error == "E_BAD" && c.sent.count == 2 && !describe(c).contains { $0.contains("/exit") }, "a refused draft clear stops before /exit")
}

// E_TARGET_CHANGED on the first write after Esc (Ctrl+E) is retried twice (the bridge re-checks each
// time), then gives up. Later steps are not retried.
do {
    let b = FakeBridge()
    b.answers = [ok, changed, changed]
    let out = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), b)
    check(out.error == nil && describe(b).filter { $0.hasSuffix("text=\u{05}") }.count == 3 && b.sent.last?.type == "key",
          "retry after E_TARGET_CHANGED, then the rest and Enter")
    let c = FakeBridge()
    c.answers = [ok, changed, changed, changed]
    let out2 = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), c)
    check(out2.error == "E_TARGET_CHANGED" && c.sent.count == 4 && !describe(c).contains { $0.contains("/exit") },
          "three refusals: gives up, no /exit, no Enter")
    let e = FakeBridge()
    e.answers = [ok, ok, ok, ok, ok, changed]
    let out4 = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), e)
    check(out4.error == "E_TARGET_CHANGED" && e.sent.count == 6, "a refused /exit after the clear is not retried")
    let d = FakeBridge()
    d.answers = [{ _ in .failure(FakeError(code: "E_TARGET_CHANGED")) }]
    let out3 = await run(plan("exit", tab: "t2", sid: "s2", shown: "working"), d)
    check(out3.error == "E_TARGET_CHANGED" && d.sent.count == 1, "the first esc is never retried")
}

// Start Claude: the phone's last used account on this machine.
do {
    let b = FakeBridge()
    b.answers = [{ _ in .success(Data(#"{"trusted":false}"#.utf8)) }]
    let out = await run(plan("start", tab: "t5", sid: "s5"), b, lastAccount: "work")
    check(describe(b) == ["claude.start account=work sessionId=s5"], "start: claude.start with the last account")
    check(out.trusted == false && out.sessionId == "s5", "start reports the trust prompt")
    let c = FakeBridge()
    _ = await run(plan("start", tab: "t5", sid: "s5"), c)
    check(describe(c) == ["claude.start sessionId=s5"], "start without a last account: the bridge's default")
}

// New Claude: tab.create with the phone's path, never retried.
do {
    let id = book.current[0].id
    let b = FakeBridge()
    b.answers = [{ _ in .success(Data(#"{"tabId":"t9","sessionId":"s9","trusted":true}"#.utf8)) }]
    let out = await run(plan("new", recent: id), b)
    check(describe(b) == ["tab.create account=personal claude=true cwd=/Users/l/code/personal/phone-agent groupId=g1"],
          "new: tab.create with Claude, folder, group and account, no command: \(describe(b))")
    check(out.tabId == "t9" && out.sessionId == "s9" && out.trusted == true, "new: the created tab comes back")
    let c = FakeBridge()
    c.answers = [{ _ in .failure(FakeError(code: nil)) }]
    let out2 = await run(plan("new", recent: id), c)
    check(c.sent.count == 1 && out2.error != nil && out2.tabId == nil, "new: a failed tab.create is never retried")
}

// The shortcut never builds a request outside its own pane.
do {
    var s = plan("exit", tab: "t2", sid: "s2", shown: "working")
    s.sessionId = nil
    let b = FakeBridge()
    let out = await run(s, b)
    check(b.sent.isEmpty && out.error != nil, "no pane: nothing is sent")
    let t = plan("exit", tab: "t2", sid: "s2", shown: "working")
    check(t.request(for: .key("not-a-key", expect: "idle"), lastAccount: nil) == nil, "an unknown key builds nothing")
}

print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
