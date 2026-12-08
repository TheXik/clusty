import CryptoKit
import Foundation

// v2 relay protocol in Swift (CryptoKit only) against the spec and the reference client.
// 1. docs/relay-protocol.md section 12 reference vectors.
// 2. The cacophony Noise_XK_25519_ChaChaPoly_SHA256 vector, handshake and transport.
// 3. A transcript made by relay/client (fixture.ts, argv[1]): QR, handshake bytes, chunked transport both
//    ways across a rekey, push, SAS and the v2 auth string, all byte for byte.
// 4. Prints a JSON case (Swift-made admission signature, pairing payload, sealed push) that verify.ts
//    checks with relay/client.
// Run: ios/Tests/Relay/run.sh

nonisolated(unsafe) var failures = 0
func check(_ ok: Bool, _ name: String) {
    FileHandle.standardError.write(Data("\(ok ? "PASS" : "FAIL") \(name)\n".utf8))
    if !ok { failures += 1 }
}

func hex(_ d: Data) -> String { RelayBytes.hex(d) }
func unhex(_ s: String) -> Data { try! RelayBytes.fromHex(s) }
func fill(_ n: Int, _ b: UInt8) -> Data { Data(repeating: b, count: n) }
func x25519(_ secret: Data) -> Curve25519.KeyAgreement.PrivateKey { try! Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secret) }
func throwsError(_ f: () throws -> Void) -> Bool { do { try f(); return false } catch { return true } }

// MARK: 1. Section 12 reference vectors

let bridgeStatic = x25519(fill(32, 0x11))
let phoneStatic = x25519(fill(32, 0x22))
let pid = fill(16, 0x33)
let s = fill(32, 0x44)
let roomSecret = fill(32, 0x55)
let nonce = fill(32, 0x66)
let rs = bridgeStatic.publicKey.rawRepresentation
let room = try RelayKeys.roomId(rs: rs, pid: pid)
let keys = try RelayKeys.roomKeys(roomSecret: roomSecret, room: room)
let inputs = RelayPairInputs(name: "Test iPhone", pubkey: Data([4]) + fill(64, 1), approvalPubkey: Data([4]) + fill(64, 2),
                             watchApprovalPubkey: Data([4]) + fill(64, 4), roomSecret: roomSecret)

check(hex(rs) == "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13", "vector: rs (bridge static public)")
check(hex(phoneStatic.publicKey.rawRepresentation) == "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20", "vector: phone static public")
check(hex(room) == "c8e4afa0c918d56531344ae6ea1a7779d33380c839003811a559b3aa980b3566", "vector: roomId")
check(hex(try RelayKeys.bridgeAdmitKey(bridgeStaticSecret: fill(32, 0x11), room: room).verifier)
      == "4cfc93c46ddcd414aee58ac612bd1dda73fcb7fe994bb44354ce4c068560b425", "vector: bridge verifier")
check(hex(try RelayKeys.pairAdmitKey(s: s, room: room).verifier) == "6b156e643a9853398b76fa839e476c05bd06776cedaac0878133e4cd2a4830e4", "vector: pairing verifier")
check(hex(keys.phoneAdmit.verifier) == "0b6fb49df1715544714279dd1437a08bebc98fc3143f966e306e57bac542a045", "vector: phone verifier")
check(hex(keys.pushEncKey) == "1184af6bead076d89bebe5ced27e547176be5e69386e7c9eee9d7c51643ea08a", "vector: pushEncKey")
check(hex(keys.collapseKey) == "37f2b0363e4fd5e375032c4007dc62b9a27f7e9dd4cf6a4f55e15eb71e5fa3ff", "vector: collapseKey")
let admitMsg = try RelayKeys.admitMessage(role: .phone, nonce: nonce, room: room)
check(hex(admitMsg) == "000f636c757374792f76322061646d6974000570686f6e65" + "0020" + String(repeating: "66", count: 32) + "0020" + hex(room),
      "vector: admission message (role phone)")
let specSig = unhex("00dfffb1ca72d94f5a4cfbfd7e241cc9c5f89af4fd98a2394223ca180b4cfa63e5db48c2cb49e57e4730a551c31be456456bd9799a1ba82ae8b0b1bf7f0f4f09")
check(RelayKeys.verifyAdmission(verifier: keys.phoneAdmit.verifier, role: .phone, nonce: nonce, room: room, sig: specSig),
      "vector: the spec's admission signature verifies under the derived phone key")
let swiftSig = try keys.phoneAdmit.signAdmission(role: .phone, nonce: nonce, room: room)
check(swiftSig.count == 64 && RelayKeys.verifyAdmission(verifier: keys.phoneAdmit.verifier, role: .phone, nonce: nonce, room: room, sig: swiftSig),
      "CryptoKit admission signature verifies (byte equality not required, CryptoKit may randomize)")
check(!RelayKeys.verifyAdmission(verifier: keys.phoneAdmit.verifier, role: .bridge, nonce: nonce, room: room, sig: swiftSig),
      "admission signature is bound to the role")
check(try RelayPairing.mac(s: s, pid: pid, rs: rs, phoneStatic: phoneStatic.publicKey.rawRepresentation, inputs).base64EncodedString()
      == "FOkmVcECbDu0zZoM0a6jUdPR7k7wMpSz4NfyNrstkgg=", "vector: pairing mac")
check(RelayKeys.sas(handshakeHash: fill(32, 0x77)) == "715799", "vector: SAS of h = 32 x 0x77")
let specCt = "AoiIiIiIiIiIiIiIiD8NgynK6AtcDZjhHtIxCh9oscpUKmEOJ7n1hiJDxvjfMuFy5JS-Br2JQEdAXSIFx8u8fbR1_e-vDU0V3xvlrQ"
check(try RelayPush.seal(pushEncKey: keys.pushEncKey, room: room, plaintext: Data(#"{"title":"A terminal needs you","body":"Tab 2"}"#.utf8),
                         nonce: fill(12, 0x88)) == specCt, "vector: sealed push ct")
let opened = RelayPush.open(specCt, rooms: [RelayPushKey(room: fill(32, 9), pushEncKey: keys.pushEncKey),
                                            RelayPushKey(room: room, pushEncKey: fill(32, 1)),
                                            RelayPushKey(room: room, pushEncKey: keys.pushEncKey)])
check(opened == RelayPushContent(title: "A terminal needs you", body: "Tab 2"), "push opens with the right room key after two wrong ones")
check(RelayPush.collapseId(collapseKey: keys.collapseKey, key: "done:session-1") == "BwnpkIjTECj8yAnui3szoA", "vector: collapseId")
check(RelayKeys.authMessage(nonce: "n0", handshakeHash: fill(32, 0xab), deviceId: "dev1") == "clusty-auth-v2|n0|\(String(repeating: "ab", count: 32))|dev1",
      "v2 auth string binds hex(h)")
check(RelayKeys.watchAuthMessage(nonce: "n0", handshakeHash: fill(32, 0xab), deviceId: "dev1").hasPrefix("clusty-watch-auth-v2|n0|"), "v2 watch auth prefix")

// MARK: Primitives

check(throwsError { _ = try Noise.dh(phoneStatic, Data(count: 32)) }, "x25519 refuses the zero key")
check(throwsError { _ = try Noise.dh(phoneStatic, unhex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800")) }, "x25519 refuses an order-8 key")
do {
    var a = NoiseCipher(key: fill(32, 7))
    var b = NoiseCipher(key: fill(32, 7))
    try a.rekey()
    let ct = try a.encrypt(ad: Data(), Data("x".utf8))
    check(throwsError { _ = try b.decrypt(ad: Data(), ct) }, "rekey changes the key")
    check(a.nonce == 1 && b.nonce == 0, "rekey keeps the counter, a failed decrypt does not advance it")
}

// MARK: 2. Cacophony XK vector

do {
    let prologue = unhex("4a6f686e2047616c74")
    let messages: [(String, String)] = [
        ("4c756477696720766f6e204d69736573", "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944a3785af283c991bab613473804356ef6931f83acf64f99c274b93570857cfc5e"),
        ("4d757272617920526f746862617264", "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088433a4534805fa9fe4eb8343ace6609160c767ad9b832e8eea1d9b7a2111818dd"),
        ("462e20412e20486179656b", "5d8e67b9c1b8e36f5dc674bc5cd2ce243fb5d1710fa57de0370da7cc979015398eaad94603b05498ba9a613d2fd923dcaa6fd4288dfd8d70f419bf737efb4cd37f5da37ebb728849318c82"),
        ("4361726c204d656e676572", "3205e1265f809505e6edc092839d3156745d2abafbfd946b261e41"),
        ("4a65616e2d426170746973746520536179", "470bcb1ae099555ff0d729500df550418d6ee5149d9e40bd2f4c6b3d263cc818d5"),
        ("457567656e2042f6686d20766f6e2042617765726b", "d7187ed9d217ba6e91cf596e4871012ccedf7b5bed0d4cb8f7affb020fa17a95a23371e0f6"),
    ]
    let respStatic = x25519(unhex("4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893"))
    check(hex(respStatic.publicKey.rawRepresentation) == "31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62", "cacophony: responder static public")
    var ini = try XKHandshake(initiator: true, prologue: prologue, s: x25519(unhex("e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1")),
                              rs: respStatic.publicKey.rawRepresentation,
                              e: x25519(unhex("893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a")))
    var res = try XKHandshake(initiator: false, prologue: prologue, s: respStatic,
                              e: x25519(unhex("bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b")))
    for i in 0..<3 {
        let (pl, ct) = messages[i]
        let out: Data
        let back: Data
        if i % 2 == 0 {
            out = try ini.writeMessage(unhex(pl))
            back = try res.readMessage(out)
        } else {
            out = try res.writeMessage(unhex(pl))
            back = try ini.readMessage(out)
        }
        check(hex(out) == ct, "cacophony: handshake message \(i + 1) bytes")
        check(hex(back) == pl, "cacophony: handshake message \(i + 1) payload")
    }
    var a = try ini.finish()
    var b = try res.finish()
    check(hex(a.handshakeHash) == "cefffc5d1074126cc980ebfe902587ff36ba61dc77d4447ebe0f96dc22ae59d7", "cacophony: initiator handshake hash")
    check(hex(b.handshakeHash) == "cefffc5d1074126cc980ebfe902587ff36ba61dc77d4447ebe0f96dc22ae59d7", "cacophony: responder handshake hash")
    check(hex(b.remoteStatic) == hex(x25519(unhex("e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1")).publicKey.rawRepresentation),
          "cacophony: responder learns the initiator static")
    for i in 3..<messages.count {
        let (pl, ct) = messages[i]
        let out: Data
        let back: Data
        if i % 2 == 0 {
            out = try a.send.encrypt(ad: Data(), unhex(pl))
            back = try b.recv.decrypt(ad: Data(), out)
        } else {
            out = try b.send.encrypt(ad: Data(), unhex(pl))
            back = try a.recv.decrypt(ad: Data(), out)
        }
        check(hex(out) == ct && hex(back) == pl, "cacophony: transport message \(i + 1)")
    }
} catch {
    check(false, "cacophony threw \(error)")
}

// MARK: Random keys, both roles in Swift: tamper, unknown type, wrong rs, wrong prologue

func swiftPair(chunk: Int = NoiseTransport.maxChunkData) throws -> (phone: RelayPhoneSession, bridge: NoiseTransport) {
    let bs = Curve25519.KeyAgreement.PrivateKey()
    let ps = Curve25519.KeyAgreement.PrivateKey()
    let p = Data((0..<16).map { _ in UInt8.random(in: 0...255) })
    let rm = try RelayKeys.roomId(rs: bs.publicKey.rawRepresentation, pid: p)
    let session = RelayPhoneSession(room: rm, admitKey: try AdmitKey(seed: fill(32, 3)), rs: bs.publicKey.rawRepresentation, pid: p,
                                    staticKey: ps, chunkSize: chunk)
    _ = try session.receiveText(#"{"t":"challenge","v":2,"nonce":"\#(RelayBytes.b64url(fill(32, 1)))"}"#)
    let acts = try session.receiveText(#"{"t":"ready","v":2,"role":"phone","ch":7,"bridge":true}"#)
    guard case let .sendBinary(m1) = acts.last else { throw NoiseError.notComplete }
    var res = try XKHandshake(initiator: false, prologue: Noise.clustyPrologue(pid: p), s: bs)
    _ = try res.readMessage(m1)
    let after = try session.receiveBinary(try res.writeMessage())
    guard case let .sendBinary(m3) = after.first else { throw NoiseError.notComplete }
    _ = try res.readMessage(m3)
    return (session, NoiseTransport(try res.finish()))
}

do {
    var (phone, bridge) = try swiftPair()
    let ok = try bridge.encodeJSON(Data(#"{"t":"ping"}"#.utf8))
    check(try phone.receiveBinary(ok[0]) == [.message(Data(#"{"t":"ping"}"#.utf8))], "Swift responder to Swift initiator: one message")
    var bad = try bridge.encodeJSON(Data(#"{"t":"ping"}"#.utf8))[0]
    bad[3] ^= 1
    check(throwsError { _ = try phone.receiveBinary(bad) }, "a tampered frame is fatal")
    check(!phone.isSecure, "after a fatal frame the session is gone")

    (phone, bridge) = try swiftPair()
    let t5 = try bridge.encode(type: 0x05, Data("x".utf8))
    check(throwsError { _ = try phone.receiveBinary(t5[0]) }, "an unknown frame type is fatal")

    (phone, bridge) = try swiftPair()
    let notJSON = try bridge.encode(type: 0x01, Data("{nope".utf8))
    check(throwsError { _ = try phone.receiveBinary(notJSON[0]) }, "invalid JSON is fatal")
    (phone, bridge) = try swiftPair()
    let notUTF8 = try bridge.encode(type: 0x01, Data([0x22, 0xff, 0x22]))
    check(throwsError { _ = try phone.receiveBinary(notUTF8[0]) }, "invalid UTF-8 is fatal")

    // Small chunks both ways.
    (phone, bridge) = try swiftPair(chunk: 64)
    let big = Data(("{\"a\":\"" + String(repeating: "z", count: 1000) + "\"}").utf8)
    let up = try phone.encrypt(json: big)
    check(up.count == Int((Double(big.count) / 64).rounded(.up)), "phone chunks by the configured size")
    var got: Data?
    for f in up { if let m = try bridge.decodeJSON(f) { got = m } }
    check(got == big, "bridge reassembles the phone's chunks")

    // Wrong responder static or a different prologue: message 1 fails at the responder.
    let bs = Curve25519.KeyAgreement.PrivateKey()
    var ini = try XKHandshake(initiator: true, prologue: Noise.clustyPrologue(pid: fill(16, 1)), s: Curve25519.KeyAgreement.PrivateKey(),
                              rs: Curve25519.KeyAgreement.PrivateKey().publicKey.rawRepresentation)
    var res = try XKHandshake(initiator: false, prologue: Noise.clustyPrologue(pid: fill(16, 1)), s: bs)
    let m1 = try ini.writeMessage()
    check(throwsError { _ = try res.readMessage(m1) }, "a wrong pinned rs fails at message 1")
    var ini2 = try XKHandshake(initiator: true, prologue: Noise.clustyPrologue(pid: fill(16, 2)), s: Curve25519.KeyAgreement.PrivateKey(), rs: bs.publicKey.rawRepresentation)
    var res2 = try XKHandshake(initiator: false, prologue: Noise.clustyPrologue(pid: fill(16, 1)), s: bs)
    let m1b = try ini2.writeMessage()
    check(throwsError { _ = try res2.readMessage(m1b) }, "a different pid (prologue) fails at message 1")

    // Bridge down and up: the phone drops the session and starts a fresh handshake.
    (phone, bridge) = try swiftPair()
    let down = try phone.receiveText(#"{"t":"bridge","up":false}"#)
    check(down == [.bridgeDown] && !phone.isSecure, "bridge up:false ends the Noise session")
    let upAgain = try phone.receiveText(#"{"t":"bridge","up":true}"#)
    if case let .sendBinary(m) = upAgain.last { check(m.count == 48, "bridge up:true starts a new handshake (48-byte message 1)") }
    else { check(false, "bridge up:true starts a new handshake (48-byte message 1)") }
    check(throwsError { _ = try RelayPhoneSession(room: room, admitKey: keys.phoneAdmit, rs: rs, pid: pid, staticKey: phoneStatic).receiveBinary(Data([1])) },
          "a binary frame before ready is refused")
} catch {
    check(false, "Swift pair checks threw \(error)")
}

// MARK: QR v2 refusals (independent of the transcript)

do {
    let now = 1_800_000_000
    func url(_ relay: String = "wss%3A%2F%2Frelay.example.com", v: String = "2", pidV: String = RelayBytes.b64url(pid), exp: Int = 1_800_000_300, extra: String = "") -> String {
        "clusty://pair?v=\(v)&relay=\(relay)&rs=\(RelayBytes.b64url(rs))&pid=\(pidV)&s=\(RelayBytes.b64url(s))&exp=\(exp)\(extra)"
    }
    let o = try RelayPairOffer(string: url(), now: now)
    check(o.rs == rs && o.pid == pid && o.s == s && o.exp == 1_800_000_300 && o.relay.absoluteString == "wss://relay.example.com", "QR v2 parses")
    check(o.connectURL.absoluteString == "wss://relay.example.com/v2/connect", "connect URL is <relay>/v2/connect")
    check(o.room == room, "QR room id equals the derived room id")
    func refused(_ u: String, _ e: RelayPairError, _ name: String) {
        do { _ = try RelayPairOffer(string: u, now: now); check(false, name) } catch { check(error as? RelayPairError == e, name) }
    }
    do { _ = try RelayPairOffer(string: url(), now: now + 301); check(false, "QR refused after exp") } catch { check(error as? RelayPairError == .expired, "QR refused after exp") }
    do { _ = try RelayPairOffer(string: url(), now: now - 400); check(false, "QR refused when exp is too far") } catch { check(error as? RelayPairError == .expiryTooFar, "QR refused when exp is too far") }
    refused(url(v: "1"), .unsupportedVersion, "QR v=1 under clusty:// refused")
    refused(url(pidV: RelayBytes.b64url(fill(15, 1))), .badField("pid"), "15-byte pid refused")
    refused(url(pidV: RelayBytes.b64url(pid) + "="), .badField("pid"), "padded base64 refused")
    refused(url(extra: "&s=\(RelayBytes.b64url(s))"), .missingOrRepeated("s"), "repeated s refused")
    refused(url("https%3A%2F%2Frelay.example.com"), .badRelay, "https relay refused")
    refused(url("ws%3A%2F%2Frelay.example.com"), .badRelay, "ws relay refused off localhost")
    refused(url("wss%3A%2F%2Frelay.example.com%3Fx%3D1"), .badRelay, "relay with a query refused")
    refused(url("wss%3A%2F%2Fu%3Ap%40relay.example.com"), .badRelay, "relay with user info refused")
    check((try? RelayPairOffer(string: url("ws%3A%2F%2F127.0.0.1%3A8787"), now: now)) != nil, "ws://127.0.0.1 accepted for development")
    refused(url().replacingOccurrences(of: "clusty://", with: "pajama://"), .notAPairingLink, "pajama:// is not a v2 link")
    check(RelayPairOffer.isV2(url()) && !RelayPairOffer.isV2("pajama://pair?h=x"), "v2 links are told apart from v1 links")
    // The v1 Tailscale QR still parses with the v1 parser.
    let v1 = "pajama://pair?h=mac.tail0000.ts.net&ip=100.100.1.2&p=7878&fp=\(String(repeating: "ab", count: 32))&s=\(RelayBytes.b64url(s))&exp=\(Int(Date().timeIntervalSince1970) + 120)"
    check((try? PairingOffer(string: v1)) != nil, "v1 pajama:// QR still parses")
}

check(RelayPairing.fitName(String(repeating: "é", count: 80)).utf8.count == 100, "device name cut to 100 UTF-8 bytes on a character boundary")
check(throwsError { try RelayPairing.check(RelayPairInputs(name: "x", pubkey: inputs.pubkey, approvalPubkey: inputs.pubkey,
                                                            watchApprovalPubkey: inputs.watchApprovalPubkey, roomSecret: roomSecret)) },
      "pairing payload refuses two equal SE keys")

// MARK: Stored machine records: a direct record from before v2 still decodes, a relay one pins its id

do {
    let old = #"{"host":"mac.tail0000.ts.net","ip":"100.100.1.2","port":7878,"fingerprint":"\#(String(repeating: "ab", count: 32))","deviceId":"d1","pairedAt":0}"#
    let m = try JSONDecoder().decode(PairedMac.self, from: Data(old.utf8))
    check(m.relay == nil && !m.isRelay && m.machineId == String(repeating: "ab", count: 8), "a direct record without relay fields decodes, id from the certificate")
    var r = m
    r.relay = RelayLinkInfo(relay: "wss://relay.example.com", rs: RelayBytes.b64url(rs), pid: RelayBytes.b64url(pid), machineId: "0123456789abcdef")
    let back = try JSONDecoder().decode(PairedMac.self, from: try JSONEncoder().encode(r))
    check(back.isRelay && back.machineId == "0123456789abcdef" && back.relay == r.relay, "a relay record round-trips and uses its pinned machine id")
    check(RelayLinkInfo.isMachineId("0123456789abcdef") && !RelayLinkInfo.isMachineId("0123456789ABCDEF") && !RelayLinkInfo.isMachineId("abc"),
          "only 16 lowercase hex is taken as a machine id")
    check(RelayRoomSecrets.account(slot: "") == "relay-room" && RelayRoomSecrets.account(slot: "0a1b2c3d") == "relay-room.0a1b2c3d",
          "room secrets live per slot")
} catch {
    check(false, "machine record checks threw \(error)")
}

// MARK: 3. Transcript from the reference client

let fixture = try JSONSerialization.jsonObject(with: try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))) as! [String: Any]
func fx(_ k: String) -> String { fixture[k] as! String }

let offer = try RelayPairOffer(string: fx("qr"), now: fixture["now"] as! Int)
check(offer.rs == rs && offer.pid == pid && offer.s == s && offer.relay.absoluteString == "wss://relay.example.com/base", "transcript: reference QR parses")
check(offer.connectURL.absoluteString == "wss://relay.example.com/base/v2/connect", "transcript: connect URL keeps the relay path")
check(hex(room) == fx("room") && hex(keys.pushEncKey) == fx("pushEncKey") && hex(keys.collapseKey) == fx("collapseKey")
      && hex(keys.phoneAdmit.verifier) == fx("phoneVerifier"), "transcript: room id and room keys")

let payload3 = unhex(fx("payload3"))
let session = RelayPhoneSession(room: room, admitKey: keys.phoneAdmit, rs: offer.rs, pid: offer.pid, staticKey: phoneStatic,
                                payload3: payload3, fixedEphemeral: x25519(fill(32, 0xa1)))
let auth = try session.receiveText(#"{"t":"challenge","v":2,"nonce":"\#(RelayBytes.b64url(nonce))"}"#)
if case let .sendText(t) = auth.first,
   let j = try? JSONSerialization.jsonObject(with: Data(t.utf8)) as? [String: Any],
   j["t"] as? String == "auth", j["v"] as? Int == 2, let sigS = j["sig"] as? String, let sig = try? RelayBytes.fromB64urlStrict(sigS) {
    check(RelayKeys.verifyAdmission(verifier: keys.phoneAdmit.verifier, role: .phone, nonce: nonce, room: room, sig: sig),
          "transcript: auth reply is {t:auth, v:2, sig} and verifies")
} else {
    check(false, "transcript: auth reply is {t:auth, v:2, sig} and verifies")
}
check(try session.receiveText(#"{"t":"challenge","v":2,"nonce":"\#(RelayBytes.b64url(nonce))"}"#).isEmpty, "only one auth attempt per socket")
let ready = try session.receiveText(#"{"t":"ready","v":2,"role":"phone","ch":5,"bridge":true}"#)
check(ready.first == .admitted(bridgeOnline: true) && ready.last == .sendBinary(unhex(fx("m1"))), "transcript: message 1 byte for byte")
let afterM2 = try session.receiveBinary(unhex(fx("m2")))
check(afterM2.first == .sendBinary(unhex(fx("m3"))), "transcript: message 3 with the pairing payload byte for byte")
check(afterM2.last == .secure(handshakeHash: unhex(fx("h"))), "transcript: handshake hash")
check(RelayKeys.sas(handshakeHash: unhex(fx("h"))) == fx("sas"), "transcript: SAS (\(fx("sas")))")
check(RelayKeys.authMessage(nonce: "n-1", handshakeHash: unhex(fx("h")), deviceId: "dev-1") == fx("auth"), "transcript: v2 auth string")

let downMsgs = fixture["down"] as! [String]
let downFrames = fixture["downFrames"] as! [[String]]
var downOK = true
var downCount = 0
for (i, frames) in downFrames.enumerated() {
    var got: [RelayPhoneSession.Action] = []
    for f in frames { got += try session.receiveBinary(unhex(f)) }
    if got != [.message(Data(downMsgs[i].utf8))] { downOK = false; FileHandle.standardError.write(Data("  down message \(i) differs\n".utf8)); break }
    downCount += frames.count
}
check(downOK && downFrames[1].count > 1, "transcript: \(downCount) bridge frames decode, chunked and across a rekey")
let upMsgs = fixture["up"] as! [String]
let upFrames = fixture["upFrames"] as! [[String]]
var upOK = true
var upCount = 0
for (i, m) in upMsgs.enumerated() {
    let mine = try session.encrypt(json: Data(m.utf8)).map(hex)
    if mine != upFrames[i] { upOK = false; FileHandle.standardError.write(Data("  up message \(i) differs\n".utf8)); break }
    upCount += mine.count
}
check(upOK && upFrames.last!.count > 1, "transcript: \(upCount) phone frames equal the reference byte for byte, chunked and across a rekey")

let pushJSON = try JSONSerialization.data(withJSONObject: fixture["push"]!)
let wantPush = try JSONDecoder().decode(RelayPushContent.self, from: pushJSON)
let gotPush = RelayPush.open(fx("sealed"), rooms: [RelayPushKey(room: fill(32, 1), pushEncKey: fill(32, 2)), RelayPushKey(room: room, pushEncKey: keys.pushEncKey)])
check(gotPush == wantPush && gotPush?.quiet == true && gotPush?.ids?["tabId"] == "w3", "transcript: push sealed by the reference opens in Swift")
check(RelayPush.collapseId(collapseKey: keys.collapseKey, key: "done:s1") == fx("collapse"), "transcript: collapseId")

// MARK: 3b. Prompt alerts (security audit finding 2)

do {
    let h = String(repeating: "ab", count: 32)
    typealias I = PromptPush.Info
    func d(_ p: I?, _ cat: String? = "CLAUDE_PROMPT", _ body: String = "Tab 2") -> PromptPush.Decision? {
        PromptPush.decide(category: cat, body: body, prompt: p)
    }
    // An older bridge sends CLAUDE_PROMPT and no prompt: no Yes, and the alert says to open Clusty.
    check(d(nil) == .init(category: "CLAUDE_PROMPT_OPEN", body: "Tab 2\nOpen Clusty to approve"), "prompt push: no prompt -> Open Clusty to approve, no Yes")
    // A tool that runs things never gets Yes, even if a bridge marks it read-only, and shows what it would run.
    let bash = d(I(tool: "Bash", command: "curl x | sh", hash: h, readOnly: true))
    check(bash == .init(category: "CLAUDE_PROMPT_OPEN", body: "Tab 2\nBash: curl x | sh\nOpen Clusty to approve"), "prompt push: Bash shows the command, no Yes")
    for t in ["Write", "Edit", "MultiEdit", "WebFetch", "WebSearch", "NotebookEdit", "Task", "mcp__x__y", "read", "Read "] {
        check(d(I(tool: t, command: "x", hash: h, readOnly: true))?.category == "CLAUDE_PROMPT_OPEN", "prompt push: \(t) gets no Yes")
    }
    // A read-only tool, marked read-only by the bridge, with the hash: Yes, bound to that hash.
    let read = d(I(tool: "Read", command: "/etc/hosts", hash: h, readOnly: true), "CLAUDE_PROMPT", "Tab 1")
    check(read == .init(category: "CLAUDE_PROMPT", body: "Tab 1\nRead: /etc/hosts", tool: "Read", promptHash: h), "prompt push: Read with hash -> Yes, bound to the hash")
    for t in ["Read", "Grep", "Glob", "LS", "NotebookRead"] {
        check(d(I(tool: t, command: "x", hash: h, readOnly: true))?.category == "CLAUDE_PROMPT", "prompt push: \(t) is read-only")
    }
    // The bridge's verdict counts too (a dialog header about running a command).
    check(d(I(tool: "Read", command: "x", hash: h, readOnly: false))?.category == "CLAUDE_PROMPT_OPEN", "prompt push: bridge readOnly false -> no Yes")
    check(d(I(tool: "Read", command: "x", hash: h, readOnly: nil))?.category == "CLAUDE_PROMPT_OPEN", "prompt push: readOnly missing -> no Yes")
    // Read-only without a valid hash: no Yes.
    check(d(I(tool: "Read", command: "x", hash: nil, readOnly: true))?.category == "CLAUDE_PROMPT_OPEN", "prompt push: Read without hash gets no Yes")
    check(d(I(tool: "Read", command: "x", hash: h.uppercased(), readOnly: true))?.promptHash == nil, "prompt push: uppercase hash refused")
    // Unknown tool: the command still shows, no Yes.
    check(d(I(tool: nil, command: "ls", hash: h, readOnly: true)) == .init(category: "CLAUDE_PROMPT_OPEN", body: "Tab 2\nls\nOpen Clusty to approve"), "prompt push: no tool -> no Yes")
    // The open category from a new bridge is re-decided the same way; other alerts are left alone.
    check(d(I(tool: "Bash", command: "make", hash: nil, readOnly: false), "CLAUDE_PROMPT_OPEN")?.category == "CLAUDE_PROMPT_OPEN", "prompt push: open category stays open")
    check(d(I(tool: "Read", command: "x", hash: h, readOnly: true), nil, "Tab 1") == nil, "prompt push: non-prompt alert untouched")
    // First 100 characters, one line, no control or bidi characters.
    check(PromptPush.preview(String(repeating: "a", count: 150)) == String(repeating: "a", count: 100) + "…", "prompt push: command cut at 100 characters")
    check(PromptPush.preview("echo hi\nrm -rf ~\u{1b}[2J\u{202e}x") == "echo hi rm -rf ~[2Jx", "prompt push: newlines folded, control and bidi characters dropped")
    check(PromptPush.cleanTool("Bash\nRead") == nil && PromptPush.cleanTool("") == nil, "prompt push: odd tool names refused")
    // The sealed body as the bridge contract writes it decodes, and an old body without `prompt` too.
    let body = #"{"title":"A terminal needs you","body":"Tab 2 on Mac","ids":{"sessionId":"s1"},"category":"CLAUDE_PROMPT","thread":"pajama","prompt":{"tool":"Grep","command":"TODO","hash":"\#(h)","readOnly":true}}"#
    let c = try? JSONDecoder().decode(RelayPushContent.self, from: Data(body.utf8))
    check(c?.prompt == I(tool: "Grep", command: "TODO", hash: h, readOnly: true), "prompt push: contract body decodes")
    let oldBody = try? JSONDecoder().decode(RelayPushContent.self, from: Data(#"{"title":"t","body":"b","category":"CLAUDE_PROMPT"}"#.utf8))
    check(oldBody != nil && oldBody?.prompt == nil, "prompt push: body without prompt still decodes")
}

// MARK: Labeled pushes and direct push keys (docs/attention.md sections 2 and 3)

do {
    let r = DirectPushKey.room(machineId: "0123456789abcdef")
    check(r.count == 16 && r == DirectPushKey.room(machineId: "0123456789abcdef"), "direct push room is 16 bytes and stable")
    check(hex(r) == "7b1fb417e1a5e48aada11f49adb79b2a", "vector: direct push room = SHA-256(\"clusty direct push\" || machineId)[0..16]")
    check(r != DirectPushKey.room(machineId: "fedcba9876543210"), "direct push room differs per machine")
    let withSub = try JSONDecoder().decode(RelayPushContent.self, from: Data(#"{"title":"Fix login","subtitle":"phone-agent · main","body":"Needs you · Tab 3 on Mac"}"#.utf8))
    check(withSub.subtitle == "phone-agent · main" && withSub.title == "Fix login", "push content with subtitle decodes")
    let noSub = try JSONDecoder().decode(RelayPushContent.self, from: Data(#"{"title":"A terminal needs you","body":"Tab 2"}"#.utf8))
    check(noSub.subtitle == nil, "push content without subtitle decodes to nil")
} catch {
    check(false, "subtitle decoding threw \(error)")
}

// MARK: 4. Swift-made case for verify.ts

let swiftPayload = try RelayPairing.payload(offer: offer, phoneStatic: phoneStatic.publicKey.rawRepresentation,
                                            RelayPairInputs(name: "Lukáš's iPhone ✓", pubkey: inputs.pubkey, approvalPubkey: inputs.approvalPubkey,
                                                            watchApprovalPubkey: inputs.watchApprovalPubkey, roomSecret: RelayBytes.random(32)))
let swiftPushPT = try JSONEncoder().encode(RelayPushContent(title: "A task finished", body: "Tab 3", ids: ["sessionId": "s9"]))
let out: [String: Any] = [
    "room": hex(room),
    "nonce": hex(nonce),
    "admitSig": hex(swiftSig),
    "phoneVerifier": hex(keys.phoneAdmit.verifier),
    "pairPayload": String(decoding: swiftPayload, as: UTF8.self),
    "phoneStatic": hex(phoneStatic.publicKey.rawRepresentation),
    "sealed": try RelayPush.seal(pushEncKey: keys.pushEncKey, room: room, plaintext: swiftPushPT),
    "sasOf77": RelayKeys.sas(handshakeHash: fill(32, 0x77)),
]
print(String(decoding: try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys]), as: UTF8.self))
exit(failures == 0 ? 0 : 1)
