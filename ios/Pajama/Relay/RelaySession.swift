import CryptoKit
import Foundation

/// The phone side of one relay connection as a pure state machine: admission, the Noise XK handshake as
/// initiator and the transport. No networking here, so the test runners can drive it with frames made by
/// the reference client. `RelaySocket` connects it to a WebSocket.
/// Spec: docs/relay-protocol.md sections 5, 6, 8, 10. Reference: relay/client/src/session.ts (PhoneSession).
nonisolated final class RelayPhoneSession {
    enum Action: Equatable {
        /// A relay control message (text frame).
        case sendText(String)
        /// One Noise message (binary frame).
        case sendBinary(Data)
        /// Admitted: `ready` arrived.
        case admitted(bridgeOnline: Bool)
        /// Handshake done. `handshakeHash` binds v2 auth and the SAS.
        case secure(handshakeHash: Data)
        /// One complete v1 JSON message from the bridge.
        case message(Data)
        /// The bridge socket went away: this Noise session is over.
        case bridgeDown
        /// A reply to one of our control ops (`ok`, `err`, `pong`).
        case reply(id: String, ok: Bool, code: String?)
    }

    enum Failure: Error, Equatable {
        case badControl
        case binaryBeforeSecure
        case handshake
        case transport(TransportError)
    }

    let room: Data
    private let admitKey: AdmitKey
    private let rs: Data
    private let pid: Data
    private let staticKey: Curve25519.KeyAgreement.PrivateKey
    /// Message 3 payload: the pairing JSON on a pairing connect, empty otherwise.
    private let payload3: Data
    /// Fixed ephemeral, test runners only.
    private let fixedEphemeral: Curve25519.KeyAgreement.PrivateKey?
    private let chunkSize: Int

    private(set) var admitted = false
    private(set) var authSent = false
    private var hs: XKHandshake?
    private(set) var transport: NoiseTransport?
    private var nextOp = 1

    init(room: Data, admitKey: AdmitKey, rs: Data, pid: Data, staticKey: Curve25519.KeyAgreement.PrivateKey,
         payload3: Data = Data(), fixedEphemeral: Curve25519.KeyAgreement.PrivateKey? = nil,
         chunkSize: Int = NoiseTransport.maxChunkData) {
        self.room = room
        self.admitKey = admitKey
        self.rs = rs
        self.pid = pid
        self.staticKey = staticKey
        self.payload3 = payload3
        self.fixedEphemeral = fixedEphemeral
        self.chunkSize = chunkSize
    }

    var isSecure: Bool { transport != nil }
    var handshakeHash: Data? { transport?.handshakeHash }

    /// A text frame from the relay.
    func receiveText(_ text: String) throws -> [Action] {
        guard text.utf8.count <= 8192 else { return [] }
        guard let obj = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
              let t = obj["t"] as? String else { return [] }
        switch t {
        case "challenge" where !admitted && !authSent:
            guard let n = obj["nonce"] as? String, let nonce = try? RelayBytes.fromB64Lenient(n), nonce.count == 32 else {
                throw Failure.badControl
            }
            let sig = try admitKey.signAdmission(role: .phone, nonce: nonce, room: room)
            authSent = true
            return [.sendText(Self.json(["t": "auth", "v": 2, "sig": RelayBytes.b64url(sig)]))]
        case "ready" where !admitted:
            admitted = true
            let online = obj["bridge"] as? Bool ?? false
            var out: [Action] = [.admitted(bridgeOnline: online)]
            if online { out.append(try start()) }
            return out
        case "bridge" where admitted:
            if obj["up"] as? Bool == true {
                // A bridge (re)appeared: always a fresh handshake.
                let wasSecure = transport != nil
                transport = nil
                var out: [Action] = wasSecure ? [.bridgeDown] : []
                out.append(try start())
                return out
            }
            let had = transport != nil || hs != nil
            transport = nil
            hs = nil
            return had ? [.bridgeDown] : []
        case "ok", "err", "pong", "pushResult":
            guard let id = obj["id"] as? String else { return [] }
            return [.reply(id: id, ok: t != "err", code: obj["code"] as? String)]
        default:
            return []
        }
    }

    private func start() throws -> Action {
        transport = nil
        var h = try XKHandshake(initiator: true, prologue: Noise.clustyPrologue(pid: pid), s: staticKey, rs: rs, e: fixedEphemeral)
        let m1 = try h.writeMessage()
        hs = h
        return .sendBinary(m1)
    }

    /// A binary frame from the relay: one Noise message. A throw is fatal: close the socket with 4400.
    func receiveBinary(_ data: Data) throws -> [Action] {
        guard admitted else { throw Failure.binaryBeforeSecure }
        if var t = transport {
            do {
                let m = try t.decodeJSON(data)
                transport = t
                return m.map { [.message($0)] } ?? []
            } catch let e as TransportError {
                transport = nil
                throw Failure.transport(e)
            }
        }
        guard var h = hs else { return [] }
        do {
            _ = try h.readMessage(data)
            let m3 = try h.writeMessage(payload3)
            let r = try h.finish()
            hs = nil
            transport = NoiseTransport(r, chunkSize: chunkSize)
            return [.sendBinary(m3), .secure(handshakeHash: r.handshakeHash)]
        } catch {
            hs = nil
            throw Failure.handshake
        }
    }

    /// One v1 JSON message as the binary frames to send, in order.
    func encrypt(json: Data) throws -> [Data] {
        guard var t = transport else { throw Failure.binaryBeforeSecure }
        let frames = try t.encodeJSON(json)
        transport = t
        return frames
    }

    /// A control op with a fresh id, as the text to send.
    func op(_ fields: [String: Any]) -> (id: String, text: String) {
        let id = "p\(nextOp)"
        nextOp += 1
        var f = fields
        f["id"] = id
        return (id, Self.json(f))
    }

    static func json(_ o: [String: Any]) -> String {
        let d = (try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data("{}".utf8)
        return String(decoding: d, as: UTF8.self)
    }

    /// `pushToken` for APNs, sent after every admission of a paired phone.
    static func pushTokenOp(token: String, sandbox: Bool) -> [String: Any] {
        ["t": "pushToken", "platform": "apns", "env": sandbox ? "sandbox" : "production", "token": token.lowercased()]
    }
}
