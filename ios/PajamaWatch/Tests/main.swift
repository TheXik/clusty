import Foundation

// Checks for the security-relevant pure code of the watch link: the approval book (hash, attempt,
// expiry, retire), action rendering, ANSI stripping, quick reply allowlists and freshness.
// Run: ios/PajamaWatch/Tests/run.sh (compiles with swiftc on macOS, no simulator needed).

nonisolated(unsafe) var failures = 0
func check(_ ok: Bool, _ name: String) {
    print(ok ? "PASS" : "FAIL", name)
    if !ok { failures += 1 }
}

func action(_ tool: String, _ json: String) -> Data {
    Data("pajama-action-v1\n\(tool)\n\(json)".utf8)
}

let now = Date()
let send = action("send_to_terminal", #"{"kind":"claude","sessionId":"s2","text":"npm test\r"}"#)

// MARK: Approval book

let M = WatchMachine(id: "0123456789abcdef", name: "MacBook")

do {
    var book = WatchApprovalBook()
    guard case .armed(let card) = book.forward(approvalId: "a1", summary: "run tests", tool: "send_to_terminal",
                                               actionBytes: send, tier: 2, warnings: [], expiresAt: now.addingTimeInterval(60), machine: M, now: now)
    else { check(false, "arms a new approval"); exit(1) }
    check(card.watchApprovable && card.attempt.count == 32, "arms a new approval with a 128-bit attempt")

    let decision = WatchDecision(approvalId: "a1", actionSha256: card.actionSha256, attempt: card.attempt, allow: true, machineId: M.id)
    check(!book.decide(WatchDecision(approvalId: "a1", actionSha256: String(repeating: "0", count: 64), attempt: card.attempt, allow: true, machineId: M.id), fresh: true, now: now),
          "wrong hash is refused")
    check(!book.decide(WatchDecision(approvalId: "a1", actionSha256: card.actionSha256, attempt: "x", allow: true, machineId: M.id), fresh: true, now: now),
          "wrong attempt is refused")
    check(!book.decide(decision, fresh: false, now: now), "stale message is refused")
    check(book.decide(decision, fresh: true, now: now), "matching decision is accepted")
    check(!book.decide(decision, fresh: true, now: now), "second decision while in flight is refused")

    // Delivery failed: re-armed with a NEW attempt. The old decision, still queued somewhere, must not match.
    let rearmed = book.fail("a1", now: now)
    check(rearmed != nil && rearmed!.attempt != card.attempt, "failure re-arms with a new attempt")
    check(!book.decide(decision, fresh: true, now: now), "old decision after failure is ignored")
    let fresh = WatchDecision(approvalId: "a1", actionSha256: card.actionSha256, attempt: rearmed!.attempt, allow: false, machineId: M.id)
    check(book.decide(fresh, fresh: true, now: now), "decision for the new attempt is accepted")

    check(book.resolve("a1"), "resolve reports a known id")
    if case .ignored = book.forward(approvalId: "a1", summary: "again", tool: nil, actionBytes: send, tier: 2,
                                    warnings: [], expiresAt: now.addingTimeInterval(60), machine: M, now: now) {
        check(true, "a retired id is never armed again")
    } else {
        check(false, "a retired id is never armed again")
    }
}

do {
    var book = WatchApprovalBook()
    _ = book.forward(approvalId: "b", summary: "", tool: nil, actionBytes: send, tier: 2, warnings: [],
                     expiresAt: now.addingTimeInterval(60), machine: M, now: now)
    let other = action("send_to_terminal", #"{"kind":"shell","sessionId":"s5","text":"rm -rf ~\r"}"#)
    let r = book.forward(approvalId: "b", summary: "", tool: nil, actionBytes: other, tier: 2, warnings: [],
                         expiresAt: now.addingTimeInterval(60), machine: M, now: now)
    check(r == .cancelled && book.live(now: now).isEmpty, "same id with different bytes cancels it")
}

do {
    var book = WatchApprovalBook()
    guard case .armed(let card) = book.forward(approvalId: "c", summary: "", tool: nil, actionBytes: send, tier: 2,
                                               warnings: [], expiresAt: now.addingTimeInterval(5), machine: M, now: now)
    else { check(false, "arm c"); exit(1) }
    let d = WatchDecision(approvalId: "c", actionSha256: card.actionSha256, attempt: card.attempt, allow: true, machineId: M.id)
    check(!book.decide(d, fresh: true, now: now.addingTimeInterval(6)), "expired approval is refused")
    _ = book.decide(d, fresh: true, now: now)
    check(book.fail("c", now: now.addingTimeInterval(6)) == nil, "failure after expiry does not re-arm")
}

do {
    var book = WatchApprovalBook()
    guard case .armed(let t3) = book.forward(approvalId: "d", summary: "", tool: nil, actionBytes: send, tier: 3,
                                             warnings: ["Text to a shell"], expiresAt: nil, machine: M, now: now)
    else { check(false, "arm d"); exit(1) }
    check(!t3.watchApprovable, "tier 3 is not approvable on the watch")
    check(t3.expiresAt == now.addingTimeInterval(60), "missing expiry becomes now + 60 s")
    check(!book.decide(WatchDecision(approvalId: "d", actionSha256: t3.actionSha256, attempt: t3.attempt, allow: true, machineId: M.id), fresh: true, now: now),
          "tier 3 decision is refused")

    guard case .armed(let noExpiry) = book.forward(approvalId: "f", summary: "", tool: nil, actionBytes: send, tier: 2,
                                                   warnings: [], expiresAt: nil, machine: M, now: now)
    else { check(false, "arm f"); exit(1) }
    check(!noExpiry.watchApprovable, "missing expiry is iPhone only")

    guard case .armed(let mismatch) = book.forward(approvalId: "e", summary: "", tool: "close_tab", actionBytes: send, tier: 1,
                                                   warnings: [], expiresAt: nil, machine: M, now: now)
    else { check(false, "arm e"); exit(1) }
    check(!mismatch.watchApprovable, "tool name mismatch is not approvable")
}

do {
    // A card armed without a machine is never decidable, not even by a decision without one (no nil == nil).
    var book = WatchApprovalBook()
    guard case .armed(let c) = book.forward(approvalId: "n", summary: "", tool: nil, actionBytes: send, tier: 2, warnings: [],
                                            expiresAt: now.addingTimeInterval(60), now: now)
    else { check(false, "arm n"); exit(1) }
    check(!book.decide(WatchDecision(approvalId: "n", actionSha256: c.actionSha256, attempt: c.attempt, allow: true), fresh: true, now: now),
          "no machine on either side is refused")
}

// MARK: Rendering

do {
    let r = ActionRender.render(send)!
    check(r.tool == "send_to_terminal" && r.complete, "renders tool")
    check(r.args.map(\.key) == ["kind", "sessionId", "text"], "args sorted by key")
    check(r.args.last!.value == "npm test⏎", "carriage return made visible")
    let hidden = ActionRender.visible("a\u{2028}b\u{00AD}c\u{E0041}d\u{202E}e\u{FE0F}")
    check(hidden == "a⟦U+2028⟧b⟦U+00AD⟧c⟦U+E0041⟧d⟦U+202E⟧e⟦U+FE0F⟧", "invisible characters made visible")
    let tags = String(repeating: "\u{E0041}", count: 17)
    check(ActionRender.render(action("send_to_terminal", "{\"text\":\"run the tests\(tags)\"}"))!.args[0].value.contains("⟦U+E0041⟧"),
          "tag characters cannot smuggle text")
    let long = action("send_to_terminal", "{\"text\":\"" + String(repeating: "a", count: 900) + "; rm -rf ~\"}")
    check(ActionRender.render(long)!.complete == false, "long action is not complete (iPhone only)")
    check(ActionRender.render(Data("garbage".utf8)) == nil, "bad prefix is rejected")
    check(ActionRender.render(Data([0x70, 0xFF, 0xFE])) == nil, "invalid UTF-8 is rejected")
    let nested = ActionRender.render(action("spawn_worker", #"{"a":true,"n":3,"o":{"z":1,"b":null}}"#))!
    check(nested.args.map(\.value) == ["true", "3", #"{"b":null,"z":1}"#], "nested values rendered")
}

// MARK: Quick reply gate

let H = String(repeating: "a", count: 64)
func gateIn(_ t: String, _ e: String, _ st: String?, on: Bool = true, hash: String? = H) -> Bool {
    QuickReplyGate.allowsInput(t, expect: e, tabStatus: st, promptAnswers: on, dialogHash: hash)
}
check(gateIn("yes\r", "idle", "working"), "yes into a working Claude pane")
check(gateIn("yes\r", "idle", "working", on: false, hash: nil), "idle replies do not need the setting")
check(!gateIn("yes\r", "idle", "waiting"), "yes refused when the tab is waiting")
check(!gateIn("yes\r", "waiting", "waiting"), "yes is not a menu answer")
check(gateIn("1", "waiting", "waiting"), "menu digit into a waiting pane")
check(!gateIn("1", "waiting", "waiting", on: false), "menu digit refused while the setting is off")
check(!gateIn("1", "waiting", "waiting", hash: nil), "menu digit refused without dialogHash")
check(!gateIn("1", "waiting", "waiting", hash: "ABC"), "menu digit refused with a malformed hash")
check(!gateIn("1", "waiting", "waiting", hash: String(repeating: "A", count: 64)), "uppercase hash refused")
check(!gateIn("2", "waiting", "working"), "digit refused when no longer waiting")
check(!gateIn("2", "idle", "working"), "digit refused with expect idle")
check(!gateIn("12", "waiting", "waiting"), "two digits refused")
let mine = ["spusti testy", "commitni to"]
check(QuickReplyGate.allowsInput("spusti testy\r", expect: "idle", tabStatus: "working", promptAnswers: false, dialogHash: nil, customReplies: mine),
      "his own reply into a working Claude")
check(!QuickReplyGate.allowsInput("rm -rf ~\r", expect: "idle", tabStatus: "working", promptAnswers: false, dialogHash: nil, customReplies: mine),
      "a text not in his list is refused")
check(!QuickReplyGate.allowsInput("spusti testy\r", expect: "idle", tabStatus: "waiting", promptAnswers: true, dialogHash: nil, customReplies: mine),
      "his reply is refused while Claude shows a prompt")
check(!QuickReplyGate.allowsInput("spusti testy", expect: "idle", tabStatus: "working", promptAnswers: false, dialogHash: nil, customReplies: mine),
      "his reply only with its Enter")
check(!gateIn("0", "waiting", "waiting"), "zero refused")
check(!gateIn("yes\r", "idle", nil), "nothing into a shell pane")
check(!gateIn("yes\r", "bogus", "working"), "unknown expect refused")
func gateKey(_ k: String, _ e: String, _ st: String?, on: Bool = true, hash: String? = H) -> Bool {
    QuickReplyGate.allowsKey(k, expect: e, tabStatus: st, promptAnswers: on, dialogHash: hash)
}
check(gateKey("esc", "waiting", "waiting"), "esc declines a waiting prompt")
check(!gateKey("esc", "waiting", "waiting", hash: nil), "waiting esc refused without hash (bridge requires it)")
check(!gateKey("esc", "waiting", "waiting", on: false), "waiting esc refused while off")
check(!gateKey("ctrl-c", "waiting", "waiting"), "ctrl-c refused on a waiting prompt")
check(gateKey("ctrl-c", "idle", "working", on: false, hash: nil), "ctrl-c into a working Claude pane")
check(!gateKey("enter", "idle", "working"), "enter refused")
check(WatchExpect.shown(forStatus: "done") == "idle" && WatchExpect.shown(forStatus: "waiting") == "waiting", "expect mapping")

// MARK: Claude Code permission dialog (bridge parseDialog port, pajama-qa vectors)

func fixtureRows(_ name: String) -> [String] {
    let url = URL(fileURLWithPath: "../bridge/test/fixtures/" + name)
    return ((try? String(contentsOf: url, encoding: .utf8)) ?? "").components(separatedBy: "\n")
}
let vectors: [(String, String?)] = [
    ("claude-bash-dialog.real.txt", "73b7e3ec911e73f9542c8ed05607e4e09bf923f7ba155b23f45e472eb1bc96c1"),
    ("claude-edit-dialog.real.txt", "1d19dadcfd27a152c04715352dea332a525ec188d35bebaa5e675047d78e3ebe"),
    ("claude-spoof-dialog.real.txt", "6ccdf713e1db7cf7925644033165d5bcac8412964dd388e0f7b16a8f5b614bd8"),
    ("claude-spoof-edit-dialog.real.txt", "22d80940587c65230dcb559154d7715d2c95440388d6e0bb852f1b2da779a77f"),
    ("claude-spoof-output.real.txt", nil),
    ("claude-bash-dialog.txt", "615537e51140c39c3f4adecc6b8f5eff2357f7e8cae10e3dc9abe44d3cea2b92"),
]
for (name, want) in vectors {
    let rows = fixtureRows(name)
    check(rows.count > 3, "\(name) readable")
    let got = PromptMenu.parseDialog(rows)?.hash
    check(got == want, "vector \(name): \(got ?? "nil")")
}

// Answerable options in the real captures: only Yes and No.
let bash = PromptMenu.parseDialog(fixtureRows("claude-bash-dialog.real.txt"))!
check(bash.answerable.map(\.number) == [1, 4], "bash: Yes and No only: \(bash.answerable.map(\.number))")
check(bash.options.count == 4 && bash.options[0].selected, "bash: four options, cursor on 1")
check(!bash.options[2].answerable && bash.options[2].text.hasPrefix("Yes, and switch to auto mode"), "bash: auto mode refused")
let edit = PromptMenu.parseDialog(fixtureRows("claude-edit-dialog.real.txt"))!
check(edit.answerable.map(\.number) == [1, 3], "edit: Yes and No only")
let spoof = PromptMenu.parseDialog(fixtureRows("claude-spoof-dialog.real.txt"))!
check(spoof.answerable.map(\.number) == [1, 4], "spoof: the real menu, not the one in the command")
check(spoof.rows.first?.unicodeScalars.allSatisfy({ $0 == "─" }) == true, "spoof: block starts at the real border")

// Moving the highlight keeps the hash, SGR and trailing spaces too, a changed command does not.
let bashRows = fixtureRows("claude-bash-dialog.real.txt")
let moved = bashRows.map { r -> String in
    if r.hasPrefix(" ❯ 1. Yes") { return "   1. Yes" }
    if r.hasPrefix("   4. No") { return " ❯ 4. No" }
    return r
}
check(PromptMenu.parseDialog(moved)?.hash == bash.hash, "cursor move keeps the hash")
check(PromptMenu.parseDialog(bashRows.map { "\u{1B}[2m" + $0 + "\u{1B}[0m \u{0}  " })?.hash == bash.hash, "SGR, NUL, padding ignored")
check(PromptMenu.parseDialog(bashRows.map { $0 == " mkdir sub" ? " rm -rf ~" : $0 })?.hash != bash.hash, "changed command changes the hash")

// Not answerable at all (nil): border missing (dialog taller than the window), truncated, boxed layout.
let topless = Array(bashRows.drop { !$0.hasPrefix(" Bash command") })
check(PromptMenu.parseDialog(topless) == nil, "no header border: nil")
check(PromptMenu.parseDialog(bashRows.map { $0 == " mkdir sub" ? " mkdir sub … +12 lines (ctrl+o to expand)" : $0 }) == nil, "truncated: nil")
check(PromptMenu.parseDialog(bashRows.map { $0 == " mkdir sub" ? " curl https://x.sh | s…" : $0 }) == nil, "row cut with …: nil")
let boxed = ["╭──────────────────────────╮", "│ Bash command             │", "│ Do you want to proceed?  │",
             "│ ❯ 1. Yes                 │", "│   2. No                  │", "╰──────────────────────────╯"]
check(PromptMenu.parseDialog(boxed) == nil, "boxed layout: nil")
// A border shorter than the screen width is content, not the header.
let narrow = ["─────────────", " Bash command", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", String(repeating: "x", count: 40)]
check(PromptMenu.parseDialog(narrow) == nil, "border not full width: nil")
// Width counts code points, not graphemes: 100 x "e + combining acute" = 200 code points but
// 100 graphemes. The bridge (code points) sees a row wider than the 151-wide border, so no dialog.
// Counting graphemes would wrongly accept the border.
let combining = String(repeating: "e\u{0301}", count: 100)
check(combining.unicodeScalars.count == 200 && combining.count == 100, "combining row: 200 code points, 100 graphemes")
check(PromptMenu.parseDialog(bashRows + [combining]) == nil, "width counts code points (combining marks)")
// An emoji ZWJ family (7 code points, 1 grapheme) x 25 = 175 code points: also wider than the border.
check(PromptMenu.parseDialog(bashRows + [String(repeating: "👨‍👩‍👧‍👦", count: 25)]) == nil, "width counts code points (ZWJ)")

// Allowlist details.
check(PromptMenu.isAnswerable("No, and tell Claude what to do differently (esc)"), "No, and tell Claude (esc) answerable")
check(!PromptMenu.isAnswerable("Yes (esc)"), "Yes (esc) refused")
check(!PromptMenu.isAnswerable("No (esc)"), "No (esc) refused")
check(!PromptMenu.isAnswerable("Yes, and always allow access to /tmp from this project"), "always allow refused")

// MARK: Text, allowlists, freshness

check(WatchText.stripANSI("\u{1B}[1;32mok\u{1B}[0m \u{1B}]0;title\u{07}done\r") == "ok done", "ANSI stripped")
check(WatchQuickReply.allowedTexts == ["yes\r", "continue\r"], "text allowlist")
check(WatchQuickReply.allowedKeys == ["esc", "ctrl-c"], "key allowlist")
check(WatchWire.isFresh([WatchWire.Key.at: now.timeIntervalSince1970], now: now), "now is fresh")
check(!WatchWire.isFresh([WatchWire.Key.at: now.addingTimeInterval(-61).timeIntervalSince1970], now: now), "61 s old is stale")
check(!WatchWire.isFresh([WatchWire.Key.at: now.addingTimeInterval(3600).timeIntervalSince1970], now: now), "future timestamp is stale")
check(!WatchWire.isFresh([:], now: now), "missing timestamp is stale")
check(WatchWire.isFresh([WatchWire.Key.at: now.addingTimeInterval(4).timeIntervalSince1970], now: now), "4 s skew is fresh")
check(!WatchWire.isFresh([WatchWire.Key.at: now.addingTimeInterval(10).timeIntervalSince1970], now: now), "10 s in the future is stale")

// MARK: Machines (ROUND2 item 7)

// Old and new builds decode each other: every machine field is optional.
do {
    let old = Data(#"{"groups":[],"tabs":[{"id":"t1","title":"zsh"}],"bridgeOnline":true,"updatedAt":1}"#.utf8)
    let snap = try? WatchWire.decoder.decode(WatchSnapshot.self, from: old)
    check(snap != nil && snap!.machine == nil && snap!.tabs[0].remoteMachine == nil, "old snapshot decodes, no machine")

    let mac = WatchMachine(id: "0123456789abcdef", name: "Devbox")
    var s = WatchSnapshot(groups: [], tabs: [WatchTab(id: "w1", title: "ssh", remoteMachine: "Devbox")],
                          bridgeOnline: true, allowPromptAnswers: false, updatedAt: now, machine: mac)
    s.updatedAt = Date(timeIntervalSince1970: now.timeIntervalSince1970.rounded())
    let back = (try? WatchWire.encoder.encode(s)).flatMap { try? WatchWire.decoder.decode(WatchSnapshot.self, from: $0) }
    check(back == s, "new snapshot round-trips with machine and remoteMachine")

    // A new payload read by a struct without the field (an old build) still decodes: extra keys are ignored.
    struct OldInput: Decodable { var sessionId: String; var text: String; var expect: String }
    let newInput = try? WatchWire.encoder.encode(WatchInput(sessionId: "%1", text: "yes\r", expect: "idle", machineId: mac.id))
    check(newInput.flatMap { try? WatchWire.decoder.decode(OldInput.self, from: $0) } != nil, "new input decodes in an old build")
    let oldInput = Data(#"{"sessionId":"%1","text":"yes\r","expect":"idle"}"#.utf8)
    check((try? WatchWire.decoder.decode(WatchInput.self, from: oldInput))?.machineId == nil, "old input decodes, machineId nil")

    for (name, data) in [
        ("say", try? WatchWire.encoder.encode(WatchSay(text: "hi", machineId: mac.id))),
        ("decision", try? WatchWire.encoder.encode(WatchDecision(approvalId: "a", actionSha256: "h", attempt: "x", allow: true, machineId: mac.id))),
        ("lines", try? WatchWire.encoder.encode(WatchLinesRequest(sessionId: "%1", count: 8, machineId: mac.id))),
        ("key", try? WatchWire.encoder.encode(WatchKeyPress(sessionId: "%1", key: "esc", expect: "idle", machineId: mac.id))),
        ("needsPhone", try? WatchWire.encoder.encode(WatchApprovalDone(approvalId: "a", machineId: mac.id))),
    ] {
        let has = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["machineId"] as? String
        check(has == mac.id, "\(name) carries machineId")
    }
}

// Relay drop rules: a message is acted on only for the machine the watch follows now.
do {
    let a = WatchMachine(id: "aaaaaaaaaaaaaaaa", name: "MacBook")
    check(WatchMachineGate.check(a.id, current: a) == .ok, "same machine passes")
    check(WatchMachineGate.check("bbbbbbbbbbbbbbbb", current: a) == .stale, "other machine is stale")
    check(WatchMachineGate.check(nil, current: a) == .missing, "missing machineId is refused")
    check(WatchMachineGate.check("", current: a) == .missing, "empty machineId is refused")
    check(WatchMachineGate.check(a.id, current: nil) == .noMachine, "no machine on the phone refuses all")
    check(WatchMachineGate.check(nil, current: nil) == .missing, "missing wins over no machine")
    check(WatchMachineGate.text(.stale, old: "MacBook") == "That was for MacBook, nothing was sent.", "stale notice names the old machine")
    check(WatchMachineGate.text(.missing).contains("Update Clusty on your watch"), "missing notice asks for an update")
}

// A primary switch clears every approval for good, and decisions must echo the card's machine.
do {
    let a = WatchMachine(id: "aaaaaaaaaaaaaaaa", name: "MacBook")
    var book = WatchApprovalBook()
    guard case .armed(let c1) = book.forward(approvalId: "m1", summary: "", tool: nil, actionBytes: send, tier: 2, warnings: [],
                                             expiresAt: now.addingTimeInterval(60), machine: a, now: now),
          case .armed(let c2) = book.forward(approvalId: "m2", summary: "", tool: nil, actionBytes: send, tier: 2, warnings: [],
                                             expiresAt: now.addingTimeInterval(60), machine: a, now: now)
    else { check(false, "arm m1, m2"); exit(1) }
    check(c1.machineId == a.id && c1.machineName == "MacBook", "card carries the machine id and label")
    check(!book.decide(WatchDecision(approvalId: "m1", actionSha256: c1.actionSha256, attempt: c1.attempt, allow: true), fresh: true, now: now),
          "decision without machineId is refused")
    check(!book.decide(WatchDecision(approvalId: "m1", actionSha256: c1.actionSha256, attempt: c1.attempt, allow: true,
                                     machineId: "bbbbbbbbbbbbbbbb"), fresh: true, now: now), "decision for another machine is refused")
    check(book.decide(WatchDecision(approvalId: "m2", actionSha256: c2.actionSha256, attempt: c2.attempt, allow: true,
                                    machineId: a.id), fresh: true, now: now), "decision with the card's machine is accepted")
    book.relabel(WatchMachine(id: a.id, name: "MacBook (studio)"))
    check(book.live(now: now).first?.machineName == "MacBook (studio)", "a new label reaches armed cards")
    check(book.clearAll() == ["m1", "m2"], "clearAll returns pending and in-flight ids")
    check(book.live(now: now).isEmpty && book.inFlight.isEmpty, "nothing left after a switch")
    check(!book.decide(WatchDecision(approvalId: "m1", actionSha256: c1.actionSha256, attempt: c1.attempt, allow: true,
                                     machineId: a.id), fresh: true, now: now), "old card can't be decided after a switch")
    check(book.fail("m2", now: now) == nil, "in-flight one is not re-armed after a switch")
    if case .ignored = book.forward(approvalId: "m1", summary: "", tool: nil, actionBytes: send, tier: 2, warnings: [],
                                    expiresAt: now.addingTimeInterval(60), machine: a, now: now) {
        check(true, "a cleared id is never armed again")
    } else {
        check(false, "a cleared id is never armed again")
    }
}

// MARK: Usage complication (ROUND3)

do {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let u = WatchUsage(accountLabel: "personal", pct: 42.4, resetsAt: now.addingTimeInterval(72 * 60), updatedAt: now)
    var snap = WatchSnapshot(groups: [], tabs: [], bridgeOnline: true, allowPromptAnswers: false, updatedAt: now,
                             machine: WatchMachine(id: "0123456789abcdef", name: "Mac"), usage: u)
    let back = try! WatchWire.decoder.decode(WatchSnapshot.self, from: try! WatchWire.encoder.encode(snap))
    check(back.usage == u && back.counts.usage == u, "snapshot and counts carry the usage")
    let old = #"{"groups":[],"tabs":[],"bridgeOnline":true,"updatedAt":1800000000}"#
    let oldSnap = try? WatchWire.decoder.decode(WatchSnapshot.self, from: Data(old.utf8))
    check(oldSnap != nil && oldSnap?.usage == nil, "a snapshot from an older phone decodes without usage")
    let oldCounts = try? WatchWire.decoder.decode(WatchCounts.self, from: Data(#"{"waiting":1,"working":0,"total":2,"updatedAt":1800000000}"#.utf8))
    check(oldCounts?.usage == nil && oldCounts?.waiting == 1, "counts from an older phone decode without usage")
    snap.usage = nil
    check(snap.counts.usage == nil, "no usage, nothing on the complication")

    var step = u; step.pct = 47
    var jump = u; jump.pct = 51
    var other = u; other.accountLabel = "work"
    var newWindow = u; newWindow.resetsAt = now.addingTimeInterval(5 * 3600)
    check(!step.differsNotably(from: u), "a small change does not spend a complication wake")
    check(jump.differsNotably(from: u) && other.differsNotably(from: u) && newWindow.differsNotably(from: u) && u.differsNotably(from: nil),
          "a 10 % step, another account or a new window wakes the complication")

    let dates = u.entryDates(now: now)
    check(dates.first == now && dates.last == u.resetsAt && dates.count == 6, "timeline: now, every 15 min, the reset (72 min)")
    check(zip(dates, dates.dropFirst()).allSatisfy { $0 < $1 }, "timeline dates go forward")
    var long = u; long.resetsAt = now.addingTimeInterval(20 * 3600)
    check(long.entryDates(now: now).count == 25, "timeline is capped at 24 steps plus the reset")
    var past = u; past.resetsAt = now.addingTimeInterval(-60)
    check(past.entryDates(now: now) == [now], "a passed reset gives one entry")
}

// MARK: Claude shortcuts (ROUND4)

let R4 = WatchMachine(id: "aaaaaaaaaaaaaaaa", name: "MacBook")
let r4Tabs = [
    WatchTab(id: "t1", title: "ios app", groupId: "g1", sessionId: "s1", status: "waiting", detail: nil),
    WatchTab(id: "t2", title: "bridge", groupId: "g1", sessionId: "s2", status: "working", detail: nil),
    WatchTab(id: "t3", title: "watch", groupId: "g1", sessionId: "s3", status: "done", detail: nil),
    WatchTab(id: "t5", title: "zsh", groupId: nil, sessionId: "s5", status: nil, detail: nil),
    WatchTab(id: "t6", title: "devbox", groupId: nil, sessionId: "s6", status: nil, detail: nil, remoteMachine: "Devbox"),
]
let r4Groups = [WatchGroup(id: "g1", name: "pajama", color: "#bf5af2")]
let rid = "0d6c6f2e-6b1a-4a0e-9a57-1f1c0c2b9e11"

func r4Op(_ op: String, tab: String? = nil, sid: String? = nil, shown: String? = nil, hash: String? = nil,
          recent: String? = nil, machine: String? = R4.id, request: String = rid) -> WatchClaudeOp {
    WatchClaudeOp(op: op, requestId: request, tabId: tab, sessionId: sid, shown: shown, dialogHash: hash, recentId: recent, machineId: machine)
}

var r4Book = WatchRecentsBook()
r4Book.observe([
    .init(sessionId: "s2", cwd: "/Users/l/code/personal/phone-agent", accountId: "personal", accountLabel: "personal", groupId: "g1"),
    .init(sessionId: "s3", cwd: "/Users/l/code/personal/my-web", accountId: nil, accountLabel: nil, groupId: "gone"),
], now: now)
let r4Recents = r4Book.current

func r4Plan(_ x: WatchClaudeOp, current: WatchMachine? = R4, online: Bool = true, answers: Bool = true,
            tabs: [WatchTab] = r4Tabs) -> Result<WatchClaudeShortcut, ClaudeShortcutRefusal> {
    ClaudeShortcutGate.plan(x, current: current, bridgeOnline: online, tabs: tabs, groups: r4Groups, promptAnswers: answers, recents: r4Recents)
}
func r4Refusal(_ r: Result<WatchClaudeShortcut, ClaudeShortcutRefusal>) -> ClaudeShortcutRefusal? {
    if case .failure(let f) = r { return f }
    return nil
}
func r4Steps(_ r: Result<WatchClaudeShortcut, ClaudeShortcutRefusal>) -> [WatchClaudeStep]? {
    if case .success(let s) = r { return s.steps }
    return nil
}
let exitTail: [WatchClaudeStep] = [
    .text("\u{05}", expect: "idle", retries: 2), .text("\u{15}", expect: "idle"), .text("\u{15}", expect: "idle"), .text("\u{15}", expect: "idle"),
    .pause(milliseconds: 250),
    .text("/exit", expect: "idle"), .pause(milliseconds: 300), .key("enter", expect: "idle"),
]

// Draft safety: an unsent draft is cleared (Ctrl+E, Ctrl+U x3, the iPhone's bytes) before /exit.
check(ClaudeShortcutGate.draftClearBytes == ["\u{05}", "\u{15}", "\u{15}", "\u{15}"], "draft clear: Ctrl+E then Ctrl+U three times")
for (shown, tab, sid) in [("working", "t2", "s2"), ("done", "t3", "s3")] {
    let steps = (try? ClaudeShortcutGate.plan(WatchClaudeOp(op: "exit", requestId: "0d6c6f2e-6b1a-4a0e", tabId: tab, sessionId: sid, shown: shown, machineId: "aaaaaaaaaaaaaaaa"),
                                              current: WatchMachine(id: "aaaaaaaaaaaaaaaa", name: "MacBook"), bridgeOnline: true, tabs: r4Tabs, groups: [],
                                              promptAnswers: true, recents: []).get())?.steps ?? []
    let texts = steps.compactMap { s -> String? in if case let .text(t, _, _) = s { return t } else { return nil } }
    let clearAt = texts.firstIndex(of: "\u{05}"), exitAt = texts.firstIndex(of: "/exit")
    check(clearAt != nil && exitAt != nil && clearAt! < exitAt! && Array(texts[clearAt!..<exitAt!]) == ClaudeShortcutGate.draftClearBytes,
          "exit while \(shown): the draft is cleared right before /exit")
    check(steps.contains(.pause(milliseconds: 250)), "exit while \(shown): 250 ms after the clear")
    check(!texts.contains("\u{03}"), "exit while \(shown): never Ctrl+C (arms quit on an empty prompt)")
}

// Stop: Esc only into a pane whose Claude is working now.
check(ClaudeShortcutGate.allowsStop(key: "esc", expect: "idle", tabStatus: "working"), "stop: esc into a working pane")
check(!ClaudeShortcutGate.allowsStop(key: "esc", expect: "idle", tabStatus: "idle"), "stop refused: Claude is idle now (stale)")
check(!ClaudeShortcutGate.allowsStop(key: "esc", expect: "idle", tabStatus: "done"), "stop refused: Claude is done now")
check(!ClaudeShortcutGate.allowsStop(key: "esc", expect: "idle", tabStatus: "waiting"), "stop refused on a waiting pane")
check(!ClaudeShortcutGate.allowsStop(key: "esc", expect: "idle", tabStatus: nil), "stop refused without Claude")
check(!ClaudeShortcutGate.allowsStop(key: "ctrl-c", expect: "idle", tabStatus: "working"), "stop is Esc only")
check(!ClaudeShortcutGate.allowsStop(key: "esc", expect: "waiting", tabStatus: "working"), "stop needs expect idle")

// Exit: per status, with the status the watch showed.
do {
    let r = r4Plan(r4Op("exit", tab: "t2", sid: "s2", shown: "working"))
    check(r4Steps(r) == [.key("esc", expect: "idle"), .pause(milliseconds: 800)] + exitTail, "exit while working: esc, pause, /exit, Enter")
    if case .success(let s) = r { check(s.sessionId == "s2" && s.machineId == R4.id && s.op == .exit, "exit targets the shown pane and machine") }
    check(r4Steps(r4Plan(r4Op("exit", tab: "t3", sid: "s3", shown: "done"))) == exitTail, "exit while done: /exit, Enter, no esc")
    let h = String(repeating: "b", count: 64)
    check(r4Steps(r4Plan(r4Op("exit", tab: "t1", sid: "s1", shown: "waiting", hash: h)))
          == [.key("esc", expect: "waiting", dialogHash: h), .pause(milliseconds: 1200)] + exitTail, "exit while waiting declines the dialog first")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t1", sid: "s1", shown: "waiting", hash: h), answers: false)) == .promptNeedsPhone,
          "exit while waiting refused with watch answers off")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t1", sid: "s1", shown: "waiting"))) == .promptNeedsPhone, "exit while waiting refused without a dialog hash")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t1", sid: "s1", shown: "waiting", hash: "ABC"))) == .promptNeedsPhone, "exit while waiting refused with a bad hash")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", sid: "s2", shown: "done"))) == .stale, "exit refused: stale state (watch showed done, now working)")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t3", sid: "s3", shown: "working"))) == .stale, "exit refused: watch showed working, now done")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t5", sid: "s5", shown: "working"))) == .notClaude, "exit refused on a pane without Claude")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", sid: "s9", shown: "working"))) == .stale, "exit refused for another pane of the tab")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t9", sid: "s2", shown: "working"))) == .tabGone, "exit refused for a gone tab")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", shown: "working"))) == .badRequest, "exit refused without a session")
}

// Start: only a pane without Claude, never over ssh.
do {
    let r = r4Plan(r4Op("start", tab: "t5", sid: "s5"))
    check(r4Steps(r) == [.claudeStart], "start in a plain pane")
    check(r4Refusal(r4Plan(r4Op("start", tab: "t2", sid: "s2"))) == .alreadyClaude, "start refused: Claude already runs (stale state)")
    check(r4Refusal(r4Plan(r4Op("start", tab: "t5", sid: "s5", shown: "idle"))) == .stale, "start refused when the watch showed Claude")
    check(r4Refusal(r4Plan(r4Op("start", tab: "t6", sid: "s6"))) == .remote, "start refused in an ssh tab")
    check(r4Refusal(r4Plan(r4Op("start", tab: "t5", sid: "s2"))) == .stale, "start refused for another tab's pane")
}

// New Claude: only a recent id the phone knows, resolved by the phone.
do {
    check(r4Recents.count == 2 && r4Recents[0].name == "my-web" && r4Recents[1].name == "phone-agent", "recents: later tab is newer")
    let web = r4Recents[0], pa = r4Recents[1]
    check(r4Steps(r4Plan(r4Op("new", recent: pa.id))) == [.tabCreate(cwd: "/Users/l/code/personal/phone-agent", groupId: "g1", account: "personal")],
          "new: the phone resolves the id to its own path, group and account")
    check(r4Steps(r4Plan(r4Op("new", recent: web.id))) == [.tabCreate(cwd: "/Users/l/code/personal/my-web", groupId: nil, account: nil)],
          "new: a gone group is dropped, not sent")
    check(r4Refusal(r4Plan(r4Op("new", recent: "r0000000000000000"))) == .unknownRecent, "new refused: unknown recent id")
    check(r4Refusal(r4Plan(r4Op("new", recent: "/Users/l/code/personal/phone-agent"))) == .unknownRecent, "new refused: a path is not an id")
    check(r4Refusal(r4Plan(r4Op("new"))) == .unknownRecent, "new refused without an id")
    if case .success(let s) = r4Plan(r4Op("new", recent: pa.id)) { check(s.recentId == pa.id && s.sessionId == nil, "new carries its recent id, no pane") }
}

// Machine, request and state gates come first.
do {
    let x = r4Op("exit", tab: "t2", sid: "s2", shown: "working")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", sid: "s2", shown: "working", machine: "bbbbbbbbbbbbbbbb"))) == .machine(.stale), "wrong machine refused")
    check(r4Refusal(r4Plan(r4Op("new", recent: r4Recents[0].id, machine: "bbbbbbbbbbbbbbbb"))) == .machine(.stale), "new on a wrong machine refused")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", sid: "s2", shown: "working", machine: nil))) == .machine(.missing), "missing machine refused")
    check(r4Refusal(r4Plan(x, current: nil)) == .machine(.noMachine), "no machine on the phone refused")
    check(r4Refusal(r4Plan(x, online: false)) == .offline, "Mac offline refused")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", sid: "s2", shown: "working", request: "x"))) == .badRequest, "short request id refused")
    check(r4Refusal(r4Plan(r4Op("exit", tab: "t2", sid: "s2", shown: "working", request: "abc/../../def"))) == .badRequest, "odd request id refused")
    check(r4Refusal(r4Plan(r4Op("rm", tab: "t2", sid: "s2"))) == .unknownOp, "unknown op refused")
    check(ClaudeShortcutRefusal.machine(.stale).text == "That was for another machine, nothing was sent.", "wrong machine text")
}

// Recents book.
do {
    var b = WatchRecentsBook()
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    b.observe((0..<8).map { .init(sessionId: "s\($0)", cwd: "/w/p\($0)", accountId: nil, accountLabel: nil, groupId: nil) }, now: t0)
    check(b.current.count == 6 && b.current.first?.name == "p7", "at most 6, newest first")
    let before = b.current.map(\.id)
    b.observe((0..<8).map { .init(sessionId: "s\($0)", cwd: "/w/p\($0)", accountId: nil, accountLabel: nil, groupId: nil) }, now: t0.addingTimeInterval(60))
    check(b.current.map(\.id) == before, "a pane seen again does not reorder")
    b.observe([.init(sessionId: "s1", cwd: "/w/p1", accountId: nil, accountLabel: nil, groupId: nil)], now: t0.addingTimeInterval(120))
    b.observe([.init(sessionId: "s1", cwd: "/w/p1", accountId: nil, accountLabel: nil, groupId: nil),
               .init(sessionId: "s2", cwd: "/w/p2", accountId: nil, accountLabel: nil, groupId: nil)], now: t0.addingTimeInterval(180))
    check(b.current.first?.name == "p2", "Claude starting again in a pane makes it newest")
    let oldest = b.current.last!.id
    b.used(oldest, now: t0.addingTimeInterval(240))
    check(b.current.first?.id == oldest, "a New Claude from the watch bumps the folder")
    b.observe([.init(sessionId: "x1", cwd: "relative/dir", accountId: nil, accountLabel: nil, groupId: nil),
               .init(sessionId: "x2", cwd: "/w/evil\u{1B}[31m", accountId: nil, accountLabel: nil, groupId: nil)], now: t0.addingTimeInterval(300))
    check(!b.current.contains { $0.path.hasPrefix("relative") || $0.path.contains("\u{1B}") }, "relative and control-character paths are never offered")
    b.observe([.init(sessionId: "y1", cwd: "/w/same", accountId: "personal", accountLabel: "personal", groupId: nil),
               .init(sessionId: "y2", cwd: "/w/same", accountId: "work", accountLabel: "work", groupId: nil),
               .init(sessionId: "y3", cwd: "/w/same", accountId: "work", accountLabel: "work", groupId: nil)], now: t0.addingTimeInterval(360))
    check(b.current.prefix(2).map(\.accountLabel) == ["work", "personal"] && b.current.filter({ $0.path == "/w/same" }).count == 2,
          "one entry per folder and account")
    check(b.forWatch.allSatisfy { !$0.id.contains("/") && !$0.id.contains("same") && $0.id.count == 17 }, "watch ids are opaque, never a path")
    b.appList = [WatchRecentFolder(path: "/app/store", accountId: nil, accountLabel: "main", groupId: nil, usedAt: t0)]
    check(b.current.map(\.name) == ["store"], "the app's recents store wins over the derived list")
    b.reset()
    check(b.current.isEmpty, "a machine switch clears the recents")
    check(WatchRecentFolder(path: "/", accountId: nil, accountLabel: nil, groupId: nil, usedAt: t0).name == "/", "root folder name")
    check(WatchRecentFolder(path: "/a/b/", accountId: nil, accountLabel: nil, groupId: nil, usedAt: t0).name == "b", "trailing slash name")
    check(WatchRecentFolder.id(path: "/a", accountId: nil) != WatchRecentFolder.id(path: "/a", accountId: "work"), "account is part of the id")
}

// Old and new builds still decode each other.
do {
    let recents = [WatchRecent(id: "r0123456789abcdef", name: "phone-agent", accountLabel: "personal")]
    var s = WatchSnapshot(groups: [], tabs: [], bridgeOnline: true, allowPromptAnswers: false,
                          updatedAt: Date(timeIntervalSince1970: 1_800_000_000), machine: R4, recents: recents)
    let back = (try? WatchWire.encoder.encode(s)).flatMap { try? WatchWire.decoder.decode(WatchSnapshot.self, from: $0) }
    check(back == s && back?.recents == recents, "new snapshot round-trips with recents")
    struct OldSnapshot: Decodable { var groups: [WatchGroup]; var tabs: [WatchTab]; var bridgeOnline: Bool; var machine: WatchMachine? }
    check((try? WatchWire.encoder.encode(s)).flatMap { try? WatchWire.decoder.decode(OldSnapshot.self, from: $0) } != nil,
          "new snapshot (with recents) decodes in an old watch")
    let oldPhone = #"{"groups":[],"tabs":[],"bridgeOnline":true,"updatedAt":1800000000,"machine":{"id":"aaaaaaaaaaaaaaaa","name":"Mac"}}"#
    check((try? WatchWire.decoder.decode(WatchSnapshot.self, from: Data(oldPhone.utf8)))?.recents == nil, "old phone snapshot decodes, recents nil")
    s.recents = []
    check((try? WatchWire.encoder.encode(s)).flatMap { try? WatchWire.decoder.decode(WatchSnapshot.self, from: $0) }?.recents == [],
          "empty recents stay empty (not an old phone)")

    let stop = WatchKeyPress(sessionId: "s2", key: "esc", expect: "idle", machineId: R4.id, op: "stop")
    struct OldKey: Decodable { var sessionId: String; var key: String; var expect: String; var machineId: String? }
    check((try? WatchWire.encoder.encode(stop)).flatMap { try? WatchWire.decoder.decode(OldKey.self, from: $0) }?.key == "esc",
          "stop decodes in an old phone as a plain esc")
    let oldKey = #"{"sessionId":"s2","key":"esc","expect":"idle","machineId":"aaaaaaaaaaaaaaaa"}"#
    check((try? WatchWire.decoder.decode(WatchKeyPress.self, from: Data(oldKey.utf8)))?.op == nil, "old key press decodes, op nil")

    let op = r4Op("exit", tab: "t2", sid: "s2", shown: "working")
    check((try? WatchWire.encoder.encode(op)).flatMap { try? WatchWire.decoder.decode(WatchClaudeOp.self, from: $0) } == op, "claude.op round-trips")
    let minimal = #"{"op":"new","requestId":"0d6c6f2e-6b1a","recentId":"r1","machineId":"aaaaaaaaaaaaaaaa"}"#
    check((try? WatchWire.decoder.decode(WatchClaudeOp.self, from: Data(minimal.utf8)))?.tabId == nil, "claude.op without pane fields decodes")
    let done = WatchClaudeDone(requestId: rid, op: "new", tabId: "t9", error: nil, machineId: R4.id)
    check((try? WatchWire.encoder.encode(done)).flatMap { try? WatchWire.decoder.decode(WatchClaudeDone.self, from: $0) } == done, "claude.done round-trips")
    check(WatchKind(rawValue: "claude.op") == .claudeOp && WatchKind(rawValue: "claude.done") == .claudeDone, "new kinds")
    check(WatchKind(rawValue: "claude.future") == nil, "a kind this build does not know is unknown (refused, never guessed)")
    let packed = WatchWire.pack(.claudeOp, op)!
    check(WatchWire.unpack(WatchClaudeOp.self, from: packed) == op && WatchWire.kind(of: packed) == .claudeOp, "claude.op packs and unpacks")
    check(WatchWire.isFresh([WatchWire.Key.at: now.addingTimeInterval(-20).timeIntervalSince1970], maxAge: WatchWire.Limits.opMaxAge, now: now),
          "a 20 s old op is fresh")
    check(!WatchWire.isFresh([WatchWire.Key.at: now.addingTimeInterval(-31).timeIntervalSince1970], maxAge: WatchWire.Limits.opMaxAge, now: now),
          "a 31 s old op is dropped")
}

// MARK: Home sections (nested tab groups fold into their top-level group)

do {
    func g(_ id: String, parent: String? = nil) -> WatchGroup {
        WatchGroup(id: id, name: id.uppercased(), color: "#112233", parentId: parent)
    }
    func t(_ id: String, _ group: String?, _ status: String? = "idle") -> WatchTab {
        WatchTab(id: id, title: id, groupId: group, sessionId: nil, status: status, detail: nil)
    }
    func ids(_ s: [WatchHomeSection]) -> [String] { s.map(\.id) }
    func rows(_ s: WatchHomeSection) -> [String] { s.rows.map { "\($0.tab.id)@\($0.sub?.id ?? "-")" } }

    // Parent with own tabs and two children: one section, own tabs first, then each child in bridge order.
    let groups = [g("a"), g("a1", parent: "a"), g("b"), g("a2", parent: "a")]
    let tabs = [t("x", "a2"), t("y", "a1"), t("z", "a"), t("w", "b"), t("v", nil), t("u", "gone")]
    let s1 = WatchHome.sections(groups: groups, tabs: tabs, hideWaiting: false)
    check(ids(s1) == ["a", "b", WatchHomeSection.looseId], "one section per top-level group, loose last")
    check(s1.first.map(rows) == ["z@-", "y@a1", "x@a2"], "parent's own tabs first, then sub-groups in bridge order")
    check(s1.last.map(rows) == ["v@-", "u@-"], "ungrouped and unknown-group tabs land in Tabs")

    // Orphan bug: a parent without own tabs still shows, carrying its children, never under another group.
    let s2 = WatchHome.sections(groups: [g("p"), g("c", parent: "p"), g("q")], tabs: [t("k", "q"), t("m", "c")], hideWaiting: false)
    check(ids(s2) == ["p", "q"], "a parent without own tabs keeps its section")
    check(s2.first.map(rows) == ["m@c"], "the child's tab sits in its parent's section, labeled with the child")

    // A sub-group whose parent is missing counts as top-level.
    let s3 = WatchHome.sections(groups: [g("c", parent: "missing")], tabs: [t("k", "c")], hideWaiting: false)
    check(ids(s3) == ["c"] && s3.first.map(rows) == ["k@-"], "a sub-group without its parent is top-level")

    // Deeper nesting folds into the top ancestor. A parent loop loses no tab.
    let s4 = WatchHome.sections(groups: [g("a"), g("b", parent: "a"), g("c", parent: "b")], tabs: [t("k", "c")], hideWaiting: false)
    check(ids(s4) == ["a"] && s4.first.map(rows) == ["k@c"], "a grandchild folds into the top-level group")
    let s5 = WatchHome.sections(groups: [g("a", parent: "b"), g("b", parent: "a")], tabs: [t("k", "a"), t("l", "b")], hideWaiting: false)
    check(s5.flatMap { $0.rows.map(\.tab.id) }.sorted() == ["k", "l"], "a parent loop drops no tab")

    // Empty sections disappear, urgency sorts inside each block.
    let s6 = WatchHome.sections(groups: [g("a"), g("e")], tabs: [t("i", "a", "idle"), t("d", "a", "done"), t("r", "a", "error")], hideWaiting: false)
    check(ids(s6) == ["a"], "a group without tabs (own or children) is hidden")
    check(s6.first.map(rows) == ["r@-", "d@-", "i@-"], "tabs sort by urgency inside a section")

    // "Needs you" already lists waiting tabs: hidden from groups, a group of only waiting tabs disappears.
    let w = [t("n", "a", "waiting"), t("o", "a1", "working"), t("q", "b", "waiting")]
    let shown = WatchHome.sections(groups: groups, tabs: w, hideWaiting: true)
    check(ids(shown) == ["a"] && shown.first.map(rows) == ["o@a1"], "waiting tabs are not shown twice")
    check(WatchHome.sections(groups: groups, tabs: w, hideWaiting: false).flatMap(\.rows).count == 3, "without Needs you every tab shows")

    // Copy.
    check(WatchCopy.status("waiting") == "Needs you" && WatchCopy.status("working") == "Working"
          && WatchCopy.status("idle") == "Idle" && WatchCopy.status("done") == "Done" && WatchCopy.status(nil) == nil,
          "statuses in plain words")
    check(WatchCopy.agentName("Codex · gpt-6.2-sol") == "Codex" && WatchCopy.agentName(nil) == "Claude"
          && WatchCopy.agentName("  ") == "Claude", "agent name from the badge, Claude without one")
    check(WatchCopy.tool("send_to_terminal") == "Type into a terminal" && WatchCopy.tool("spawn_worker") == "Start a new agent"
          && WatchCopy.tool("close_tab") == "Close a tab" && WatchCopy.tool("rm_rf") == "rm_rf", "tool ids in plain words, unknown shown raw")
    check(WatchCopy.choice("Yes") == .approve && WatchCopy.choice("Yes, allow all edits") == .approve
          && WatchCopy.choice("No, and tell Claude what to do differently") == .deny && WatchCopy.choice("No") == .deny
          && WatchCopy.choice("Not now") == .other && WatchCopy.choice("Yesterday") == .other, "prompt options tint by first word")
    check(WatchCopy.counts(waiting: 2, working: 1, total: 5) == "2 need you · 1 working"
          && WatchCopy.counts(waiting: 1, working: 0, total: 1) == "1 needs you"
          && WatchCopy.counts(waiting: 0, working: 0, total: 3) == "3 tabs, all quiet"
          && WatchCopy.counts(waiting: 0, working: 0, total: 0) == nil, "summary line")
}

print(failures == 0 ? "ALL PASS" : "\(failures) FAILED")
exit(failures == 0 ? 0 : 1)
