import Foundation

// The app's real Net/ and Security/ protocol code against a live bridge, with software keys.
// Driven by ios/Tests/Bridge/e2e.ts, which starts the bridge and plays `pajama pair` on the Mac.
// stdout lines are the protocol to the driver: "SAS <code>", "TAB <tabId>", "GROUP <groupId>".
// Touches only the tab and the PAJAMA-TEST group it creates.

func say(_ s: String) { print(s); fflush(stdout) }
func log(_ s: String) { FileHandle.standardError.write(Data("\(s)\n".utf8)) }
func fail(_ s: String) -> Never { log("not ok - \(s)"); exit(1) }

/// Collects pushes so a step can wait for the first one that matches.
final class Events {
    private var backlog: [ServerEvent] = []
    private var waiters: [(id: Int, match: (ServerEvent) -> Bool, cont: CheckedContinuation<ServerEvent, Error>)] = []
    private var n = 0
    var states: [ConnectionState] = []

    func push(_ ev: ServerEvent) {
        if let i = waiters.firstIndex(where: { $0.match(ev) }) { waiters.remove(at: i).cont.resume(returning: ev) }
        else { backlog.append(ev) }
    }

    func wait(_ what: String, timeout: Double = 30, _ match: @escaping (ServerEvent) -> Bool) async throws -> ServerEvent {
        if let i = backlog.firstIndex(where: match) { return backlog.remove(at: i) }
        n += 1
        let id = n
        return try await withCheckedThrowingContinuation { cont in
            waiters.append((id, match, cont))
            Task {
                try? await Task.sleep(for: .seconds(timeout))
                if let i = self.waiters.firstIndex(where: { $0.id == id }) {
                    self.waiters.remove(at: i).cont.resume(throwing: BridgeError.server("timeout waiting for \(what)"))
                }
            }
        }
    }
}

func strip(_ s: String) -> String { s.replacingOccurrences(of: "\u{1b}\\[[0-9;?]*[A-Za-z]", with: "", options: .regularExpression) }

func frameHas(_ ev: ServerEvent, _ sid: String, _ line: String) -> Bool {
    guard case let .frame(f) = ev, f.sessionId == sid else { return false }
    return strip(f.ansi).components(separatedBy: "\r\n").contains { $0.trimmingCharacters(in: .whitespaces) == line }
}

var step = 0
func ok(_ s: String) { step += 1; log("ok \(step) - \(s)") }

guard CommandLine.arguments.count >= 2 else { fail("usage: bridge-e2e <pajama://pair URL>") }

do {
    // Pairing exactly like PairingView/AppModel: parse the QR, three keys, SAS, `pair`.
    let offer = try PairingOffer(string: CommandLine.arguments[1])
    ok("parsed the pairing link for \(offer.host)")
    let auth = SoftwareSigningKey(), approval = SoftwareSigningKey(), watch = SoftwareSigningKey()
    let keys = PairKeys(pubkey: auth.publicKeyX963, approval: approval.publicKeyX963, watch: watch.publicKeyX963)
    let sas = offer.sas(keys)
    say("SAS \(sas)")
    let deviceId = try await BridgeClient.pair(offer: offer, name: "PAJAMA-TEST swift harness", keys: keys)
    ok("paired over the pinned socket after the Mac confirmed SAS \(sas), deviceId \(deviceId.prefix(8))...")

    // Auth with the app's BridgeClient (MagicDNS host first, pinned fingerprint).
    let paired = PairedMac(host: offer.host, ip: offer.ip, port: offer.port, fingerprint: offer.fingerprint,
                           deviceId: deviceId, pairedAt: Date())
    let events = Events()
    let client = BridgeClient(paired: paired) { (auth, false) }
    client.onEvent = { events.push($0) }
    client.onState = { events.states.append($0) }
    client.start()
    for _ in 0..<100 where !(events.states.last?.isOnline ?? false) { try await Task.sleep(for: .milliseconds(100)) }
    guard events.states.last?.isOnline == true else { fail("not online, states \(events.states)") }
    guard client.sessionToken != nil else { fail("no session token") }
    ok("authenticated with pajama-auth-v1, state online, session token stored")

    _ = try await events.wait("tree push after auth") { if case .tree = $0 { true } else { false } }
    let tree = try await client.request(.snapshot, as: Tree.self)
    guard !tree.tabs.isEmpty else { fail("snapshot has no tabs") }
    ok("snapshot decodes as Tree: \(tree.tabs.count) tabs, \(tree.groups.count) groups")

    let tab = try await client.request(.tabCreate(groupId: nil, cwd: nil, command: "echo pajama-swift-hi", profile: nil), as: TabCreateReply.self)
    guard let tabId = tab.tabId, let sid = tab.sessionId else { fail("tab.create reply without ids") }
    say("TAB \(tabId)")
    struct GroupReply: Decodable { var groupId: String }
    let grp = try await client.request(.groupCreate(name: "PAJAMA-TEST", color: "#7f5af0", tabIds: [tabId]), as: GroupReply.self)
    say("GROUP \(grp.groupId)")
    ok("created tab \(tabId) inside group PAJAMA-TEST")

    _ = try await events.wait("tree with PAJAMA-TEST") {
        if case let .tree(t) = $0 { t.groups.contains { $0.id == grp.groupId && $0.tabIds.contains(tabId) } } else { false }
    }
    ok("tree push decodes with our group and tab")

    client.send(.subscribe(sessionId: sid))
    guard case let .frame(live) = try await events.wait("frame with pajama-swift-hi", { frameHas($0, sid, "pajama-swift-hi") })
    else { fail("not a frame") }
    let rows = live.plainRows
    guard rows.count == live.rows, rows.contains("pajama-swift-hi") || rows.contains(where: { $0.hasPrefix("pajama-swift-hi") }),
          rows.contains(where: { $0.trimmingCharacters(in: .whitespaces).isEmpty }) else {
        fail("plainRows: \(rows.count) rows for \(live.rows), blank rows kept \(rows.contains { $0.isEmpty })")
    }
    ok("subscribed, frame decodes, plainRows gives all \(live.rows) visible rows with blanks kept")

    _ = try await client.request(.input(sessionId: sid, text: "echo pajama-swift-input"))
    _ = try await client.request(.key(sessionId: sid, key: .enter))
    _ = try await events.wait("input echo") { frameHas($0, sid, "pajama-swift-input") }
    ok("input + key enter reach the shell")

    // Watch quick-reply path: requireClaude without expect is refused outright.
    do {
        _ = try await client.request(.input(sessionId: sid, text: "pajama-swift-never", requireClaude: true))
        fail("requireClaude without expect was accepted")
    } catch let e as BridgeError {
        guard e.code == "E_EXPECT_REQUIRED" else { fail("no-expect refusal code \(e.code ?? "nil"): \(e.localizedDescription)") }
    }
    // Our tab is a plain shell, so requireClaude + expect must refuse and write nothing.
    do {
        _ = try await client.request(.input(sessionId: sid, text: "pajama-swift-never", requireClaude: true, expect: "idle"))
        fail("requireClaude input to a shell was accepted")
    } catch let e as BridgeError {
        guard e.code == "E_TARGET_CHANGED" else { fail("requireClaude refusal code \(e.code ?? "nil"): \(e.localizedDescription)") }
    }
    do {
        _ = try await client.request(.key(sessionId: sid, key: .esc, requireClaude: true, expect: "waiting",
                                          dialogHash: String(repeating: "0", count: 64)))
        fail("requireClaude key to a shell was accepted")
    } catch let e as BridgeError {
        guard e.code == "E_TARGET_CHANGED" else { fail("requireClaude key refusal code \(e.code ?? "nil")") }
    }
    let lines = try await client.request(.scrollback(sessionId: sid, lines: 50), as: ScrollbackReply.self).lines
    guard !lines.contains(where: { strip($0).contains("pajama-swift-never") }) else { fail("refused quick reply was typed anyway") }
    ok("requireClaude: no expect refused (E_EXPECT_REQUIRED), input/key with expect to a shell refused (E_TARGET_CHANGED), nothing typed")

    // The watch scope: the iPhone in the background, signed with the watch key, no Face ID.
    let wEvents = Events()
    let wClient = BridgeClient(paired: paired) { (watch, true) }
    wClient.onEvent = { wEvents.push($0) }
    wClient.onState = { wEvents.states.append($0) }
    wClient.start()
    for _ in 0..<100 where !(wEvents.states.last?.isOnline ?? false) { try await Task.sleep(for: .milliseconds(100)) }
    guard wEvents.states.last?.isOnline == true, wClient.watchScoped else { fail("watch scope not online, states \(wEvents.states)") }
    guard wClient.sessionToken == nil else { fail("watch scope got a session token") }
    let wTree = try await wClient.request(.snapshot, as: Tree.self)
    guard wTree.tabs.contains(where: { $0.id == tabId }) else { fail("watch scope snapshot misses our tab") }
    for (name, req) in [("plain input", ClientRequest.input(sessionId: sid, text: "pajama-watch-never")),
                        ("tab.close", .tabClose(tabId: tabId)), ("token.refresh", .tokenRefresh),
                        ("shell tab", .tabCreate(groupId: nil, cwd: nil, command: "echo x", profile: nil))] {
        do {
            _ = try await wClient.request(req)
            fail("watch scope allowed \(name)")
        } catch let e as BridgeError {
            guard e.code == "E_NEEDS_FACE_ID" else { fail("watch scope \(name) refusal code \(e.code ?? "nil")") }
        }
    }
    // stt passes the watch scope and reaches the bridge, which has no OpenAI key in this throwaway home.
    do {
        _ = try await wClient.request(.stt(audio: "QUFD", format: "m4a"))
        fail("stt without an OpenAI key answered ok")
    } catch let e as BridgeError {
        guard e.code == "E_STT", "\(e)".contains("key missing") else { fail("stt refusal \(e) code \(e.code ?? "nil")") }
    }
    wClient.stop()
    // The identity key must not pass as the watch key, and the watch key not as the identity key.
    let swapped = BridgeClient(paired: paired) { (auth, true) }
    let sEvents = Events()
    swapped.onState = { sEvents.states.append($0) }
    swapped.start()
    try await Task.sleep(for: .seconds(3))
    guard !(sEvents.states.contains { $0.isOnline }) else { fail("identity key accepted as the watch key") }
    swapped.stop()
    let wLines = try await client.request(.scrollback(sessionId: sid, lines: 50), as: ScrollbackReply.self).lines
    guard !wLines.contains(where: { strip($0).contains("pajama-watch-never") }) else { fail("watch scope typed into a shell") }
    ok("watch scope: online without a token, snapshot works, plain input, tab.close, token.refresh and a shell tab refused (E_NEEDS_FACE_ID), stt reaches the bridge (E_STT without a key), wrong key refused")

    _ = try await client.request(.tabClose(tabId: tabId))
    ok("closed our tab")
    client.stop()
    exit(0)
} catch {
    fail("\(error.localizedDescription) (\(error))")
}
