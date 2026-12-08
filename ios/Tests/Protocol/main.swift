import CryptoKit
import Foundation

// Wire compatibility of the app's pairing and signing code with the bridge.
// 1. Recomputes the PLAN test vector (pair MAC, SAS) with the app's PairingOffer.
// 2. Prints a JSON case built with software keys: the encoded `pair` request, the SAS, and the auth,
//    approval and mac.challenge messages plus their signatures. verify.ts checks every one of them
//    with the bridge's own functions (bridge/src/server/auth.ts).
// Run: ios/Tests/Protocol/run.sh

nonisolated(unsafe) var failures = 0
func check(_ ok: Bool, _ name: String) {
    FileHandle.standardError.write(Data("\(ok ? "PASS" : "FAIL") \(name)\n".utf8))
    if !ok { failures += 1 }
}

func offer(fp: String, secret: Data) -> PairingOffer {
    let exp = Int(Date().timeIntervalSince1970) + 120
    let url = "pajama://pair?h=mac.tail0000.ts.net&ip=100.100.1.2&p=7878&fp=\(fp)&s=\(secret.base64URLString)&exp=\(exp)"
    return try! PairingOffer(string: url)
}

// MARK: PLAN test vector

do {
    let fp = String(repeating: "ab", count: 32)
    let secret = Data(repeating: 3, count: 32)
    let keys = PairKeys(pubkey: Data([4] + [UInt8](repeating: 1, count: 64)),
                        approval: Data([4] + [UInt8](repeating: 2, count: 64)),
                        watch: Data([4] + [UInt8](repeating: 4, count: 64)))
    check(secret.base64URLString == String(repeating: "AwMD", count: 10) + "AwM", "secret encodes as the PLAN s string")
    let o = offer(fp: fp, secret: secret)
    check(o.secret == secret, "QR s decodes back to the 32 secret bytes")
    check(o.mac(keys) == "UPzOrsMfWUb5+3hs03yuOhIEGk+0rFxZaUu84JWz6P4=", "pair mac matches the PLAN vector")
    check(o.sas(keys) == "778606", "SAS matches the PLAN vector (778 606)")
}

// MARK: Signature inputs (fixed strings, same as the bridge's authMessage / approveMessage / macMessage)

let fp = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
let nonce = "n0nce-_AZaz09"
let deviceId = "dev-1234"
let approvalId = "appr-5678"
let actionBytes = Data("pajama-action-v1\nsend_to_terminal\n{\"key\":\"enter\",\"text\":\"héllo ✓\"}".utf8)
let challengeId = "ch-9"
let macNonce = "mn-0"

check(WireMessage.auth(nonce: "N", fingerprint: "F", deviceId: "D") == "pajama-auth-v1|N|F|D", "auth message layout")
check(WireMessage.mac(challengeId: "C", nonce: "N", action: "screenshot") == "pajama-mac-v1|C|N|screenshot", "mac message layout")
check(WireMessage.approve(approvalId: "A", actionBytes: Data("x".utf8), allow: false)
      == "pajama-approve-v1|A|2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881|false", "approve message layout")
check(ApprovalSigner.message(approvalId: "A", actionBytes: Data(), allow: true).hasSuffix("|true"), "ApprovalSigner uses true/false literally")

// MARK: Watch quick reply rule (phone side)

do {
    let h = String(repeating: "ab", count: 32)
    func fields(_ r: WatchQuickReplyRequest, _ on: Bool) -> [String: Any]? {
        guard case let .success(req) = QuickReplyRule.request(r, promptAnswers: on),
              let d = try? req.encoded(id: "q") else { return nil }
        return try? JSONSerialization.jsonObject(with: d) as? [String: Any]
    }
    func code(_ r: WatchQuickReplyRequest, _ on: Bool) -> String? {
        if case let .failure(f) = QuickReplyRule.request(r, promptAnswers: on) { return f.code }
        return nil
    }
    let idle = fields(.init(sessionId: "s", action: .text("yes\r"), expect: "idle", dialogHash: h, machineId: "m"), false)
    check(idle?["t"] as? String == "input" && idle?["requireClaude"] as? Bool == true && idle?["expect"] as? String == "idle"
          && idle?["dialogHash"] == nil, "idle text: requireClaude + expect, dialogHash dropped")
    check(code(.init(sessionId: "s", action: .text("1"), expect: "waiting", dialogHash: h, machineId: "m"), false) == "E_PROMPT_ANSWERS_OFF",
          "waiting reply refused while the setting is off")
    check(code(.init(sessionId: "s", action: .key("esc"), expect: "waiting", dialogHash: nil, machineId: "m"), false) == "E_PROMPT_ANSWERS_OFF",
          "waiting esc refused while the setting is off")
    let digit = fields(.init(sessionId: "s", action: .text("1"), expect: "waiting", dialogHash: h, machineId: "m"), true)
    check(digit?["expect"] as? String == "waiting" && digit?["dialogHash"] as? String == h, "menu digit carries expect + dialogHash")
    check(code(.init(sessionId: "s", action: .text("1"), expect: "waiting", dialogHash: nil, machineId: "m"), true) == "E_DIALOG_HASH_REQUIRED",
          "menu digit without dialogHash refused")
    check(code(.init(sessionId: "s", action: .text("1"), expect: "waiting", dialogHash: h.uppercased(), machineId: "m"), true) == "E_DIALOG_HASH",
          "uppercase or malformed dialogHash refused")
    check(code(.init(sessionId: "s", action: .key("esc"), expect: "waiting", dialogHash: nil, machineId: "m"), true) == "E_DIALOG_HASH_REQUIRED",
          "waiting esc without dialogHash refused (every waiting action needs it)")
    check(code(.init(sessionId: "s", action: .key("esc"), expect: "waiting", dialogHash: "xyz", machineId: "m"), true) == "E_DIALOG_HASH",
          "waiting esc with malformed dialogHash refused")
    let esc = fields(.init(sessionId: "s", action: .key("esc"), expect: "waiting", dialogHash: h, machineId: "m"), true)
    check(esc?["t"] as? String == "key" && esc?["key"] as? String == "esc" && esc?["expect"] as? String == "waiting"
          && esc?["dialogHash"] as? String == h, "waiting esc carries expect + dialogHash")
    let idleEsc = fields(.init(sessionId: "s", action: .key("esc"), expect: "idle", dialogHash: nil, machineId: "m"), false)
    check(idleEsc?["key"] as? String == "esc" && idleEsc?["dialogHash"] == nil, "idle esc needs no dialogHash")
    check(code(.init(sessionId: "s", action: .text("yes\r"), expect: "", dialogHash: nil, machineId: "m"), true) == "E_EXPECT_REQUIRED",
          "no expect, nothing sent")
    check(code(.init(sessionId: "s", action: .key("enter!"), expect: "idle", dialogHash: nil, machineId: "m"), true) == "E_BAD_KEY", "unknown key refused")
}

// MARK: Notification Yes and the watch policy (security audit findings 1 and 2)

do {
    let h = String(repeating: "cd", count: 32)
    func obj(_ r: ClientRequest) -> [String: Any]? {
        guard let d = try? r.encoded(id: "p") else { return nil }
        return try? JSONSerialization.jsonObject(with: d) as? [String: Any]
    }
    // The alerted hash and tool come from the push; junk is dropped.
    let ref = PushRef.from(userInfo: ["pajama": ["machineId": "5318aec52581d563", "sessionId": "s1", "tool": "Read", "promptHash": h]])
    check(ref?.promptHash == h && ref?.tool == "Read", "push ref keeps the alerted prompt hash and tool")
    let junk = PushRef.from(userInfo: ["pajama": ["machineId": "5318aec52581d563", "sessionId": "s1", "tool": "Bash; rm", "promptHash": h.uppercased()]])
    check(junk?.promptHash == nil && junk?.tool == nil, "push ref drops a malformed hash and tool")
    // Yes only with the alerted hash, and only for a read-only tool when one is named.
    check(PromptAnswerRule.mayAnswerYes(ref!), "notification Yes allowed: read-only tool with the alerted hash")
    var bash = ref!; bash.tool = "Bash"
    check(!PromptAnswerRule.mayAnswerYes(bash), "notification Yes refused for Bash even with a hash")
    var noHash = ref!; noHash.promptHash = nil
    check(!PromptAnswerRule.mayAnswerYes(noHash), "notification Yes refused without the alerted hash (older bridge)")
    var direct = ref!; direct.tool = nil
    check(PromptAnswerRule.mayAnswerYes(direct) && PromptAnswerRule.alertedHash(direct) == h,
          "direct push: Yes bound to the pushed hash, the bridge checks the tool")
    // The answer carries the pushed hash and via push.
    let yes = obj(.input(sessionId: "s1", text: "1", requireClaude: true, expect: "waiting", dialogHash: h, via: "push"))
    check(yes?["t"] as? String == "input" && yes?["dialogHash"] as? String == h && yes?["via"] as? String == "push"
          && yes?["expect"] as? String == "waiting" && yes?["requireClaude"] as? Bool == true, "notification Yes frame: pushed hash, via push")
    let no = obj(.key(sessionId: "s1", key: .esc, requireClaude: true, expect: "waiting", dialogHash: h, via: "push"))
    check(no?["key"] as? String == "esc" && no?["via"] as? String == "push", "notification No frame: esc, via push")
    check(obj(.input(sessionId: "s1", text: "x"))?["via"] == nil, "plain input has no via")
    // push.register: a direct machine's seal pair goes along with kind "alert" only (docs/attention.md section 3).
    let seal = PushSeal(key: String(repeating: "A", count: 43), room: String(repeating: "B", count: 22))
    let reg = obj(.pushRegister(token: "t1", kind: "alert", seal: seal))
    let regSeal = reg?["seal"] as? [String: Any]
    check(reg?["t"] as? String == "push.register" && reg?["token"] as? String == "t1" && reg?["kind"] as? String == "alert"
          && regSeal?["key"] as? String == seal.key && regSeal?["room"] as? String == seal.room, "push.register alert carries the seal")
    check(obj(.pushRegister(token: "t1", kind: "liveactivity", seal: seal))?["seal"] == nil, "push.register liveactivity never carries a seal")
    check(obj(.pushRegister(token: "t1", kind: "alert"))?["seal"] == nil, "push.register without a seal has none")
    // watch.policy.set: presets cleaned, no "\r", capped; the setting goes along.
    let pol = obj(WatchPolicyRule.request(presets: ["continue", "run the tests", "continue", "  ", "a\u{202e}b", String(repeating: "x", count: 80)], promptAnswers: true))
    let presets = pol?["presets"] as? [String]
    check(pol?["t"] as? String == "watch.policy.set" && pol?["promptAnswers"] as? Bool == true, "watch.policy.set frame")
    check(presets?.first == "continue" && presets?[1] == "run the tests" && presets?.count == 3
          && presets?.contains("a\u{202e}b") == false && presets?.last?.count == 60 && presets?.allSatisfy({ !$0.contains("\r") }) == true,
          "watch presets: deduped, bidi entry dropped, at most 60 characters, no Enter")
    let off = obj(WatchPolicyRule.request(presets: [], promptAnswers: false))
    check((off?["presets"] as? [String])?.isEmpty == true && off?["promptAnswers"] as? Bool == false, "empty preset list registers too")
}

// MARK: Start Claude (ROUND2 item 1): tab.create claude flag and claude.start

func frame(_ r: ClientRequest, id: String) -> [String: Any]? {
    guard let d = try? r.encoded(id: id) else { return nil }
    return try? JSONSerialization.jsonObject(with: d) as? [String: Any]
}

let tabCreateClaude = frame(.tabCreate(groupId: "g1", cwd: "/Users/x/code/app", command: nil, profile: nil, claude: true), id: "tc")
check(ClientRequest.tabCreate(groupId: nil, cwd: nil, command: nil, profile: nil, claude: true).timeout == 60
      && ClientRequest.tabCreate(groupId: nil, cwd: nil, command: "ls", profile: nil, claude: false).timeout == 15,
      "Y7: tab.create with claude waits 60 s (bridge needs 3 to 20 s plus tab startup), plain tab.create 15 s")
check(tabCreateClaude?["t"] as? String == "tab.create" && tabCreateClaude?["id"] as? String == "tc"
      && tabCreateClaude?["claude"] as? Bool == true && tabCreateClaude?["groupId"] as? String == "g1"
      && tabCreateClaude?["cwd"] as? String == "/Users/x/code/app" && tabCreateClaude?["command"] == nil,
      "tab.create with claude sends claude: true and no command")
let tabCreatePlain = frame(.tabCreate(groupId: nil, cwd: nil, command: "ls", profile: nil), id: "tp")
check(tabCreatePlain?["claude"] == nil && tabCreatePlain?["groupId"] == nil && tabCreatePlain?["cwd"] == nil
      && tabCreatePlain?["command"] as? String == "ls" && tabCreatePlain?.count == 3,
      "plain tab.create omits claude, groupId and cwd")
let tabCreateBare = frame(.tabCreate(groupId: nil, cwd: nil, command: nil, profile: nil, claude: false), id: "tb")
check(tabCreateBare.map { Set($0.keys) } == ["t", "id"], "bare tab.create is just t and id (ungrouped, first window)")
check(ClientRequest.tabCreate(groupId: nil, cwd: nil, command: nil, profile: nil, claude: true).timeout >= 15
      && ClientRequest.claudeStart(sessionId: "s").timeout >= 15, "claude requests wait at least 15 s")

let claudeStart = frame(.claudeStart(sessionId: "sess-1"), id: "cs")
check(claudeStart.map { Set($0.keys) } == ["t", "id", "sessionId"] && claudeStart?["t"] as? String == "claude.start"
      && claudeStart?["sessionId"] as? String == "sess-1", "claude.start is {t, id, sessionId}")

do {
    let r = try JSONDecoder().decode(TabCreateReply.self, from: Data(#"{"t":"ok","id":"tc","tabId":"T","sessionId":"S","trusted":false,"cwd":"/Users/x"}"#.utf8))
    check(r.tabId == "T" && r.sessionId == "S" && r.trusted == false && r.cwd == "/Users/x", "tab.create reply carries trusted and cwd")
    let plain = try JSONDecoder().decode(TabCreateReply.self, from: Data(#"{"t":"ok","id":"tp","tabId":"T","sessionId":"S"}"#.utf8))
    check(plain.trusted == nil, "plain tab.create reply decodes without trusted")
    let cs = try JSONDecoder().decode(ClaudeStartReply.self, from: Data(#"{"t":"ok","id":"cs","trusted":true,"cwd":"/Users/x/code/app"}"#.utf8))
    check(cs.trusted == true && cs.cwd == "/Users/x/code/app", "claude.start reply decodes trusted and cwd")
} catch {
    check(false, "reply decode threw \(error)")
}
for code in ["E_ALREADY_CLAUDE", "E_NOT_SHELL"] {
    let ev = try ServerEvent.decode(Data(#"{"t":"err","id":"cs","error":"refused","code":"\#(code)"}"#.utf8))
    if case let .err(id, msg, c) = ev {
        check(id == "cs" && msg == "refused" && c == code, "claude.start err keeps code \(code)")
    } else {
        check(false, "claude.start err decodes as err (\(code))")
    }
}

// MARK: Approval sheet shows the signed hand-off label (task)

do {
    func signed(_ tool: String, _ args: String) -> (tool: String, args: [String: Any])? {
        let bytes = "pajama-action-v1\n\(tool)\n\(args)"
        return AgentApproval(approvalId: "a", tool: tool, summary: "s", actionBytesB64: Data(bytes.utf8).base64EncodedString()).signedAction
    }
    let send = signed("send_to_terminal", #"{"job":"claude","key":"enter","kind":"claude","sessionId":"S","tabId":"T","task":"Run the iOS build","text":"go"}"#)
    check(send.flatMap { SignedArgs.task(tool: $0.tool, args: $0.args) } == "Run the iOS build", "send_to_terminal task is read from the signed bytes")
    let spawn = signed("spawn_worker", #"{"cwd":"/Users/x/code/app","group":"G","prompt":"p","task":"Write the tests","title":"w"}"#)
    check(spawn.flatMap { SignedArgs.task(tool: $0.tool, args: $0.args) } == "Write the tests", "spawn_worker task is read from the signed bytes")
    let noTask = signed("send_to_terminal", #"{"key":"esc","sessionId":"S","text":""}"#)
    check(noTask.flatMap { SignedArgs.task(tool: $0.tool, args: $0.args) } == nil, "no task field, nothing extra shown")
    let odd = signed("spawn_worker", #"{"cwd":"/c","group":"G","prompt":"p","task":42,"title":"w"}"#)
    check(odd.flatMap { SignedArgs.task(tool: $0.tool, args: $0.args) } == "42", "a non-string task is still shown")
    check(SignedArgs.task(tool: "close_tab", args: ["task": "x"]) == nil, "close_tab has no task row")
}

// MARK: Yap Lord thread: agent.history, agent.item, agent.say, agent.reset, agent.active

let historyLatest = frame(.agentHistory(before: nil, limit: 100), id: "h1")
check(historyLatest.map { Set($0.keys) } == ["t", "id", "limit"] && historyLatest?["t"] as? String == "agent.history"
      && historyLatest?["limit"] as? Int == 100, "agent.history newest page is {t, id, limit}")
let historyOlder = frame(.agentHistory(before: 41, limit: 500), id: "h2")
check(historyOlder?["before"] as? Int == 41 && historyOlder?["limit"] as? Int == 200, "agent.history older page sends before, limit clamped to 200")
let historyBare = frame(.agentHistory(before: nil, limit: nil), id: "h3")
check(historyBare.map { Set($0.keys) } == ["t", "id"], "agent.history without arguments is just t and id")
let agentActive = frame(.agentActive, id: "aa")
check(agentActive.map { Set($0.keys) } == ["t", "id"] && agentActive?["t"] as? String == "agent.active", "agent.active is {t, id}")
let agentReset = frame(.agentReset, id: "ar")
check(agentReset.map { Set($0.keys) } == ["t", "id"] && agentReset?["t"] as? String == "agent.reset", "agent.reset is {t, id}")
let agentSay = frame(.agentSay(text: "build it", source: "phone"), id: "as")
check(agentSay.map { Set($0.keys) } == ["t", "id", "text", "source"] && agentSay?["source"] as? String == "phone", "agent.say is {t, id, text, source}")
let talkSay = frame(.agentSay(text: "build it", source: "phone-talk"), id: "at")
check(talkSay?["source"] as? String == "phone-talk", "Y1: talk mode sends agent.say with source phone-talk (the bridge's gate never treats it as dictation)")

var threadFixture: [String: Any] = [:]
if CommandLine.arguments.count > 2, let data = FileManager.default.contents(atPath: CommandLine.arguments[2]),
   let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
    threadFixture = obj
} else {
    check(false, "thread fixture missing")
}
func fixture(_ key: String) -> Data { (try? JSONSerialization.data(withJSONObject: threadFixture[key] ?? [:])) ?? Data() }
let fixtureThreadId = threadFixture["threadId"] as? String ?? "?"

do {
    let h = try JSONDecoder().decode(AgentHistoryReply.self, from: fixture("history"))
    check(h.threadId == fixtureThreadId && !h.more && h.items.map(\.seq) == Array(1...7), "history reply: threadId, more, items oldest first")
    let kinds = h.items.prefix(4).map(\.kind)
    check(kinds == [.user, .agent, .handoff, .note], "history decodes all four item kinds")
    let u = h.items[0], a = h.items[1], c = h.items[2], n = h.items[3]
    check(u.text == "build the ios app" && u.source == "watch" && u.at == 1_700_000_002_000, "user item {text, source, at}")
    check(a.text == "On it. Sending it to the ios tab.", "agent item text is the latest (grown in place)")
    check(c.handoffId == "h-1" && c.task == "Build the iOS app" && c.tabId == "tab-1" && c.sessionId == "sess-1"
          && c.handoffStatus == .done && c.summary == "Claude is idle: build succeeded." && c.terminalDerived == true
          && c.updatedAt == 1_700_000_010_000, "handoff item, latest state, terminalDerived summary")
    check(n.text == "I lost the earlier context of this thread.", "note item text")
    let older = try JSONDecoder().decode(AgentHistoryReply.self, from: fixture("older"))
    check(older.items.map(\.seq) == [2, 3] && older.more, "older page (before 4, limit 2) is seqs 2 and 3, more")

    guard case let .agentItem(e) = try ServerEvent.decode(fixture("itemHandoffDone")) else { throw CocoaError(.coderReadCorrupt) }
    check(e.threadId == fixtureThreadId && e.item.seq == 3 && e.item.handoffStatus == .done, "agent.item decodes {threadId, item}")
    guard case let .agentMsg(m) = try ServerEvent.decode(fixture("msg")) else { throw CocoaError(.coderReadCorrupt) }
    check(m.seq == 2 && m.speak == true, "agent.msg carries seq")
    let bad = try ServerEvent.decode(Data(#"{"t":"agent.item","threadId":"x","item":{"kind":"user"}}"#.utf8))
    if case .unknown = bad { check(true, "malformed agent.item is dropped, not a socket error") } else { check(false, "malformed agent.item is dropped") }
    let future = try ServerEvent.decode(Data(#"{"t":"agent.item","threadId":"x","item":{"seq":9,"at":1,"kind":"poll","status":7}}"#.utf8))
    if case let .agentItem(f) = future { check(f.item.kind == .other("poll") && f.item.status == nil, "unknown kind and bad field types still decode") }
    else { check(false, "unknown kind decodes") }

    // Merge rules
    var y = YapThread()
    y.beginLoad()
    let early = try JSONDecoder().decode(AgentItemEvent.self, from: fixture("itemUser"))
    check(y.apply(early) == .ignored, "item before the first history is buffered, not shown")
    check(y.applyLatest(h) == .applied && y.items.count == 7 && y.loaded, "newest page fills the cache, buffered item merged by seq")
    let grown = ThreadItem(seq: 2, at: 1, kind: .agent, text: "On it. Sending it. Done soon.")
    check(y.apply(AgentItemEvent(threadId: fixtureThreadId, item: grown)) == .applied && y.items.count == 7
          && y.items[1].text == "On it. Sending it. Done soon.", "agent.item with a known seq updates in place")
    var stale = c
    stale.status = "working"; stale.updatedAt = 1_699_999_999_000
    y.apply(AgentItemEvent(threadId: fixtureThreadId, item: stale))
    check(y.items[2].handoffStatus == .done, "a hand-off never moves back to an older updatedAt")
    let new8 = ThreadItem(seq: 8, at: 2, kind: .user, text: "next", source: "phone")
    check(y.apply(AgentItemEvent(threadId: fixtureThreadId, item: new8)) == .applied && y.items.last?.seq == 8, "a new seq appends")
    check(y.apply(AgentItemEvent(threadId: "other-thread", item: new8)) == .refetch && y.items.isEmpty && !y.loaded,
          "a new threadId drops the cache and asks for a refetch")

    var p = YapThread()
    p.beginLoad()
    _ = p.applyLatest(AgentHistoryReply(threadId: "T", items: Array(h.items.suffix(3)), more: true))
    check(p.more && p.oldestSeq == 5, "partial newest page keeps more")
    check(p.applyOlder(AgentHistoryReply(threadId: "T", items: Array(h.items[1...3]), more: true)) == .applied
          && p.items.map(\.seq) == [2, 3, 4, 5, 6, 7] && p.more, "older page prepends in seq order")
    check(p.applyOlder(AgentHistoryReply(threadId: "U", items: [], more: false)) == .refetch && !p.loaded, "older page from another thread refetches")

    var g = YapThread()
    g.beginLoad()
    _ = g.applyLatest(AgentHistoryReply(threadId: "T", items: Array(h.items.prefix(2)), more: false))
    g.beginLoad()
    _ = g.applyLatest(AgentHistoryReply(threadId: "T", items: Array(h.items.suffix(2)), more: true))
    check(g.items.map(\.seq) == [6, 7] && g.more, "reconnect page with a gap replaces the cache")
    g.beginLoad()
    _ = g.apply(AgentItemEvent(threadId: "NEW", item: new8))
    check(g.applyLatest(AgentHistoryReply(threadId: "T", items: Array(h.items.suffix(2)), more: true)) == .refetch,
          "an item from a newer thread during the load triggers a refetch")
} catch {
    check(false, "thread decode threw \(error)")
}

// MARK: Frame rows for the watch's dialog parser (fixture rendered by the bridge, see frame-fixture.ts)

var frameRows: [[String: Any]] = []
if CommandLine.arguments.count > 1,
   let data = FileManager.default.contents(atPath: CommandLine.arguments[1]),
   let cases = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
    for c in cases {
        let name = c["name"] as? String ?? "?"
        let f = try JSONDecoder().decode(ScreenFrame.self, from: JSONSerialization.data(withJSONObject: c["frame"]!))
        let rows = f.plainRows
        check(rows.count == f.rows, "\(name): one row per visible line (\(rows.count) of \(f.rows))")
        check(rows.joined(separator: "\n") == c["screen"] as? String, "\(name): rows equal the bridge's freshScreenText, blanks kept")
        frameRows.append(["name": name, "rows": rows, "hash": c["hash"] ?? NSNull()])
    }
} else {
    check(false, "frame fixture missing")
}

// MARK: Live case for the bridge verifier

let auth = SoftwareSigningKey(), approval = SoftwareSigningKey(), watch = SoftwareSigningKey()
let secret = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
let o = offer(fp: fp, secret: secret)
let keys = PairKeys(pubkey: auth.publicKeyX963, approval: approval.publicKeyX963, watch: watch.publicKeyX963)
check(keys.pubkey.count == 65 && keys.pubkey.first == 4, "software pubkey is 65-byte X9.63")
let pairJSON = try ClientRequest.pair(name: "PAJAMA-TEST swift", keys: keys, mac: o.mac(keys)).encoded(id: "pair")

let authMsg = WireMessage.auth(nonce: nonce, fingerprint: o.fingerprint, deviceId: deviceId)
let approveMsg = ApprovalSigner.message(approvalId: approvalId, actionBytes: actionBytes, allow: true)
let denyMsg = ApprovalSigner.message(approvalId: approvalId, actionBytes: actionBytes, allow: false)
let macMsg = WireMessage.mac(challengeId: challengeId, nonce: macNonce, action: "clipboard.get")
let raw = try approval.key.signature(for: Data(approveMsg.utf8)).rawRepresentation

// MARK: Machines (ROUND2 items 6/7): machine fields, push routing, key separation, pairing migration

do {
    var mf: [String: Any] = [:]
    if CommandLine.arguments.count > 3, let data = FileManager.default.contents(atPath: CommandLine.arguments[3]),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { mf = obj } else { check(false, "machine fixture missing") }
    func mdata(_ k: String) -> Data { (try? JSONSerialization.data(withJSONObject: mf[k] ?? [:])) ?? Data() }
    let mid = (mf["machine"] as? [String: Any])?["id"] as? String ?? "?"
    let fpM = mf["fp"] as? String ?? ""
    let pm = PairedMac(host: "devbox-ubuntu.tail0000.ts.net", ip: nil, port: 7878, fingerprint: fpM, deviceId: "d", pairedAt: Date())
    check(pm.machineId == mid, "PairedMac.machineId is the bridge's machine.id (first 16 hex of the pinned fingerprint)")
    check(pm.displayName == "devbox-ubuntu" && pm.machineName == nil, "an old record without machineName falls back to the host name")

    guard case let .tree(t) = try ServerEvent.decode(mdata("tree")) else { throw CocoaError(.coderReadCorrupt) }
    check(t.machine == MachineRef(id: mid, name: "Devbox"), "tree carries machine {id, name}")
    check(t.tabs[0].sessions[0].remoteMachine == "Devbox" && t.tabs[0].sessions[1].remoteMachine == nil, "session.remoteMachine decodes, null stays nil")
    guard case let .hello(h) = try ServerEvent.decode(mdata("hello")) else { throw CocoaError(.coderReadCorrupt) }
    check(h.machine?.id == mid && h.machine?.name == "Devbox" && h.machine?.backend == "tmux" && h.machine?.features == [], "hello.machine decodes")
    guard case let .ok(_, portsData) = try ServerEvent.decode(mdata("ports")) else { throw CocoaError(.coderReadCorrupt) }
    let pr = try JSONDecoder().decode(PortsReply.self, from: portsData)
    check(pr.machine?.id == mid && pr.ports.first?.port == 5173, "ports.list reply carries machine")
    let oldTree = try JSONDecoder().decode(Tree.self, from: Data(#"{"groups":[],"tabs":[]}"#.utf8))
    check(oldTree.machine == nil, "a tree from an older bridge (no machine) still decodes")

    let push = mf["push"] as? [AnyHashable: Any] ?? [:]
    check(PushRef.from(userInfo: push) == PushRef(machineId: mid, tabId: "w3", sessionId: "p4"), "real bridge push routes by machineId to tab and session")
    check(PushRef.from(userInfo: ["pajama": ["machineId": "../../etc", "tabId": "w3; rm"]]) == nil, "push ids are validated, junk is dropped")
    check(PushRef.from(userInfo: ["aps": [:]]) == nil, "a push without pajama routes nowhere")

    check(MachineName.clean("Mac\u{202e}<script>") == "Macscript" && MachineName.clean("") == nil
          && MachineName.clean(String(repeating: "x", count: 50))?.count == 20, "machine names are cleaned like the bridge's machineLabel")

    // Key separation: the legacy (pre multi-machine) slot keeps the exact old account names, so the
    // Mac pairing survives the upgrade. Every other machine gets its own three accounts.
    check(KeyRole.identity.account(slot: "") == "device-key-p256" && KeyRole.approval.account(slot: "") == "approval-key-p256"
          && KeyRole.watch.account(slot: "") == "watch-approval-key-p256", "legacy slot keeps the original key accounts")
    let roles: [KeyRole] = [.identity, .approval, .watch]
    let accounts = ["", "ab12cd34", "0f0f0f0f"].flatMap { slot in roles.map { $0.account(slot: slot) } }
    check(Set(accounts).count == 9, "three machines have nine distinct key accounts")
    check(MachineStore.account(slot: "") == "paired-mac" && MachineStore.account(slot: "ab12cd34") == "paired-mac.ab12cd34", "pairing records per slot, legacy name unchanged")
    check(MachineStore.slots(listData: nil, legacyExists: true) == [""], "upgrade: an old paired-mac record is slot \"\" with no list")
    check(MachineStore.slots(listData: nil, legacyExists: false) == [], "fresh install: no machines")
    let list = try JSONEncoder().encode(["", "ab12cd34", "XYZ", "ab12cd34", "../x"])
    check(MachineStore.slots(listData: list, legacyExists: true) == ["", "ab12cd34"], "slot list: invalid and duplicate slots dropped")
    let fresh = MachineStore.newSlot(existing: ["ab12cd34"])
    check(MachineStore.isValidSlot(fresh) && !fresh.isEmpty && fresh != "ab12cd34", "new slots are 8 lowercase hex and never reuse one")
    // One slot per machine (ROUND6): the re-pair that added a second slot for the same Mac.
    let macFp = String(repeating: "71d7a917", count: 8)
    func rec(_ slot: String, host: String, fp: String, ago: TimeInterval, name: String) -> (slot: String, mac: PairedMac) {
        (slot, PairedMac(host: host, ip: nil, port: 7878, fingerprint: fp, deviceId: "d-\(slot)",
                         pairedAt: Date(timeIntervalSince1970: 1_800_000_000 - ago), machineName: name))
    }
    let oldMac = rec("", host: "macbook-air.tail0c0ffee.ts.net", fp: macFp, ago: 90_000, name: "Mac")
    let newMac = rec("0a1b2c3d", host: "macbook-air.tail0c0ffee.ts.net", fp: macFp, ago: 3_000, name: "Mac")
    let devbox = rec("4e5f6a7b", host: "devbox.tail0c0ffee.ts.net", fp: String(repeating: "c0ffee11", count: 8), ago: 50_000, name: "Devbox")
    let d1 = MachineStore.dedupe([oldMac, devbox, newMac])
    check(d1.keep.map(\.slot) == ["4e5f6a7b", "0a1b2c3d"] && d1.replacedBy == ["": "0a1b2c3d"],
          "dedupe: the same Mac twice keeps the newest pairing, Devbox stays")
    let rotated = rec("1c2d3e4f", host: "macbook-air.tail0c0ffee.ts.net", fp: String(repeating: "99", count: 32), ago: 10, name: "Mac")
    check(MachineStore.dedupe([oldMac, rotated]).replacedBy.isEmpty, "dedupe: another pinned certificate is never merged, even on the same host and port")
    // A paired machine that claims another's id (hello.machine.id) and endpoint name: its own pinned
    // certificate differs, so the slots stay apart and no keys are deleted.
    var impostor = rec("5d6e7f80", host: "devbox.tail0c0ffee.ts.net", fp: String(repeating: "c0ffee11", count: 8), ago: 10, name: "Mac")
    check(MachineStore.dedupe([newMac, impostor]).replacedBy.isEmpty && !MachineStore.sameMachine(newMac.mac, impostor.mac),
          "dedupe: a different pinned certificate claiming the same machine id is not merged")
    impostor.mac.host = newMac.mac.host
    check(MachineStore.dedupe([newMac, impostor]).replacedBy.isEmpty, "dedupe: same host, different pinned certificate, not merged")
    var otherPort = rotated
    otherPort.mac.port = 7879
    check(MachineStore.dedupe([oldMac, otherPort]).keep.count == 2, "dedupe: another port with another certificate is another machine")
    check(MachineStore.dedupe([oldMac, devbox]).replacedBy.isEmpty, "dedupe: distinct machines are never merged")
    check(MachineStore.dedupe([]).keep.isEmpty, "dedupe: nothing paired stays nothing")
    check(MachineStore.sameMachine(oldMac.mac, newMac.mac) && oldMac.mac.machineId == String(macFp.prefix(16)),
          "same machine id is hello.machine.id (first 16 hex of the pinned certificate)")
    // Labels: a unique name is shown plain. When names collide, every colliding machine is labeled
    // with its short pairing host, which the bridge cannot change.
    let one = MachineName.labels([(newMac.slot, "Mac", newMac.mac.host), (devbox.slot, "Devbox", devbox.mac.host)])
    check(one[newMac.slot] == "Mac" && one[devbox.slot] == "Devbox", "labels: plain names when names differ")
    let renamed = MachineName.labels([(newMac.slot, "Mac", "macbook-air.tail0000.ts.net"), (devbox.slot, "Mac", "devbox-linux.tail0000.ts.net")])
    check(renamed[newMac.slot] == "Mac (macbook-air)" && renamed[devbox.slot] == "Mac (devbox-linux)",
          "labels: a machine renamed to Mac never gets the bare label, both carry their pairing host")
    check(!renamed.values.contains("Mac"), "labels: no colliding machine keeps the bare name")
} catch {
    check(false, "machine checks threw \(error)")
}

// MARK: Y8: the phone never holds more than the bridge keeps

do {
    let n = YapThread.itemCap + 150
    let items = (1...n).map { i in ["seq": i, "at": 1_700_000_000_000 + i, "kind": "agent", "text": "m\(i)"] as [String: Any] }
    let data = try JSONSerialization.data(withJSONObject: ["threadId": "T", "items": items, "more": false])
    var y = YapThread()
    y.beginLoad()
    _ = y.applyLatest(try JSONDecoder().decode(AgentHistoryReply.self, from: data))
    check(y.items.count == YapThread.itemCap && y.items.first?.seq == 151 && y.items.last?.seq == n && !y.more,
          "Y8: a thread over 2000 items keeps the newest 2000, and a full list pages no further")
    let older = try JSONSerialization.data(withJSONObject: ["threadId": "T", "items": [["seq": 150, "at": 1, "kind": "agent", "text": "old"]], "more": true])
    _ = y.applyOlder(try JSONDecoder().decode(AgentHistoryReply.self, from: older))
    check(y.items.first?.seq == 151 && !y.more, "Y8: an older page at the cap changes nothing (no trim-and-refetch loop)")
    let live = try JSONSerialization.data(withJSONObject: ["t": "agent.item", "threadId": "T", "item": ["seq": n + 1, "at": 1, "kind": "agent", "text": "new"]])
    guard case let .agentItem(e) = try ServerEvent.decode(live) else { throw CocoaError(.coderReadCorrupt) }
    _ = y.apply(e)
    check(y.items.count == YapThread.itemCap && y.items.last?.seq == n + 1 && y.items.first?.seq == 152, "Y8: live items keep the cap, the oldest drops")
} catch {
    check(false, "Y8 checks threw \(error)")
}

// MARK: Y3: every signed field of a real gate approval is one the sheet shows

do {
    var real: [[String: Any]] = []
    if CommandLine.arguments.count > 4, let data = FileManager.default.contents(atPath: CommandLine.arguments[4]),
       let arr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] { real = arr } else { check(false, "approval fixture missing") }
    check(real.count == 5, "approval fixture has every approval tool shape")
    for r in real {
        let tool = r["tool"] as? String ?? "?"
        let args = r["args"] as? [String: Any] ?? [:]
        let un = SignedArgs.unshown(tool: tool, args: args)
        check(un.isEmpty, "the sheet shows every signed key of a real \(tool) approval (\(args.keys.sorted().joined(separator: ",")))\(un.isEmpty ? "" : " MISSING \(un)")")
    }
    if let send = real.first(where: { $0["tool"] as? String == "send_to_terminal" })?["args"] as? [String: Any] {
        var extra = send; extra["newField"] = "x"
        check(SignedArgs.unshown(tool: "send_to_terminal", args: extra) == ["newField"], "an unknown signed key blocks Allow")
        var obj = send; obj["text"] = ["nested": "rm -rf ~"]
        check(SignedArgs.unshown(tool: "send_to_terminal", args: obj) == ["text"], "a value the sheet can't render (an object) blocks Allow")
        var num = send; num["waiting"] = 1
        check(SignedArgs.unshown(tool: "send_to_terminal", args: num) == ["waiting"], "a number where a JSON boolean belongs blocks Allow")
    }
    if let close = real.first(where: { $0["tool"] as? String == "close_tab" })?["args"] as? [String: Any] {
        var jobs = close; jobs["jobs"] = ["zsh", 3]
        check(SignedArgs.unshown(tool: "close_tab", args: jobs) == ["jobs"], "a jobs list with a non-string blocks Allow")
    }
    check(SignedArgs.unshown(tool: "future_tool", args: ["x": ["y": 1]]).isEmpty, "unknown tools are shown as raw JSON (not blocked here)")
}

// MARK: Phone side of the Devbox loop: tolerant group color, malformed pushes, backoff

do {
    func group(_ color: String) throws -> TabGroup {
        try JSONDecoder().decode(TabGroup.self, from: Data(#"{"id":"s0","name":"main",\#(color)"tabIds":["w0"]}"#.utf8))
    }
    check(try group(#""color":null,"#).color == TabGroup.defaultColor, "group color null reads as the default")
    check(try group(#""parentId":"g1","#).parentId == "g1" && (try group("")).parentId == nil && (try group(#""parentId":null,"#)).parentId == nil,
          "group parentId decodes, missing or null is top-level")
    check(try group("").color == TabGroup.defaultColor, "group color missing reads as the default")
    check(try group(#""color":"p3#zz","#).color == TabGroup.defaultColor && (try group(#""color":7,"#)).color == TabGroup.defaultColor,
          "a malformed group color reads as the default")
    check(try group(##""color":"#7F5AF0","##).color == "#7F5AF0", "a valid group color is kept")
    check(TabGroup.defaultColor == "#8e8e93", "same default as the bridge's DEFAULT_GROUP_COLOR")
    let oldBridgeTree = Data(#"{"t":"tree","groups":[{"id":"s0","name":"main","color":null,"collapsed":false,"windowId":"tmux","tabIds":["w0"]}],"tabs":[]}"#.utf8)
    if case let .tree(t) = try ServerEvent.decode(oldBridgeTree) { check(t.groups[0].color == "#8e8e93", "a tree from an unfixed tmux bridge decodes") }
    else { check(false, "a tree from an unfixed tmux bridge decodes") }
    for bad in [#"{"t":"tree","groups":"x","tabs":[]}"#, #"{"t":"frame","sessionId":"p0"}"#, #"{"t":"notice"}"#, #"{"t":"agent.approval","approvalId":1}"#] {
        let ev = Result { try ServerEvent.decode(Data(bad.utf8)) }
        if case .success(.unknown) = ev { check(true, "malformed push dropped, socket kept: \(bad.prefix(24))") }
        else { check(false, "malformed push dropped, socket kept: \(bad.prefix(24)) (\(ev))") }
    }

    check(Reconnect.backoff(attempt: 1, jitter: 1) == 0.5 && Reconnect.backoff(attempt: 4, jitter: 1) == 4
          && Reconnect.backoff(attempt: 30, jitter: 1) == 15, "backoff 0.5, 1, 2, 4 … capped at 15 s")
    // The loop: attempt += 1, connect, receive, on failure attempt = Reconnect.attempt(after:onlineFor:).
    var a = 0
    var waits: [TimeInterval] = []
    for _ in 0..<8 { a += 1; a = Reconnect.attempt(after: a, onlineFor: 0.15); waits.append(Reconnect.backoff(attempt: a, jitter: 1)) }
    check(waits == [0.5, 1, 2, 4, 8, 15, 15, 15], "a socket that drops right after auth backs off to 15 s, no tight loop")
    a += 1; a = Reconnect.attempt(after: a, onlineFor: 600)
    check(Reconnect.backoff(attempt: a, jitter: 1) == 0.5, "after a stable connection the first retry is quick again")
    check(Reconnect.attempt(after: 3, onlineFor: nil) == 3, "a failed connect keeps climbing")
}

// MARK: Claude accounts and usage (ROUND3): bridge-made frames, old and new shapes

do {
    if CommandLine.arguments.count > 6, let data = FileManager.default.contents(atPath: CommandLine.arguments[6]),
       let af = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        func adata(_ k: String) -> Data { (try? JSONSerialization.data(withJSONObject: af[k] ?? [:])) ?? Data() }
        guard case let .usage(u) = try ServerEvent.decode(adata("usage")) else { throw CocoaError(.coderReadCorrupt) }
        check(u.accounts.map(\.id) == ["main", "work"] && u.machine?.name == "Devbox", "usage push from the real status-line script decodes")
        check(u.accounts[0].fiveHour?.pct == 42.4 && u.accounts[0].fiveHour?.resetDate == Date(timeIntervalSince1970: 1_800_000_000)
              && u.accounts[0].sevenDay?.pct == 18 && u.accounts[0].updatedDate != nil, "usage windows in ms decode to the right dates")
        check(!u.accounts[1].hasData && u.accounts[1].updatedAt == nil, "an account without data decodes as the empty state")
        guard case let .tree(t) = try ServerEvent.decode(adata("tree")) else { throw CocoaError(.coderReadCorrupt) }
        check(t.tabs[0].account?.id == "work" && t.tabs[0].account?.label == "Work" && t.tabs[0].account?.plan == "Pro"
              && t.tabs[0].account?.color?.hasPrefix("#") == true, "tree session account from the bridge's detector decodes")
        check(t.tabs[0].sessions[1].account == nil, "a shell pane has no account")
        guard case let .ok(_, td) = try ServerEvent.decode(adata("tabAccount")) else { throw CocoaError(.coderReadCorrupt) }
        let ta = try JSONDecoder().decode(TabAccountReply.self, from: td)
        check(ta.account?.email == "w@example.com" && ta.account?.id == "work", "tab.account reply carries the email")
    } else { check(false, "accounts fixture missing") }

    // Old bridge: no account on sessions, no usage features. New fields from a newer bridge never break.
    let oldTree = Data(#"{"t":"tree","groups":[],"tabs":[{"id":"w","title":"t","index":0,"sessions":[{"id":"s","title":"t","kind":"claude"}]}]}"#.utf8)
    if case let .tree(t) = try ServerEvent.decode(oldTree) { check(t.tabs[0].account == nil, "a tree from an older bridge has no account") }
    else { check(false, "a tree from an older bridge has no account") }
    let oddTree = Data(#"{"t":"tree","groups":[],"tabs":[{"id":"w","title":"t","index":0,"sessions":[{"id":"s","title":"t","account":"work"},{"id":"s2","title":"t","account":{"label":7,"color":"red","future":1}}]}]}"#.utf8)
    if case let .tree(t) = try ServerEvent.decode(oddTree) {
        check(t.tabs.count == 1 && t.tabs[0].account == nil, "a malformed account never fails the tree and shows no badge")
    } else { check(false, "a malformed account never fails the tree") }
    let badUsage = Data(#"{"t":"usage","accounts":[{"id":"main","fiveHour":{"pct":"x"},"updatedAt":"y"}]}"#.utf8)
    if case let .usage(u) = try ServerEvent.decode(badUsage) { check(u.accounts[0].label == "main" && u.accounts[0].fiveHour == nil, "a malformed window reads as absent") }
    else { check(false, "a malformed window reads as absent") }

    // Requests: an old-shape request is byte-identical, account only when set (and only with claude).
    func obj(_ r: ClientRequest) -> [String: Any] { (try? JSONSerialization.jsonObject(with: r.encoded(id: "x"))) as? [String: Any] ?? [:] }
    check(obj(.claudeStart(sessionId: "s")).keys.sorted() == ["id", "sessionId", "t"], "claude.start without account is unchanged")
    check(obj(.claudeStart(sessionId: "s", account: "work"))["account"] as? String == "work", "claude.start sends the account id")
    check(obj(.tabCreate(groupId: nil, cwd: nil, command: nil, profile: nil, claude: true, account: "work"))["account"] as? String == "work",
          "tab.create with claude sends the account id")
    check(obj(.tabCreate(groupId: nil, cwd: nil, command: "ls", profile: nil, claude: false, account: "work"))["account"] == nil,
          "tab.create without claude never sends an account (the bridge would refuse it)")
    check(obj(.usageGet)["t"] as? String == "usage.get" && obj(.tabAccount(sessionId: "s"))["t"] as? String == "tab.account", "usage.get and tab.account types")
    check(UsageWindow.countdown(72 * 60) == "1 h 12 min" && UsageWindow.countdown(3 * 86400 + 4 * 3600) == "3 d 4 h" && UsageWindow.countdown(30) == "1 min",
          "reset countdown text")
}

// MARK: Claude shortcuts (ROUND4): resume on the wire, recent folders

let claudeResume = frame(.claudeStart(sessionId: "sess-1", account: "work", resume: true), id: "cr")
let tabCreateResume = frame(.tabCreate(groupId: nil, cwd: "/Users/x/code/app", command: nil, profile: nil, claude: true, resume: true), id: "tr")
do {
    func obj(_ r: ClientRequest) -> [String: Any] { frame(r, id: "x") ?? [:] }
    check(claudeResume.map { Set($0.keys) } == ["t", "id", "sessionId", "account", "resume"] && claudeResume?["resume"] as? Bool == true,
          "claude.start with resume sends resume: true")
    check(obj(.claudeStart(sessionId: "s", resume: false)).keys.sorted() == ["id", "sessionId", "t"],
          "claude.start without resume is byte-for-byte the old frame (an old bridge sees nothing new)")
    check(tabCreateResume?["resume"] as? Bool == true && tabCreateResume?["claude"] as? Bool == true, "tab.create with claude and resume sends both")
    check(obj(.tabCreate(groupId: nil, cwd: nil, command: "ls", profile: nil, claude: false, resume: true))["resume"] == nil,
          "tab.create never sends resume without claude")
    check(obj(.tabCreate(groupId: nil, cwd: nil, command: nil, profile: nil, claude: true)).keys.sorted() == ["claude", "id", "t"],
          "tab.create with claude and no resume is unchanged")
    check(ClientRequest.tabCreate(groupId: nil, cwd: nil, command: nil, profile: nil, claude: true, resume: true).timeout == 60
          && ClientRequest.claudeStart(sessionId: "s", resume: true).timeout == 30, "resume keeps the Claude timeouts")

    // Resume last shows only on a bridge that says it types `claude --continue` (161a2ba).
    func hello(_ json: String) -> MachineInfo? {
        if case let .hello(h)? = try? ServerEvent.decode(Data(json.utf8)) { return h.machine }
        return nil
    }
    check(hello(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef","features":["accounts","usage","resume"]}}"#)?.supportsResume == true,
          "a bridge advertising resume offers Resume last")
    check(hello(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef","features":["accounts","usage"]}}"#)?.supportsResume == false
          && hello(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef"}}"#)?.supportsResume == false
          && hello(#"{"t":"hello","nonce":"n"}"#)?.supportsResume == nil,
          "an older bridge (no resume feature, no features, no machine) never offers Resume last")

    // Recents: pure merge, newest first, one per folder and account, at most 6.
    let r = { (cwd: String, acct: String?, at: Double) in ClaudeRecent(cwd: cwd, account: acct, at: at) }
    check(ClaudeRecents.id(cwd: "/Users/x/code/a", account: "main") == ClaudeRecents.id(cwd: "/Users/x/code/a", account: "main")
          && ClaudeRecents.id(cwd: "/Users/x/code/a", account: "main") != ClaudeRecents.id(cwd: "/Users/x/code/a", account: "work")
          && ClaudeRecents.id(cwd: "/a", account: nil).count == 16, "recent ids are stable 16-hex and differ per account")
    check(r("/Users/x/code/a/", nil, 1).cwd == "/Users/x/code/a" && r("/Users/x/code/a/", nil, 1).id == r("/Users/x/code/a", nil, 1).id,
          "a trailing slash is the same folder")
    let many = (1...9).map { r("/Users/x/code/p\($0)", "main", Double($0)) }
    let m1 = ClaudeRecents.merge([], many)
    check(m1.count == 6 && m1.map(\.cwd) == (4...9).reversed().map { "/Users/x/code/p\($0)" }, "merge keeps the 6 newest, newest first")
    var labelled = r("/Users/x/code/p2", "main", 1); labelled.accountLabel = "personal"; labelled.groupId = "g1"
    let m2 = ClaudeRecents.merge([labelled], [r("/Users/x/code/p2", "main", 50)])
    check(m2.count == 1 && m2[0].at == 50 && m2[0].accountLabel == "personal" && m2[0].groupId == "g1",
          "a duplicate keeps the newer time and fills label and group from the older copy")
    let m3 = ClaudeRecents.merge([r("/Users/x/code/p2", "main", 60)], [r("/Users/x/code/p2", "main", 10)])
    check(m3.count == 1 && m3[0].at == 60, "an older sighting never moves a recent back")
    check(ClaudeRecents.merge([], [r("/Users/x/code/a", "main", 1), r("/Users/x/code/a", "work", 2)]).count == 2,
          "the same folder on two accounts is two recents")
    let bad = [r("", nil, 9), r("code/rel", nil, 9), r("/Users/x/\u{1b}[31m", nil, 9), r("/" + String(repeating: "a", count: 1100), nil, 9)]
    check(ClaudeRecents.merge([], bad).isEmpty, "empty, relative, control-character and overlong paths never become recents")
    check(r("/Users/alex", nil, 1).folderName == "~" && r("/Users/alex/code/personal/phone-agent", nil, 1).folderName == "phone-agent"
          && r("/opt/work", nil, 1).folderName == "work", "folder names for the menu")

    // Recents from a tree: only verified Claude panes, dated by tab activity, group and account carried.
    let treeJSON = ##"{"groups":[{"id":"g1","name":"HACK","color":"#ff9f0a","tabIds":["w1","w2"]}],"tabs":[{"id":"w1","title":"a","groupId":"g1","index":0,"sessions":[{"id":"s1","title":"a","cwd":"/Users/x/code/app","kind":"claude","account":{"id":"work","label":"Work"}},{"id":"s1b","title":"b","cwd":"/Users/x/code/other","kind":"shell"}]},{"id":"w2","title":"vim","groupId":"g1","index":1,"sessions":[{"id":"s2","title":"vim","cwd":"/Users/x/notes","kind":"other","job":"claude-notes"}]}]}"##
    let tree = try JSONDecoder().decode(Tree.self, from: Data(treeJSON.utf8))
    let seen = ClaudeRecents.seen(in: tree, activity: ["w1": Date(timeIntervalSince1970: 1000)], now: Date(timeIntervalSince1970: 5))
    check(seen.count == 1 && seen[0].cwd == "/Users/x/code/app" && seen[0].account == "work" && seen[0].accountLabel == "Work"
          && seen[0].groupId == "g1" && seen[0].at == 1000, "tree recents: Claude panes only, with account, group and activity time")

    // The book on disk round-trips and an unreadable one starts empty.
    let suite = "pajama.protocol-checks.\(UUID().uuidString)"
    let d = UserDefaults(suiteName: suite)!
    var book = ClaudeRecentsBook()
    book.machines["abcd"] = .init(name: "Mac", items: m1)
    ClaudeRecents.save(book, d)
    check(ClaudeRecents.load(d) == book, "recents book round-trips through UserDefaults")
    d.set(Data("nope".utf8), forKey: ClaudeRecents.defaultsKey)
    check(ClaudeRecents.load(d).machines.isEmpty, "a corrupt recents book reads as empty")
    d.removePersistentDomain(forName: suite)
} catch {
    check(false, "ROUND4 checks threw \(error)")
}

// MARK: Briefing (ROUND5): agent.brief.get reply, agent.brief push, old and missing fields

do {
    let briefGet = frame(.agentBriefGet, id: "bg")
    check(briefGet.map { Set($0.keys) } == ["t", "id"] && briefGet?["t"] as? String == "agent.brief.get", "agent.brief.get is {t, id}")
    check(ClientRequest.agentBriefGet.timeout == 15, "agent.brief.get uses the default timeout")

    // The shape from docs/ROUND5.md section 2, as a reply (flat on `ok`) and as a push.
    let items = ##"[{"tabId":"t1","sessionId":"s1","title":"Clusty island redesign","folder":"~/code/personal/phone-agent","account":"personal","status":"waiting","task":{"text":"Redesign the Mac island","from":"yaplord","at":1795600000000},"needs":"Permission to run `npm test`","doing":null,"updatedAt":1795600000000},{"tabId":"t2","sessionId":"s2","title":"my-web","folder":"~/code/personal/my-web","account":"work","status":"working","task":null,"needs":null,"doing":"Editing Island.swift, 3 files changed","updatedAt":1795600000001},{"tabId":"t3","sessionId":"s3","title":"drafts","status":"done","task":{"text":"Draft posts","from":"unknown","at":1795500000000},"updatedAt":1795500000000},{"tabId":"t4","sessionId":"s4","title":"idle one","status":"idle"},{"tabId":"t5","status":"gone","task":{"text":"Tail the logs","from":"yaplord"}},{"tabId":"t6","status":"gone"}]"##
    let reply = ##"{"t":"ok","id":"bg","generatedAt":1795600000000,"headline":"2 Claudes need you: phone-agent wants to run npm test, my-web asks which hero image.","items":"## + items + "}"
    let b = try JSONDecoder().decode(Briefing.self, from: Data(reply.utf8))
    check(b.generatedAt == 1_795_600_000_000 && b.headline?.hasPrefix("2 Claudes need you") == true && b.items.count == 6,
          "brief reply decodes generatedAt, headline and every item")
    let w = b.items[0]
    check(w.tabId == "t1" && w.sessionId == "s1" && w.title == "Clusty island redesign" && w.folder == "~/code/personal/phone-agent"
          && w.account == "personal" && w.state == .waiting && w.needs == "Permission to run `npm test`" && w.doing == nil
          && w.task?.text == "Redesign the Mac island" && w.task?.fromYapLord == true && w.task?.at == 1_795_600_000_000
          && w.updatedAt == 1_795_600_000_000, "a waiting item decodes every field, null doing reads as absent")
    check(b.items[1].task == nil && b.items[1].doing == "Editing Island.swift, 3 files changed" && b.items[1].state == .working,
          "null task reads as no task")
    check(b.items[2].task?.fromYapLord == false && b.items[2].folder == nil && b.items[2].account == nil, "missing folder and account read as absent")
    check(b.needsYou.map(\.id) == ["s1"] && b.working.map(\.id) == ["s2"] && b.finished.map(\.id) == ["s3", "tab:t5"] && b.idle.map(\.id) == ["s4"],
          "sections: needs you, working, finished (done plus closed tabs with a task), idle")
    check(Set(b.items.map(\.id)).count == b.items.count, "item ids are unique (session, else tab)")

    let push = ##"{"t":"agent.brief","generatedAt":1795600000000,"headline":"h","items":"## + items + ##","machine":{"id":"0123456789abcdef","name":"Mac"}}"##
    if case let .agentBrief(p)? = try? ServerEvent.decode(Data(push.utf8)) {
        check(p.items.count == 6 && p.machine?.id == "0123456789abcdef" && p.headline == "h", "agent.brief push decodes with its machine")
    } else { check(false, "agent.brief push decodes") }

    // Old and missing fields: a bridge that sends less, or other types, never fails the briefing.
    let sparse = try JSONDecoder().decode(Briefing.self, from: Data(#"{"t":"ok","id":"bg"}"#.utf8))
    check(sparse.items.isEmpty && sparse.headline == nil && sparse.generatedAt == nil && sparse.line == nil,
          "a reply with no fields is an empty briefing")
    let odd = ##"{"t":"ok","generatedAt":"soon","headline":"","items":[42,"x",{},{"status":5,"title":7,"task":"just text","needs":["a"],"updatedAt":"now","sessionId":"s9"},{"status":"sleeping","title":"future"},{"status":"waiting","task":{"from":"yaplord"},"account":{"id":"work","label":"Work","color":"#59ebe1"},"needs":""}]}"##
    let o = try JSONDecoder().decode(Briefing.self, from: Data(odd.utf8))
    check(o.items.count == 4 && o.generatedAt == nil && o.headline == nil, "non-object items are skipped, wrong-typed top fields read as absent")
    check(o.items[0].id == "item:0" && o.items[0].state == nil && o.items[0].title == nil, "an empty item decodes with the position id")
    check(o.items[1].status == nil && o.items[1].title == nil && o.items[1].task == nil && o.items[1].needs == nil && o.items[1].updatedAt == nil
          && o.items[1].sessionId == "s9", "wrong field types inside an item read as absent")
    check(o.items[2].status == "sleeping" && o.items[2].state == nil, "an unknown status is kept raw and shown in no section")
    check(o.items[3].task == nil && o.items[3].account == "Work" && o.items[3].needs == nil && o.items[3].state == .waiting,
          "a task without text is no task, an account object reads as its label, empty needs is absent")
    check(o.line == "1 Claude needs you.", "no headline: the line is made from the counts")
    let lazyPush = ##"{"t":"agent.brief","items":"nope"}"##
    if case let .agentBrief(p)? = try? ServerEvent.decode(Data(lazyPush.utf8)) {
        check(p.items.isEmpty, "a push with a malformed items field is an empty briefing, not a socket error")
    } else { check(false, "a push with a malformed items field still decodes") }

    func hello(_ json: String) -> Set<String> {
        if case let .hello(h)? = try? ServerEvent.decode(Data(json.utf8)) { return Set(h.machine?.features ?? []) }
        return []
    }
    check(hello(#"{"t":"hello","nonce":"n","machine":{"features":["usage","brief"]}}"#).contains(BridgeFeature.brief)
          && !hello(#"{"t":"hello","nonce":"n","machine":{"features":["usage"]}}"#).contains(BridgeFeature.brief)
          && !hello(#"{"t":"hello","nonce":"n"}"#).contains(BridgeFeature.brief),
          "the Briefing shows only for a bridge advertising brief")

    // Round trip (the mock bridge encodes what the phone decodes).
    let again = try JSONDecoder().decode(Briefing.self, from: JSONEncoder().encode(b))
    check(again.items.map(\.id) == b.items.map(\.id) && again.items[0].task == b.items[0].task && again.headline == b.headline,
          "a briefing round-trips through its encoder")
} catch {
    check(false, "ROUND5 brief checks threw \(error)")
}

// MARK: Briefing from the real bridge (ROUND5): brief-fixture.ts runs BridgeServer.briefWire over the real
// Briefer and ledger. Every field of every item is compared with the raw JSON, then the known values.

do {
    if CommandLine.arguments.count > 7, let data = FileManager.default.contents(atPath: CommandLine.arguments[7]),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let rawReply = obj["reply"] as? [String: Any], let rawPush = obj["push"] as? [String: Any] {
        check((obj["features"] as? [String])?.contains(BridgeFeature.brief) == true, "real bridge: hello.machine.features has \"brief\"")
        func str(_ v: Any?) -> String? { (v as? String).flatMap { $0.isEmpty ? nil : $0 } }
        func num(_ v: Any?) -> Double? { (v as? NSNumber).map(\.doubleValue) }
        /// Every documented field of every item, in order, against the bridge's own JSON.
        func same(_ b: Briefing, _ raw: [String: Any], _ name: String) {
            let items = raw["items"] as? [[String: Any]] ?? []
            check(b.generatedAt == num(raw["generatedAt"]) && b.generatedAt != nil, "\(name): generatedAt")
            check(b.headline == str(raw["headline"]) && b.headline != nil, "\(name): headline")
            check(b.items.count == items.count && !items.isEmpty, "\(name): item count \(items.count)")
            check(b.items.map(\.sessionId) == items.map { str($0["sessionId"]) }, "\(name): item order")
            check(b.machine?.id == (raw["machine"] as? [String: Any])?["id"] as? String
                  && b.machine?.name == (raw["machine"] as? [String: Any])?["name"] as? String, "\(name): machine")
            for (i, (it, r)) in zip(b.items, items).enumerated() {
                let rt = r["task"] as? [String: Any]
                let taskOK = rt == nil ? (it.task == nil && r["task"] is NSNull)
                    : (it.task?.text == str(rt?["text"]) && it.task?.from == str(rt?["from"]) && it.task?.at == num(rt?["at"]))
                let ok = it.tabId == str(r["tabId"]) && it.sessionId == str(r["sessionId"]) && it.title == str(r["title"])
                    && it.folder == str(r["folder"]) && it.account == str(r["account"]) && it.status == str(r["status"])
                    && it.state != nil && taskOK && it.needs == str(r["needs"]) && it.doing == str(r["doing"])
                    && it.updatedAt == num(r["updatedAt"]) && it.updatedAt != nil
                check(ok, "\(name): item \(i) (\(it.sessionId ?? "?")) decodes tabId, sessionId, title, folder, account, status, task, needs, doing, updatedAt")
            }
        }
        let reply = try JSONDecoder().decode(Briefing.self, from: try JSONSerialization.data(withJSONObject: rawReply))
        same(reply, rawReply, "real agent.brief.get reply")
        guard case let .agentBrief(push) = try ServerEvent.decode(try JSONSerialization.data(withJSONObject: rawPush)) else {
            throw CocoaError(.coderReadCorrupt)
        }
        same(push, rawPush, "real agent.brief push")

        // Known values: the order waiting, working, done, idle, gone, and each section.
        check(reply.items.map(\.status) == ["waiting", "working", "done", "idle", "gone"], "real reply: order waiting, working, done, idle, gone")
        let w = reply.items[0]
        check(w.tabId == "tab-1" && w.title == "Fix phone-agent tests" && w.folder == "~/code/personal/phone-agent" && w.account == "personal"
              && w.needs == "Approval for npm test" && w.doing == nil && w.task?.text.contains("fix what fails") == true
              && w.task?.fromYapLord == true, "real reply: the waiting pane has its ledger task, needs and account")
        check(reply.items[1].account == "Work" && reply.items[1].doing == "Working on hero image" && reply.items[1].task?.from == "unknown"
              && reply.items[1].task?.text == "Hero image picker" && reply.items[1].needs == nil, "real reply: the working pane has doing and a tab-title task")
        check(reply.items[2].sessionId == "sess-9" && reply.items[2].task?.fromYapLord == true && reply.items[2].account == nil,
              "real reply: a finished hand-off whose tab closed stays, without an account")
        check(reply.items[3].task == nil && reply.items[3].doing == "Idle, at a prompt." && reply.items[3].account == nil,
              "real reply: an idle pane with a generic title has no task, its account left out")
        check(reply.needsYou.map(\.id) == ["sess-1"] && reply.working.map(\.id) == ["sess-2"]
              && reply.finished.map(\.id) == ["sess-9", "sess-8"] && reply.idle.map(\.id) == ["sess-4"],
              "real reply: sections Needs you, Working, Finished (done and the dropped hand-off), idle")
        check(reply.line == reply.headline, "real reply: the bridge's headline is the line shown")
        check(push.items.map(\.status) == ["waiting", "working", "working", "done", "gone"] && push.working.map(\.id) == ["sess-4", "sess-2"]
              && push.headline?.contains("2 working") == true, "real push: sess-4 started working, order and headline follow")
        check(rawReply["t"] as? String == "ok" && rawReply["id"] as? String == "bg" && rawPush["t"] as? String == "agent.brief",
              "real frames: the reply is a flat ok, the push is agent.brief")
    } else { check(false, "brief fixture missing") }
} catch {
    check(false, "ROUND5 real-bridge brief checks threw \(error)")
}

// MARK: A real tmux tree decodes (Devbox reconnect loop, 2026-11-19)
// The bridge's tree from a real TmuxBackend. Its `main` session has no @pajama_color: a null color there
// failed the whole tree decode, receiveLoop threw and the phone reconnected about every 0.8 s.

do {
    if CommandLine.arguments.count > 5, let data = FileManager.default.contents(atPath: CommandLine.arguments[5]),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let tf = obj["tree"] {
            let frame = try JSONSerialization.data(withJSONObject: tf)
            let ev = Result { try ServerEvent.decode(frame) }
            if case let .success(.tree(t)) = ev {
                check(!t.groups.isEmpty && !t.tabs.isEmpty, "a real tmux tree decodes (groups and tabs)")
                check(t.groups.allSatisfy { $0.color.range(of: "^#[0-9a-f]{6}$", options: .regularExpression) != nil },
                      "every tmux group has an sRGB color, also a session without @pajama_color")
                check(t.machine?.name == "Devbox" && t.tabs[0].sessions[0].kind == "shell", "tmux tree carries machine and kind")
            } else {
                check(false, "a real tmux tree decodes (\(ev))")
            }
        } else {
            FileHandle.standardError.write(Data("SKIP tmux tree (tmux not installed)\n".utf8))
        }
    } else { check(false, "tmux fixture missing") }
}

// MARK: Takeover (ROUND7 Part B): bridge-made frames from the real TakeoverManager, tolerant decoding,
// input rules, and the phone's requests (verify.ts runs them through the real manager and its CDP mapping).

var takeoverOut: [String: Any] = [:]
do {
    var tf: [String: Any] = [:]
    if CommandLine.arguments.count > 8, let data = FileManager.default.contents(atPath: CommandLine.arguments[8]),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { tf = obj } else { check(false, "takeover fixture missing") }
    func tdata(_ k: String) -> Data { (try? JSONSerialization.data(withJSONObject: tf[k] ?? [:])) ?? Data() }
    func ev(_ json: String) -> ServerEvent? { try? ServerEvent.decode(Data(json.utf8)) }

    // Bridge to phone, as the real manager sends them.
    let offerId = (tf["offer"] as? [String: Any])?["id"] as? String ?? "?"
    if case let .takeoverOffer(o)? = try? ServerEvent.decode(tdata("offer")) {
        check(o.id == offerId && o.origin == "https://accounts.example.com" && o.host == "accounts.example.com",
              "takeover.offer from the real manager decodes with its origin and host")
        check(o.title == "Sign in to Example" && o.reason == .signIn && o.expiry != nil && !o.isExpired,
              "takeover.offer keeps the cleaned title, the reason enum and a future expiry")
        check(o.site == "example.com" && o.tabId == 7 && o.allow == ["https://login.example.com"] && !o.otherDebugger,
              "takeover.offer carries site, tabId, allow and otherDebugger")
        check(o.headline == "Sign in to example.com", "the card's headline is fixed words plus the site")
        let exp = o.signableExpiresAt()
        check(exp != nil && Double(exp!) == o.expiresAt, "a fresh offer's expiresAt is signable, as the exact integer")
        let msg = exp.map { WireMessage.takeoverAccept(id: o.id, origin: o.origin, tabId: o.tabId, expiresAt: $0, shared: false) }
        check(msg == tf["signedPlain"] as? String, "the phone signs exactly the bytes the real manager verifies (id, origin, tabId, expiresAt, accept)")
    } else { check(false, "takeover.offer from the real manager decodes") }
    if case let .takeoverOffer(o)? = try? ServerEvent.decode(tdata("sharedOffer")) {
        check(o.otherDebugger && o.reason == .twoFactor && o.allow.isEmpty, "an offer for a tab another debugger holds says so")
    } else { check(false, "the shared offer decodes") }
    check(tf["plainAcceptOnShared"] as? String == "E_TAKEOVER_OTHER_DEBUGGER" && TakeoverWire.errorText(code: "E_TAKEOVER_OTHER_DEBUGGER") != nil,
          "a plain accept of a shared tab is refused with a code the phone explains")
    for code in ["E_TAKEOVER_OTHER_DEBUGGER", "E_TAKEOVER_RATE", "E_TAKEOVER_NOT_DRIVEN"] {
        check(TakeoverWire.errorText(code: code).map { !$0.isEmpty && !$0.contains("E_") } ?? false, "\(code) has plain text")
    }
    if case let .takeoverOrigin(e)? = try? ServerEvent.decode(tdata("origin")) {
        check(e.id == offerId && e.origin == "https://accounts.example.com", "takeover.origin from the real manager decodes")
    } else { check(false, "takeover.origin decodes") }
    if case .unknown? = ev(#"{"t":"takeover.origin","id":"abc","origin":"javascript:x"}"#) { check(true, "a junk takeover.origin is dropped") } else { check(false, "a junk takeover.origin is dropped") }
    let messages = tf["messages"] as? [String: String] ?? [:]
    check(WireMessage.takeoverAccept(id: "ID", origin: "https://accounts.example.com", tabId: 7, expiresAt: 1795195819515, shared: false) == messages["plain"]
          && WireMessage.takeoverAccept(id: "ID", origin: "https://accounts.example.com", tabId: 7, expiresAt: 1795195819515, shared: true) == messages["shared"],
          "accept and accept-shared messages equal policy.js takeoverMessage")
    for (origin, site) in tf["sites"] as? [String: String] ?? [:] {
        if let o = TakeoverWire.origin(origin) {
            check(TakeoverWire.site(site, origin: o) == (site.split(separator: ":").first.map(String.init) ?? site), "the bridge's site for \(origin) is kept (\(site))")
        } else { check(false, "fixture origin \(origin) is valid") }
    }
    check(TakeoverWire.site("bank.example", origin: "https://evil.example") == "evil.example", "a site that is not the origin's is replaced by the real host")
    check(TakeoverWire.site("le.com", origin: "https://example.com") == "example.com", "a site must match whole labels")
    if case let .takeoverOffer(o)? = ev(#"{"t":"takeover.offer","id":"abcdefghijklmnopqrstuv","origin":"https://a.example.com","tabId":3,"reason":"pay_now","allow":["https://b.example.com","javascript:1",null,"https://a.example.com"],"otherDebugger":"yes"}"#) {
        check(o.reason == .other && o.allow == ["https://b.example.com"] && !o.otherDebugger && o.site == "a.example.com",
              "an unknown reason reads as other, bad allow entries and a non-bool otherDebugger are dropped")
    } else { check(false, "an offer with odd fields still decodes") }
    if case .unknown? = ev(#"{"t":"takeover.offer","id":"abcdefghijklmnopqrstuv","origin":"https://a.example.com"}"#) {
        check(true, "an offer without tabId (the signature needs it) is dropped")
    } else { check(false, "an offer without tabId is dropped") }
    if case let .ok(id, data)? = try? ServerEvent.decode(tdata("accept")), let r = try? JSONDecoder().decode(TakeoverAcceptReply.self, from: data) {
        check(id == offerId && r.endsAt != nil && r.origin == "https://accounts.example.com",
              "takeover.accept reply comes back under the takeover id with endsAt")
    } else { check(false, "takeover.accept reply decodes") }
    if case let .takeoverFocus(f)? = try? ServerEvent.decode(tdata("focus")) {
        check(f.id == offerId && f.kind == .password && f.kind.wantsKeyboard, "takeover.focus password from the real manager")
    } else { check(false, "takeover.focus decodes") }
    if case let .takeoverEnd(e)? = try? ServerEvent.decode(tdata("end")) {
        check(e.id == offerId && e.reason == .done, "takeover.end done from the real manager")
    } else { check(false, "takeover.end decodes") }
    let jpeg = Data(base64Encoded: tf["jpegB64"] as? String ?? "") ?? Data()
    if let b64 = tf["frameB64"] as? String, let bin = Data(base64Encoded: b64), case let .takeoverFrame(f) = ServerEvent.decodeBinary(bin) {
        check(f.id == offerId && f.seq == 1 && f.w == 64 && f.h == 40 && f.deviceW == 800 && f.deviceH == 600 && f.offsetTop == 12,
              "binary frame header from the real manager (uint32 BE length, JSON) decodes")
        check(f.jpeg == jpeg, "binary frame carries the JPEG byte for byte")
        let again = TakeoverFrame.encode(id: f.id, seq: f.seq, w: f.w, h: f.h, deviceW: f.deviceW, deviceH: f.deviceH, offsetTop: f.offsetTop, jpeg: f.jpeg)
        check(TakeoverFrame.decode(again)?.jpeg == jpeg, "the mock's frame encoder round-trips")
    } else { check(false, "binary takeover frame decodes") }
    let push = tf["push"] as? [AnyHashable: Any] ?? [:]
    let ref = PushRef.from(userInfo: push)
    check(ref?.takeover == true && ref?.machineId == "5318aec52581d563" && ref?.tabId == nil,
          "the real offer alert routes to the takeover sheet of its machine")
    check(PushRef.from(userInfo: ["aps": ["alert": ["title": "A terminal needs you"]], "pajama": ["machineId": "5318aec52581d563", "tabId": "w3"]])?.takeover == false,
          "a terminal alert is not a takeover")
    check(PushRef.from(userInfo: ["pajama": ["machineId": "5318aec52581d563", "kind": "takeover", "takeoverId": "abc_DEF-1"]])?.takeoverId == "abc_DEF-1",
          "pajama.takeoverId is read when the bridge sends it")
    check(PushRef.from(userInfo: ["pajama": ["machineId": "5318aec52581d563", "takeoverId": "../x"]])?.takeoverId == nil, "a junk takeoverId is dropped")

    // Same names and limits on both sides.
    check(Set(TakeoverKey.allCases.map(\.rawValue)) == Set(tf["keyNames"] as? [String] ?? []), "takeover.key names equal the bridge's KEY_NAMES")
    check(Set(TakeoverFocusKind.allCases.map(\.rawValue)) == Set(tf["focusKinds"] as? [String] ?? []), "focus kinds equal the bridge's")
    check(Set(TakeoverEndReason.allCases.map(\.rawValue)) == Set(tf["endReasons"] as? [String] ?? []), "end reasons equal the bridge's")
    check(Set(TakeoverReason.allCases.map(\.rawValue)) == Set(tf["reasons"] as? [String] ?? []), "offer reasons equal the bridge's REASONS")
    check(tf["maxText"] as? Int == TakeoverWire.maxText, "text limit equals the bridge's MAX_TEXT")
    check((tf["hardLimitMs"] as? Double).map { $0 / 1000 } == TakeoverWire.hardLimit, "3 min hard limit on both sides")

    // Tolerant decoding: junk is dropped, never thrown at the socket.
    let id = "abcdefghijklmnopqrstuv"
    for (name, origin) in [("javascript", "javascript:alert(1)"), ("plain http", "http://evil.example"), ("credentials", "https://user:pw@bank.example"),
                           ("a path", "https://bank.example/login"), ("no host", "https://"), ("data", "data:text/html,hi")] {
        if case .unknown? = ev(#"{"t":"takeover.offer","id":"\#(id)","origin":"\#(origin)","tabId":1}"#) {
            check(true, "takeover.offer with \(name) origin is dropped")
        } else { check(false, "takeover.offer with \(name) origin is dropped") }
    }
    if case let .takeoverOffer(o)? = ev(#"{"t":"takeover.offer","id":"\#(id)","origin":"https://Accounts.Example.com:8443","tabId":1,"title":7,"expiresAt":"soon"}"#) {
        check(o.origin == "https://accounts.example.com:8443" && o.title == nil && o.expiresAt == nil, "offer fields of a wrong type read as absent, the origin is normalized")
    } else { check(false, "offer with odd optional fields still decodes") }
    if case let .takeoverOffer(o)? = ev(#"{"t":"takeover.offer","id":"\#(id)","origin":"http://localhost:3000","tabId":1}"#) {
        check(o.origin == "http://localhost:3000" && !o.isSecure, "a loopback http offer (the bridge allows it) decodes, marked not secure")
    } else { check(false, "a loopback http offer decodes") }
    if case .unknown? = ev(#"{"t":"takeover.offer","origin":"https://a.example","tabId":1}"#) { check(true, "offer without id dropped") } else { check(false, "offer without id dropped") }
    if case let .takeoverFocus(f)? = ev(#"{"t":"takeover.focus","id":"\#(id)","kind":"creditcard"}"#) {
        check(f.kind == .none, "an unknown focus kind opens no keyboard")
    } else { check(false, "focus with an unknown kind decodes") }
    if case let .takeoverEnd(e)? = ev(#"{"t":"takeover.end","id":"\#(id)","reason":"exploded"}"#) {
        check(e.reason == .cancelled, "an unknown end reason reads as cancelled")
    } else { check(false, "end with an unknown reason decodes") }
    if case .notice? = Optional(ServerEvent.decodeBinary(Data(#"{"t":"notice","level":"info","text":"x"}"#.utf8))) {
        check(true, "a JSON frame sent as binary still decodes as before")
    } else { check(false, "a JSON frame sent as binary still decodes as before") }
    if case .unknown = ServerEvent.decodeBinary(Data([0, 0, 0x20, 0, 1, 2, 3])) { check(true, "binary junk is dropped") } else { check(false, "binary junk is dropped") }
    var huge = Data([0, 0, 0x20, 0x01]); huge.append(Data(repeating: 0x20, count: 8300)); huge.append(jpeg)
    check(TakeoverFrame.decode(huge) == nil, "a header over 4096 bytes is refused")
    let notJpeg = TakeoverFrame.encode(id: id, seq: 1, w: 1, h: 1, deviceW: 1, deviceH: 1, offsetTop: 0, jpeg: Data("GIF89a".utf8))
    check(TakeoverFrame.decode(notJpeg) == nil, "a frame that is not a JPEG is refused")
    let hostOK = try JSONDecoder().decode(MachineInfo.self, from: Data(#"{"features":["takeover","takeover.desktop"],"desktopHost":"alex-air.tail0c0ffee.ts.net"}"#.utf8))
    let hostBad = try JSONDecoder().decode(MachineInfo.self, from: Data(#"{"features":["takeover.desktop"],"desktopHost":"x; rm -rf /"}"#.utf8))
    let hostNum = try JSONDecoder().decode(MachineInfo.self, from: Data(#"{"features":["takeover.desktop"],"desktopHost":42}"#.utf8))
    check(hostOK.desktopHost == "alex-air.tail0c0ffee.ts.net" && hostOK.features == ["takeover", "takeover.desktop"], "hello.machine.desktopHost is read")
    check(hostBad.desktopHost == nil && hostNum.desktopHost == nil && hostNum.features == ["takeover.desktop"], "a bad desktopHost reads as absent and never fails hello")

    // Input rules.
    let long = TakeoverWire.chunks(String(repeating: "a", count: 600))
    check(long.map(\.count) == [256, 256, 88], "600 letters go out as 256 + 256 + 88")
    let family = "👨‍👩‍👧‍👦"
    let mixed = TakeoverWire.chunks(String(repeating: "x", count: 250) + family + "yz")
    check(mixed.count == 2 && mixed[1].hasPrefix(family) && mixed.allSatisfy { $0.unicodeScalars.count <= 256 }, "a chunk never splits a character")
    check(TakeoverWire.chunks("a\u{7}b\nc\u{7f}") == ["abc"], "control characters never go out as text")
    check(TakeoverTyping.diff(sent: "abc", now: "abd") == [.key(.backspace), .text("d")], "an edited last letter is Backspace then the letter")
    check(TakeoverTyping.diff(sent: "", now: "alex@") == [.text("alex@")], "typing sends the new text")
    check(TakeoverTyping.diff(sent: "héllo", now: "hé") == [.key(.backspace), .key(.backspace), .key(.backspace)], "deleting counts characters")
    check(TakeoverTyping.diff(sent: "same", now: "same").isEmpty, "no change sends nothing")
    let full = "abc日本"
    let r = full.index(full.startIndex, offsetBy: 3)..<full.endIndex
    check(TakeoverTyping.compose(text: full, marked: r, caretUTF16: nil) == .compose("日本", selStart: 2, selEnd: 2), "IME marked text goes as takeover.compose with a UTF-16 caret")
    check(TakeoverOp.text("ab").merged(with: .text("cd")) == .text("abcd"), "typed text merges while a request is out")
    check(TakeoverOp.text(String(repeating: "a", count: 200)).merged(with: .text(String(repeating: "b", count: 100))) == nil, "merged text stays within 256")
    check(TakeoverOp.scroll(nx: 0.5, ny: 0.5, dy: 40).merged(with: .scroll(nx: 0.1, ny: 0.1, dy: 60)) == .scroll(nx: 0.5, ny: 0.5, dy: 100), "scrolls merge")
    check(TakeoverOp.key(.enter).merged(with: .key(.enter)) == nil && TakeoverOp.tap(nx: 0, ny: 0).merged(with: .tap(nx: 0, ny: 0)) == nil, "keys and taps never merge")
    let fit = TakeoverGeometry.aspectFit(CGSize(width: 800, height: 1600), in: CGSize(width: 400, height: 600))
    check(fit == CGRect(x: 50, y: 0, width: 300, height: 600), "frames fit aspect-correct")
    check(TakeoverGeometry.normalized(CGPoint(x: 150, y: 450), in: CGSize(width: 300, height: 600)).map { [$0.nx, $0.ny] } == [0.5, 0.75], "a tap maps to 0...1 of the image")
    check(TakeoverGeometry.normalized(CGPoint(x: -1, y: 10), in: CGSize(width: 300, height: 600)) == nil, "a tap outside the image clicks nothing")
    check(TakeoverGeometry.wheelDelta(fingerDy: -60, imageHeight: 600, deviceH: 800) == 80, "dragging up scrolls the page down by the same share of the viewport")

    // Phone to bridge. "__ID__" is replaced with a live id by verify.ts.
    func j(_ req: ClientRequest, rid: String? = nil) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: req.encoded(id: rid ?? req.takeoverId)) as? [String: Any]) ?? [:]
    }
    let tap = j(.takeoverTap(id: "__ID__", nx: 1.5, ny: .nan))
    check(tap["nx"] as? Double == 1 && tap["ny"] as? Double == 0.5 && tap["id"] as? String == "__ID__", "tap clamps to 0...1 and keeps the takeover id as id")
    check(WireMessage.takeoverAccept(id: "A", origin: "https://x.example", tabId: 4, expiresAt: 1795195819515, shared: true)
          == "pajama-takeover-v1|A|https://x.example|4|1795195819515|accept-shared", "takeover accept-shared bytes, expiresAt as a plain integer")
    do {
        let now = Date(timeIntervalSince1970: 1_795_195_000)
        func offer(_ e: Double?) -> TakeoverOffer { TakeoverOffer(id: "abc", origin: "https://x.example", tabId: 1, expiresAt: e) }
        let nowMs = now.timeIntervalSince1970 * 1000
        check(offer(nowMs + 600_000).signableExpiresAt(now: now) == Int64(nowMs + 600_000), "an offer 10 min ahead is signed")
        check(offer(nowMs + 660_000).signableExpiresAt(now: now) != nil, "11 min ahead is still signed")
        check(offer(nowMs + 660_001).signableExpiresAt(now: now) == nil, "more than 11 min ahead is refused")
        check(offer(nowMs - 1).signableExpiresAt(now: now) == nil && offer(nowMs).signableExpiresAt(now: now) == nil, "a past expiry is refused")
        check(offer(nil).signableExpiresAt(now: now) == nil && offer(nowMs + 1000.5).signableExpiresAt(now: now) == nil, "a missing or fractional expiry is refused")
        check(TakeoverWire.invalidRequest == "This request is not valid", "the refusal text")
    }
    let plainAccept = j(.takeoverAccept(id: "q", sig: "S"))
    let sharedAccept = j(.takeoverAccept(id: "q", sig: "S", shared: true))
    check(plainAccept["shared"] == nil && sharedAccept["shared"] as? Bool == true, "shared goes out only when true, as a JSON boolean")
    let acceptExp: Int64 = 1795195819515
    let acceptMsg = WireMessage.takeoverAccept(id: offerId, origin: "https://accounts.example.com", tabId: 7, expiresAt: acceptExp, shared: false)
    let sharedMsg = WireMessage.takeoverAccept(id: offerId, origin: "https://accounts.example.com", tabId: 7, expiresAt: acceptExp, shared: true)
    takeoverOut = [
        "acceptId": offerId, "acceptOrigin": "https://accounts.example.com", "acceptTabId": 7, "acceptExpiresAt": acceptExp,
        "acceptMsg": acceptMsg, "sharedMsg": sharedMsg,
        "acceptSig": try approval.sign(acceptMsg).base64EncodedString(),
        "sharedSig": try approval.sign(sharedMsg).base64EncodedString(),
        "acceptWatchSig": try watch.sign(acceptMsg).base64EncodedString(),
        "accept": j(.takeoverAccept(id: "__ID__", sig: "S")),
        "acceptShared": j(.takeoverAccept(id: "__ID__", sig: "S", shared: true)),
        "inputs": [
            j(.takeoverTap(id: "__ID__", nx: 0.25, ny: 0.5)),
            j(.takeoverScroll(id: "__ID__", nx: 0.5, ny: 0.5, dy: 120.4)),
            j(.takeoverText(id: "__ID__", s: TakeoverWire.chunks("alex@example.com ✓")[0])),
            j(.takeoverText(id: "__ID__", s: long[0])),
        ] + TakeoverKey.allCases.map { j(.takeoverKey(id: "__ID__", name: $0)) } + [
            j(.takeoverCompose(id: "__ID__", s: "日本", selStart: 2, selEnd: 2)),
            j(.takeoverCompose(id: "__ID__", s: "", selStart: 0, selEnd: 0)),
        ],
        "done": j(.takeoverDone(id: "__ID__", ok: true)),
    ]
} catch {
    check(false, "takeover checks threw \(error)")
}

// MARK: Yap Lord voice (ROUND8 D): tts frames from the real VoiceService, PCM16 to Float32

do {
    var vf: [String: Any] = [:]
    if CommandLine.arguments.count > 9, let data = FileManager.default.contents(atPath: CommandLine.arguments[9]),
       let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { vf = obj } else { check(false, "voice fixture missing") }
    let id = vf["id"] as? String ?? "?"
    let msgData = (try? JSONSerialization.data(withJSONObject: vf["msg"] ?? [:])) ?? Data()
    if case let .agentMsg(m)? = try? ServerEvent.decode(msgData) {
        check(m.tts == id && m.text == "Two Claudes need you." && m.seq == 4, "agent.msg carries the tts id of its streamed audio")
    } else { check(false, "agent.msg with tts decodes") }
    if case let .agentMsg(m)? = try? ServerEvent.decode(Data(#"{"t":"agent.msg","role":"agent","text":"Hi","speak":true}"#.utf8)) {
        check(m.tts == nil, "an agent.msg without tts (old bridge, not subscribed) still decodes")
    } else { check(false, "plain agent.msg decodes") }
    let pcm = Data(base64Encoded: vf["pcmB64"] as? String ?? "") ?? Data()
    var frames: [TtsFrame] = []
    for b64 in vf["framesB64"] as? [String] ?? [] {
        if let d = Data(base64Encoded: b64), case let .ttsFrame(f) = ServerEvent.decodeBinary(d) { frames.append(f) }
        else { check(false, "every binary tts frame from the real service decodes") }
    }
    check(!frames.isEmpty && frames.allSatisfy { $0.id == id }, "tts frames name the agent.msg's tts id")
    check(frames.map(\.seq) == Array(0..<frames.count), "tts frames count seq up from 0")
    check(frames.last?.last == true && frames.dropLast().allSatisfy { !$0.last } && frames.last?.error == nil, "only the final frame has last, without error")
    check(frames.reduce(Data()) { $0 + $1.pcm } == pcm, "the PCM arrives byte for byte across frames")
    check(frames.allSatisfy { $0.pcm.count % 2 == 0 && $0.pcm.count <= (vf["frameBytes"] as? Int ?? 0) }, "frames hold whole samples within the frame size")
    let failed = (vf["failedB64"] as? [String] ?? []).compactMap { Data(base64Encoded: $0) }.compactMap(TtsFrame.decode)
    check(failed.count == 1 && failed[0].last && failed[0].error == "failed" && failed[0].pcm.isEmpty && failed[0].id == vf["failedId"] as? String,
          "a sentence the bridge could not voice ends with one empty last frame, error failed")
    let sub = vf["subscribeReply"] as? [String: Any] ?? [:]
    check(sub["voice"] as? Bool == true && sub["rate"] as? Double == TtsFrame.sampleRate, "voice.subscribe reply: on, 24 kHz")

    // Layout and tolerance.
    let again = TtsFrame.encode(id: id, seq: 3, last: true, error: "stopped", pcm: Data([1, 2, 3, 4]))
    check(TtsFrame.decode(again) == TtsFrame(id: id, seq: 3, last: true, error: "stopped", pcm: Data([1, 2, 3, 4])), "the phone's tts encoder round-trips")
    if case .takeoverFrame = ServerEvent.decodeBinary(again) { check(false, "a tts frame is never a takeover frame") } else { check(true, "a tts frame is never a takeover frame") }
    check(TtsFrame.decode(TtsFrame.encode(id: "../x", seq: 0, last: false, pcm: Data([0, 0]))) == nil, "a tts frame with a junk id is dropped")
    var bad = Data([0, 0, 0x20, 0x01]); bad.append(Data(repeating: 0x20, count: 8300))
    check(TtsFrame.decode(bad) == nil, "a tts header over 4096 bytes is refused")
    check(TtsFrame.decode(Data(#"{"t":"tts"}"#.utf8)) == nil, "JSON text sent as binary is not a tts frame")

    // Requests.
    func fields(_ r: ClientRequest) -> [String: Any] {
        ((try? JSONSerialization.jsonObject(with: (try? r.encoded(id: "v")) ?? Data())) as? [String: Any]) ?? [:]
    }
    let on = fields(.voiceSubscribe(enabled: true))
    check(on["t"] as? String == "voice.subscribe" && on["enabled"] as? Bool == true && on.count == 3, "voice.subscribe {enabled: true}")
    check(fields(.voiceSubscribe(enabled: false))["enabled"] as? Bool == false, "voice.subscribe {enabled: false}")
    check(fields(.voiceStop)["t"] as? String == "voice.stop" && fields(.voiceStop).count == 2, "voice.stop has no fields")
    let stt = fields(.stt(audio: "QUFD", format: "m4a"))
    check(stt["t"] as? String == "stt" && stt["audio"] as? String == "QUFD" && stt["format"] as? String == "m4a" && stt.count == 4, "stt {audio, format}")
    check(ClientRequest.stt(audio: "", format: "m4a").timeout == 40, "stt waits 40 s for OpenAI")
    let hello = try JSONDecoder().decode(MachineInfo.self, from: Data(#"{"features":["brief","voice","stt"]}"#.utf8))
    check(hello.features?.contains(BridgeFeature.voice) == true, "hello.machine.features names voice")
    check(hello.features?.contains(BridgeFeature.stt) == true, "hello.machine.features names stt")
    let pl = fields(.promptsList)
    check(pl["t"] as? String == "prompts.list" && pl.count == 2, "prompts.list has no fields")
    let pr = try JSONDecoder().decode(PromptsReply.self, from: Data(#"{"prompts":[{"name":"1 Framework","label":"Framework","text":"a\nb"}]}"#.utf8))
    check(pr.prompts.first?.label == "Framework" && pr.prompts.first?.text == "a\nb" && pr.prompts.first?.id == "1 Framework", "prompts reply decodes")

    // PCM16 little-endian to Float32, with a sample split across frames.
    var conv = PCM16Converter()
    check(conv.floats(Data([0x00, 0x80, 0xFF, 0x7F, 0x00, 0x00, 0x00, 0x40])) == [-1, Float(32767) / 32768, 0, 0.5], "min, max, zero and half convert exactly")
    let a = conv.floats(Data([0x01, 0x00, 0x00]))
    let b = conv.floats(Data([0xC0]))
    check(a == [Float(1) / 32768] && b == [-0.5], "an odd byte waits for the next frame (0x00 + 0xC0 is -16384)")
    check(conv.floats(Data()) == [], "an empty frame gives no samples")
    _ = conv.floats(Data([0x11]))
    conv.reset()
    check(conv.floats(Data([0x00, 0x40])) == [0.5], "reset drops a half sample of the last clip")
    var whole = PCM16Converter()
    let all = whole.floats(pcm)
    var split = PCM16Converter()
    let parts = frames.map { split.floats($0.pcm) }.flatMap { $0 }
    check(all.count == pcm.count / 2 && parts == all, "frame by frame conversion equals converting the whole clip")
    check(all.allSatisfy { $0 >= -1 && $0 < 1 }, "every sample is within -1..<1")
    check(PCM16Converter.samples(ms: 100) == 2400, "100 ms prebuffer is 2400 samples at 24 kHz")
}

// MARK: Terminal text: frame rows, plain text and tapped links (copy and link taps on the phone)
do {
    let frame = "\u{1B}[H\u{1B}[2J\u{1B}[0;1mok\u{1B}[0m see https://example.com/a\r\nrow two\u{1B}[0m\u{1B}[2;3H"
    let rows = TerminalText.rows(ofFrame: frame)
    check(rows.count == 2 && TerminalText.plain(rows[0]) == "ok see https://example.com/a", "frame rows split and strip SGR")
    check(TerminalText.plain(rows[1]) == "row two", "cursor move at the end is dropped")
    let plain = rows.map(TerminalText.plain)
    check(TerminalText.link(row: 0, col: 10, in: plain, cols: 40)?.absoluteString == "https://example.com/a", "tap on a link opens it")
    check(TerminalText.link(row: 0, col: 1, in: plain, cols: 40) == nil, "tap beside a link opens nothing")
    // A link wrapped over two full rows of a 20-column pane.
    let wrapped = ["go: https://exa.com/", "very/long/path/x.ts", "next"]
    check(TerminalText.link(row: 1, col: 4, in: wrapped, cols: 20)?.absoluteString == "https://exa.com/very/long/path/x.ts", "wrapped link joins its rows")
    check(TerminalText.link(row: 2, col: 1, in: wrapped, cols: 20) == nil, "row after a wrapped link is its own")
    check(TerminalText.links(in: "see README.md and agent.sh").isEmpty, "file names are not links")
    check(TerminalText.links(in: "open www.example.com now").count == 1, "www. links count")
    check(TerminalText.link(row: 0, col: 4, in: ["dev at http://localhost:3000/x"], cols: 80) == nil, "tap before a link opens nothing")
    check(TerminalText.link(row: 0, col: 12, in: ["dev at http://localhost:3000/x"], cols: 80)?.host == "localhost", "localhost links open")
}

// MARK: Providers and brain (ROUND8 B and C): new fields, and old bridges without them

// The exact shapes the bridge sends (registry.ts providersHello, server.ts clientTree, brains.ts
// availability). verify.ts rebuilds them with the bridge's and agent's own code and compares.
let providersHelloJSON = #"[{"id":"claude","label":"Claude","accounts":true,"defaultModel":null},{"id":"codex","label":"Codex","accounts":true,"defaultModel":"gpt-6.2-sol"},{"id":"agy","label":"Gemini","accounts":false,"defaultModel":"gemini-3.8-flash-medium"},{"id":"gemini","label":"Gemini CLI","accounts":false,"defaultModel":null}]"#
let brainGetJSON = #"{"current":{"provider":"claude","model":"claude-haiku-5-5"},"available":[{"provider":"claude","model":"claude-haiku-5-5","needsKey":true,"keyFile":"~/.pajama/keys/anthropic","keyProblem":"missing"},{"provider":"openai","model":"gpt-6.1-terra","needsKey":true,"keyFile":"~/.pajama/keys/openai","keyProblem":"missing"},{"provider":"gemini","model":"gemini-3.8-flash","needsKey":true,"keyFile":"~/.pajama/keys/gemini","keyProblem":"missing"}]}"#
var providerFrames: [String: Any] = [:]
do {
    let dec = JSONDecoder()
    func helloOf(_ json: String) -> Hello? {
        guard case let .hello(h) = try? ServerEvent.decode(Data(json.utf8)) else { return nil }
        return h
    }
    // hello.machine.providers and hello.brain
    let h = helloOf(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef","features":["accounts","resume","providers"],"providers":"# + providersHelloJSON + #"},"brain":{"provider":"claude","model":"claude-haiku-5-5"}}"#)
    let ps = h?.machine?.providers ?? []
    check(ps.map(\.id) == ["claude", "codex", "agy", "gemini"] && ps.map(\.label) == ["Claude", "Codex", "Gemini", "Gemini CLI"]
          && ps.map(\.accounts) == [true, true, false, false] && ps[1].defaultModel == "gpt-6.2-sol" && ps[0].defaultModel == nil,
          "hello.machine.providers decodes id, label, accounts and defaultModel (null kept as nil)")
    check(h?.machine?.features?.contains(BridgeFeature.providers) == true, "the providers feature flag is read")
    check(h?.brain == BrainChoice(provider: "claude", model: "claude-haiku-5-5") && h?.brain?.displayName == "Claude Haiku 5.5",
          "hello.brain decodes and reads Claude Haiku 5.5")
    let old = helloOf(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef","features":["accounts","usage","resume"]}}"#)
    check(old != nil && old?.machine?.providers == nil && old?.brain == nil, "an older bridge: no providers, no brain, hello still decodes")
    let messy = helloOf(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef","providers":[{"id":"codex","label":"Codex","accounts":true,"defaultModel":"gpt-6.2-sol"},{"id":"warp","label":"Warp"},{"id":7},"x",{"id":"agy","label":42}]},"brain":{"provider":"llama","model":"x"}}"#)
    check(messy?.machine?.providers?.map(\.id) == ["codex", "agy"] && messy?.machine?.providers?.last?.label == "Gemini" && messy?.brain == nil,
          "malformed or unknown providers are skipped one by one, a bad label falls back, an unknown brain reads as absent")
    check(helloOf(#"{"t":"hello","nonce":"n","machine":{"id":"0123456789abcdef","providers":"nope"},"brain":"nope"}"#)?.machine?.providers == nil,
          "providers of the wrong type never fail hello")

    // Tree sessions: provider and model, Codex panes with an account
    let tj = ##"{"groups":[],"tabs":[{"id":"t1","title":"api","index":0,"sessions":[{"id":"s1","title":"codex","cwd":"/Users/x/code/api","job":"codex","kind":"other","claude":null,"provider":"codex","model":"gpt-6.2-sol","account":{"id":"work","label":"Work","plan":null,"color":"#3fcf9a"}}]},{"id":"t2","title":"web","index":1,"sessions":[{"id":"s2","title":"claude","cwd":"/Users/x/code/web","job":"2.1.327","kind":"claude","claude":{"status":"idle"},"provider":"claude","model":"claude-opus-5-5"}]},{"id":"t3","title":"site","index":2,"sessions":[{"id":"s3","title":"agy","cwd":"/Users/x/code/site","job":"agy","kind":"other","provider":"agy","model":null}]},{"id":"t4","title":"old","index":3,"sessions":[{"id":"s4","title":"claude","job":"claude","kind":"claude"}]},{"id":"t5","title":"zsh","index":4,"sessions":[{"id":"s5","title":"zsh","kind":"shell","provider":7,"model":["x"]}]},{"id":"t6","title":"new","index":5,"sessions":[{"id":"s6","title":"aider","kind":"other","provider":"aider","model":"m"}]}]}"##
    let t = try dec.decode(Tree.self, from: Data(tj.utf8))
    let s1 = t.tabs[0].sessions[0], s2 = t.tabs[1].sessions[0], s3 = t.tabs[2].sessions[0]
    check(s1.agentProvider == "codex" && s1.model == "gpt-6.2-sol" && s1.account?.id == "work" && !s1.isClaude && t.tabs[0].account?.label == "Work",
          "a Codex pane decodes provider, model and its CODEX_HOME account, and is not a Claude pane")
    check(s2.agentProvider == "claude" && s2.model == "claude-opus-5-5" && s3.agentProvider == "agy" && s3.model == nil,
          "Claude and agy panes carry provider, a null model reads as nil")
    check(t.tabs[3].sessions[0].agentProvider == "claude" && t.tabs[3].sessions[0].provider == nil,
          "an older bridge's verified Claude pane (no provider field) still reads as Claude")
    check(t.tabs[4].sessions[0].agentProvider == nil && t.tabs[4].sessions[0].model == nil && t.tabs[5].sessions[0].agentProvider == nil,
          "a provider or model of the wrong type, or an unknown provider, reads as none and never fails the tree")
    check(t.tabs[0].agentSession?.id == "s1" && t.tabs[4].agentSession == nil, "a tab's agent pane for the badge")

    // The badge text and colors
    check(AgentProvider.badgeText("codex", model: "gpt-6.2-sol") == "Codex · gpt-6.2-sol"
          && AgentProvider.badgeText("claude", model: "claude-opus-5-5") == "Claude · opus"
          && AgentProvider.badgeText("claude", model: "claude-sonnet-5-5[1m]") == "Claude · sonnet"
          && AgentProvider.badgeText("claude", model: "opus") == "Claude · opus"
          && AgentProvider.badgeText("agy", model: "gemini-3.8-flash-medium") == "Gemini · 3.8 flash"
          && AgentProvider.badgeText("gemini", model: nil) == "Gemini CLI"
          && AgentProvider.badgeText("claude", model: nil) == "Claude",
          "badge text: Codex · gpt-6.2-sol, Claude · opus, Gemini · 3.8 flash, the label alone without a model")
    check(AgentProvider.badgeText("codex", model: "bad model\u{1b}[31m") == "Codex", "a model with spaces or control characters is not shown")
    check(Set(AgentProvider.all.map(AgentProvider.colorHex)).count == 4, "every provider has its own color")
    check(AgentProvider.startError(code: "E_PROVIDER_MISSING", provider: "codex") == "Codex is not installed on this machine."
          && AgentProvider.startError(code: "E_ALREADY_AGENT", provider: "agy") != nil
          && AgentProvider.startError(code: "E_UNKNOWN_PROVIDER", provider: "agy")?.contains("Gemini") == true,
          "E_PROVIDER_MISSING, E_ALREADY_AGENT and E_UNKNOWN_PROVIDER have words")
    for (name, text) in [("start errors", AgentProvider.startError(code: "E_UNKNOWN_PROVIDER", provider: "codex") ?? ""),
                         ("brain errors", BrainName.errorText(code: "E_NO_BRAIN") ?? "")] {
        check(!text.contains("\u{2014}") && !text.contains("--") && !text.contains(";") && !text.contains("Pajama"),
              "\(name): no em dash, no semicolon, says Clusty")
    }

    // Requests: Claude keeps the frames every bridge knows, other providers use the ROUND8 frames
    let tcx = frame(.tabCreateAgent(groupId: "g1", cwd: "/Users/x/code/api", provider: "codex", account: "work", resume: true), id: "tx")
    check(tcx?["t"] as? String == "tab.create" && tcx?["provider"] as? String == "codex" && tcx?["account"] as? String == "work"
          && tcx?["resume"] as? Bool == true && tcx?["claude"] == nil && tcx?["command"] == nil,
          "tab.create for Codex carries provider, account and resume, never claude or a command")
    let tga = frame(.tabCreateAgent(groupId: nil, cwd: nil, provider: "agy"), id: "ta")
    check(tga.map { Set($0.keys) } == ["t", "id", "provider"], "tab.create for Gemini without account or resume is {t, id, provider}")
    let ast = frame(.agentStart(sessionId: "sess-2", provider: "codex", account: "work", resume: true), id: "as")
    check(ast?["t"] as? String == "agent.start" && ast?["sessionId"] as? String == "sess-2" && ast?["provider"] as? String == "codex"
          && ast?["resume"] as? Bool == true && ast?["account"] as? String == "work", "agent.start carries sessionId, provider, account and resume")
    let asb = frame(.agentStart(sessionId: "sess-3", provider: "agy"), id: "ab")
    check(asb.map { Set($0.keys) } == ["t", "id", "sessionId", "provider"], "agent.start without account or resume omits them")
    check(ClientRequest.tabCreateAgent(groupId: nil, cwd: nil, provider: "codex").timeout == 60
          && ClientRequest.agentStart(sessionId: "s", provider: "codex").timeout == 30, "agent requests wait as long as Claude's")
    let bg = frame(.agentBrainGet, id: "bg"), bs = frame(.agentBrainSet(provider: "openai", model: "gpt-6.1-terra"), id: "bs")
    let bd = frame(.agentBrainSet(provider: "gemini", model: nil), id: "bd")
    check(bg.map { Set($0.keys) } == ["t", "id"] && bg?["t"] as? String == "agent.brain.get", "agent.brain.get is {t, id}")
    check(bs?["t"] as? String == "agent.brain.set" && bs?["provider"] as? String == "openai" && bs?["model"] as? String == "gpt-6.1-terra"
          && bd.map { Set($0.keys) } == ["t", "id", "provider"], "agent.brain.set carries provider and model, no model means the default")
    providerFrames = ["tabCreateCodex": tcx ?? NSNull(), "tabCreateAgy": tga ?? NSNull(), "agentStart": ast ?? NSNull(),
                      "agentStartBare": asb ?? NSNull(), "brainGet": bg ?? NSNull(), "brainSet": bs ?? NSNull(), "brainSetDefault": bd ?? NSNull(),
                      "providersHello": providersHelloJSON, "brainGetReply": brainGetJSON]

    // Replies
    let tr = try dec.decode(TabCreateReply.self, from: Data(#"{"t":"ok","id":"tx","tabId":"T","sessionId":"S","trusted":true,"cwd":"/Users/x/code/api","account":"work","resume":true,"provider":"codex"}"#.utf8))
    let sr = try dec.decode(ClaudeStartReply.self, from: Data(#"{"t":"ok","id":"as","trusted":true,"cwd":"/Users/x/code/api","account":"main","resume":false,"provider":"agy"}"#.utf8))
    let oldR = try dec.decode(ClaudeStartReply.self, from: Data(#"{"t":"ok","id":"cs","trusted":false,"cwd":"/Users/x"}"#.utf8))
    check(tr.provider == "codex" && tr.account == "work" && sr.provider == "agy" && oldR.provider == nil && oldR.trusted == false,
          "tab.create and agent.start replies carry provider, an older reply has none")

    // Brain
    let br = try dec.decode(BrainReply.self, from: Data(brainGetJSON.utf8))
    check(br.current.displayName == "Claude Haiku 5.5" && br.available.map(\.provider) == ["claude", "openai", "gemini"]
          && br.available[0].needsKey && br.available[0].keyHelp == "Add key: ~/.pajama/keys/anthropic (missing)",
          "agent.brain.get decodes current and available, Claude needs its API key too")
    check(br.available[1].needsKey && br.available[1].keyHelp == "Add key: ~/.pajama/keys/openai (missing)"
          && br.available[1].displayName == "OpenAI GPT 6.1 Terra" && br.available[2].displayName == "Gemini 3.8 Flash",
          "a brain without its key says where the key goes and why, names read as people say them")
    let lossy = try dec.decode(BrainReply.self, from: Data(#"{"current":{"provider":"openai","model":"gpt-6.1-terra"},"available":[{"provider":"openai","model":"gpt-6.1-terra"},{"provider":"mystery","model":"m","needsKey":false},{"provider":"gemini","model":"gemini-3.8-flash","needsKey":false,"keyProblem":"mode\u0007 644"}]}"#.utf8))
    check(lossy.available.map(\.provider) == ["openai", "gemini"] && lossy.available[0].needsKey && lossy.available[1].keyProblem == "mode 644",
          "a brain without needsKey counts as locked, an unknown one is skipped, control characters are dropped")
    check((try? dec.decode(BrainReply.self, from: Data(#"{"current":{"provider":"claude"},"available":[]}"#.utf8))) == nil,
          "a reply without a current model is refused, never shown as a guess")
    check(BrainName.pretty(provider: "claude", model: "claude-sonnet-5-5") == "Claude Sonnet 5.5"
          && BrainName.pretty(provider: "claude", model: "claude-haiku-5-5-20261101") == "Claude Haiku 5.5"
          && BrainName.pretty(provider: "openai", model: "gpt-6.1-terra") == "OpenAI GPT 6.1 Terra",
          "brain names: version pairs, date suffix dropped, provider in front")
    for code in ["E_NEEDS_KEY", "E_UNKNOWN_BRAIN", "E_BAD_MODEL", "E_NO_BRAIN"] {
        check(BrainName.errorText(code: code) != nil, "\(code) has words")
    }
    guard case let .agentStatus(st) = try ServerEvent.decode(Data(#"{"t":"agent.status","state":"thinking","brain":{"provider":"gemini","model":"gemini-3.8-flash"}}"#.utf8)),
          case let .agentStatus(oldSt) = try ServerEvent.decode(Data(#"{"t":"agent.status","state":"idle"}"#.utf8)),
          case let .agentStatus(badSt) = try ServerEvent.decode(Data(#"{"t":"agent.status","state":"idle","brain":{"provider":3}}"#.utf8)) else {
        throw CocoaError(.coderReadCorrupt)
    }
    check(st.brain?.displayName == "Gemini 3.8 Flash" && st.state == "thinking" && oldSt.brain == nil && badSt.brain == nil && badSt.state == "idle",
          "agent.status carries the brain, an older or malformed one still gives the state")

    // Recents per provider: Claude ids unchanged, Codex separate, limits per provider
    let claudeId = ClaudeRecents.id(cwd: "/Users/x/code/a", account: "main")
    let cr = ClaudeRecent(cwd: "/Users/x/code/a", account: "main", at: 1, provider: "claude")
    let xr = ClaudeRecent(cwd: "/Users/x/code/a", account: "main", at: 2, provider: "codex")
    check(cr.id == claudeId && cr.provider == nil && xr.id != claudeId && xr.provider == "codex",
          "a Claude recent keeps its pre-Round-8 id, a Codex one in the same folder is its own recent")
    let stored = try dec.decode(ClaudeRecent.self, from: Data(#"{"id":"\#(claudeId)","cwd":"/Users/x/code/a","account":"main","at":5}"#.utf8))
    check(stored.isClaude && stored.providerId == "claude", "a recent stored before Round 8 reads as Claude")
    let mixed = (1...7).map { ClaudeRecent(cwd: "/Users/x/code/c\($0)", account: nil, at: Double($0), provider: "codex") }
        + (1...7).map { ClaudeRecent(cwd: "/Users/x/code/k\($0)", account: nil, at: Double($0) + 0.5) }
    let mm = ClaudeRecents.merge([], mixed)
    check(mm.filter(\.isClaude).count == 6 && mm.filter { $0.provider == "codex" }.count == 6,
          "merge keeps 6 per provider, so Codex never pushes Claude folders off the watch")
    check(ClaudeRecents.claudeOnly(mm).allSatisfy(\.isClaude) && ClaudeRecents.claudeOnly(mm).count == 6, "the watch and shortcuts get Claude recents only")
    let fx = ClaudeRecents.folders(for: "agy", in: [xr, cr])
    check(fx.count == 1 && fx[0].cwd == "/Users/x/code/a" && fx[0].provider == "agy" && fx[0].account == nil,
          "a provider's folder list borrows other agents' folders once, without their account")
    let seenX = ClaudeRecents.seen(in: t, activity: [:], now: Date(timeIntervalSince1970: 9))
    check(Set(seenX.map(\.providerId)) == ["codex", "claude", "agy"] && seenX.first { $0.provider == "codex" }?.account == "work",
          "tree recents include Codex and Gemini panes with their provider and account")

    // Watch row badge: one optional field, an older phone's snapshot still decodes
    let wt = WatchTab(id: "t1", title: "api", agent: "Codex · gpt-6.2-sol")
    let wtBack = try dec.decode(WatchTab.self, from: try JSONEncoder().encode(wt))
    let wtOld = try dec.decode(WatchTab.self, from: Data(#"{"id":"t1","title":"api"}"#.utf8))
    check(wtBack.agent == "Codex · gpt-6.2-sol" && wtOld.agent == nil, "WatchTab carries the agent badge, an older phone's row has none")
} catch {
    check(false, "ROUND8 provider and brain checks threw \(error)")
}

// MARK: Any-terminal parity: source, canFocus, canNest, capability errors

do {
    let dec = JSONDecoder()
    let tj = ##"{"groups":[{"id":"i:g1","name":"WORK","color":"#FF375F","tabIds":["i:t1"],"windowId":"i:w1","source":"iterm2","canNest":true},{"id":"i:g2","name":"OPS","color":"#32D74B","tabIds":[],"windowId":"i:w1","source":"iterm2","canNest":true},{"id":"p:g1","name":"SIDE","color":"#0A84FF","tabIds":["p:t1"],"windowId":"pty","source":"pty","canNest":true},{"id":"p:g2","name":"MISC","color":"#0A84FF","tabIds":[],"windowId":"pty","source":"pty","canNest":7}],"tabs":[{"id":"i:t1","title":"api","index":0,"sessions":[],"groupId":"i:g1","source":"iterm2"},{"id":"p:t1","title":"blog","index":1,"sessions":[],"groupId":"p:g1","windowId":"pty","source":"pty","canFocus":false},{"id":"p:t2","title":"x","index":2,"sessions":[],"source":["pty"],"canFocus":"no"}]}"##
    let t = try dec.decode(Tree.self, from: Data(tj.utf8))
    check(t.tabs[0].source == "iterm2" && t.tabs[1].source == "pty" && t.groups[2].source == "pty", "source decodes on tabs and groups")
    check(t.tabs[0].focusable && !t.tabs[1].focusable, "canFocus false hides Show on, missing means it can")
    check(t.tabs[2].source == nil && t.tabs[2].canFocus == nil && t.tabs[2].focusable, "a wrong-typed source or canFocus reads as absent")
    check(t.groups[0].canNest == true && t.groups[3].canNest == nil, "canNest decodes, a wrong type reads as absent")
    let old = try dec.decode(Tree.self, from: Data(##"{"groups":[{"id":"g","name":"A","color":"#ffffff","tabIds":["t"]}],"tabs":[{"id":"t","title":"t","index":0,"sessions":[]}]}"##.utf8))
    check(old.tabs[0].source == nil && old.tabs[0].focusable && old.groups[0].source == nil && old.groups[0].canNest == nil,
          "a tree from an older bridge decodes with no source, focusable, no canNest")
    let back = try dec.decode(Tree.self, from: try JSONEncoder().encode(t))
    check(back.tabs[1].canFocus == false && back.groups[2].source == "pty", "source and canFocus survive a round trip (mock snapshot)")

    // Pickers: same source only, missing on either side allowed
    check(GroupRules.moveTargets(for: t.tabs[1], in: t.groups).map(\.id) == ["p:g1", "p:g2"], "a pty tab is offered pty groups only")
    check(GroupRules.moveTargets(for: t.tabs[0], in: t.groups).map(\.id) == ["i:g1", "i:g2"], "an iTerm2 tab is offered iTerm2 groups only")
    check(GroupRules.moveTargets(for: old.tabs[0], in: t.groups).count == 4, "a tab without source (older bridge) is offered every group")
    let none: Set<String> = []
    let nest: Set<String> = [BridgeFeature.groupsNest]
    check(GroupRules.nestTargets(for: t.groups[1], in: t.groups, features: none).map(\.id) == ["i:g1"], "canNest true nests without groups.nest")
    check(GroupRules.nestTargets(for: t.groups[2], in: t.groups, features: none).isEmpty, "a pty group never nests in an iTerm2 group, and MISC (no canNest) is no target without groups.nest")
    check(GroupRules.nestTargets(for: t.groups[2], in: t.groups, features: nest).map(\.id) == ["p:g2"], "pty group nests in a pty group of its window")
    check(GroupRules.nestTargets(for: t.groups[3], in: t.groups, features: none).isEmpty, "no canNest and no groups.nest: no nest targets")
    check(GroupRules.nestTargets(for: old.groups[0], in: old.groups + [TabGroup(id: "g2", name: "B", color: "#ffffff", tabIds: [])], features: nest).map(\.id) == ["g2"],
          "an older bridge with groups.nest nests as before")
    var noNest = t.groups[0]; noNest.canNest = false
    check(!GroupRules.canNest(noNest, features: nest), "canNest false wins over groups.nest")

    // The quiet terminal label on a tab row: only on a machine with more than one source
    check(TerminalSource.label(for: t.tabs[0], in: t.tabs) == "iTerm2" && TerminalSource.label(for: t.tabs[1], in: t.tabs) == "Other terminal",
          "mixed sources: each tab names its terminal")
    var ghostty = t.tabs[1]; ghostty.terminal = "Ghostty"
    check(TerminalSource.label(for: ghostty, in: t.tabs) == "Ghostty", "the bridge's terminal name wins over the generic label")
    let named = try! JSONDecoder().decode(TermTab.self, from: Data(#"{"id":"t","title":"","index":0,"sessions":[],"source":"pty","terminal":"Windows Terminal"}"#.utf8))
    check(named.terminal == "Windows Terminal", "terminal decodes, spaces kept")
    let badName = try! JSONDecoder().decode(TermTab.self, from: Data(#"{"id":"t","title":"","index":0,"sessions":[],"terminal":"x\u0007y"}"#.utf8))
    check(badName.terminal == nil, "a terminal name with control characters is dropped")
    check(TerminalSource.label(for: t.tabs[2], in: t.tabs) == nil, "a tab without source gets no label")
    check(TerminalSource.label(for: t.tabs[1], in: [t.tabs[1], t.tabs[2]]) == nil, "one source on the machine: no label")
    check(TerminalSource.label(for: old.tabs[0], in: old.tabs) == nil, "an older bridge (no source): no label")

    // Capability errors: the bridge's sentence as is, a title, never a raw code
    func err(_ j: String) throws -> (String, String?) {
        guard case let .err(_, m, c) = try ServerEvent.decode(Data(j.utf8)) else { return ("", nil) }
        return (m, c)
    }
    let mismatch = try err(#"{"t":"err","id":"1","error":"That tab is in Ghostty and this group is in iTerm2, so it can't move there.","code":"E_SOURCE_MISMATCH"}"#)
    check(mismatch.0 == "That tab is in Ghostty and this group is in iTerm2, so it can't move there." && mismatch.1 == "E_SOURCE_MISMATCH", "err keeps the bridge's sentence and code")
    check(TerminalErrors.title(code: mismatch.1) == "Can't do that here" && TerminalErrors.title(code: "E_UNSUPPORTED") == "Can't do that here",
          "capability errors get a friendly title")
    check(TerminalErrors.title(code: "E_TARGET_CHANGED") == nil && TerminalErrors.title(code: nil) == nil, "other errors keep the general title")
    check(try err(#"{"t":"err","id":"1","code":"E_UNSUPPORTED"}"#).0 == "This terminal can't do that.", "a code without a sentence reads as a sentence")
    check(try err(#"{"t":"err","id":"1","error":"E_NOT_FOUND","code":"E_NOT_FOUND"}"#).0 == "That tab or group is not there anymore.", "a code sent as the sentence is never shown raw")
    check(try err(#"{"t":"err","id":"1","error":"auth failed"}"#).0 == "auth failed" && (try err(#"{"t":"err","id":"1","code":"E_OTHER"}"#)).0 == "E_OTHER",
          "other errors read as before")
    check(BridgeFeature.groupsAny == "groups.any", "groups.any feature name")
} catch {
    check(false, "any-terminal parity checks threw \(error)")
}

let out: [String: Any] = [
    "fp": o.fingerprint,
    "s": secret.base64URLString,
    "pair": try JSONSerialization.jsonObject(with: pairJSON),
    "sas": o.sas(keys),
    "nonce": nonce, "deviceId": deviceId,
    "authMsg": authMsg, "authSig": try auth.sign(authMsg).base64EncodedString(),
    "approvalId": approvalId, "actionBytesB64": actionBytes.base64EncodedString(),
    "approveMsg": approveMsg, "approveSig": try approval.sign(approveMsg).base64EncodedString(),
    "denyMsg": denyMsg, "denySig": try approval.sign(denyMsg).base64EncodedString(),
    "watchSig": try watch.sign(approveMsg).base64EncodedString(),
    "approveRawSigB64Url": raw.base64URLString,
    "challengeId": challengeId, "macNonce": macNonce,
    "macMsg": macMsg, "macSig": try approval.sign(macMsg).base64EncodedString(),
    "frameRows": frameRows,
    "tabCreateClaude": tabCreateClaude ?? NSNull(),
    "claudeStart": claudeStart ?? NSNull(),
    "claudeResume": claudeResume ?? NSNull(),
    "tabCreateResume": tabCreateResume ?? NSNull(),
    "historyLatest": historyLatest ?? NSNull(),
    "historyOlder": historyOlder ?? NSNull(),
    "agentActive": agentActive ?? NSNull(),
    "agentReset": agentReset ?? NSNull(),
    "agentSay": agentSay ?? NSNull(),
    "takeover": takeoverOut,
    "providers": providerFrames,
]
print(String(decoding: try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]), as: UTF8.self))
exit(failures == 0 ? 0 : 1)
