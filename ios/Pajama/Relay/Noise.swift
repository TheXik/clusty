import CryptoKit
import Foundation

// Noise_XK_25519_ChaChaPoly_SHA256 (Noise spec revision 34) with CryptoKit only.
// Phone = initiator, bridge = responder. The responder side exists for the test runners.
//   <- s
//   ...
//   -> e, es
//   <- e, ee
//   -> s, se
// Spec: docs/relay-protocol.md sections 8 and 10. Reference: relay/client/src/noise.ts, transport.ts.

nonisolated enum NoiseError: Error, Equatable {
    case badKey
    case zeroSharedSecret
    case decryptFailed
    case nonceExhausted
    case notMyTurn
    case tooShort
    case tooLong
    case notComplete
}

nonisolated enum Noise {
    static let protocolName = "Noise_XK_25519_ChaChaPoly_SHA256"
    static let dhLen = 32
    static let hashLen = 32
    static let tagLen = 16
    /// Noise hard limit for one message, handshake or transport.
    static let maxMessage = 65535

    /// X25519 with the all-zero output (low-order peer key) refused.
    static func dh(_ secret: Curve25519.KeyAgreement.PrivateKey, _ pub: Data) throws -> Data {
        guard pub.count == dhLen, let peer = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: pub) else { throw NoiseError.badKey }
        guard let shared = try? secret.sharedSecretFromKeyAgreement(with: peer) else { throw NoiseError.zeroSharedSecret }
        let out = shared.withUnsafeBytes { Data($0) }
        guard out.count == dhLen, out.contains(where: { $0 != 0 }) else { throw NoiseError.zeroSharedSecret }
        return out
    }

    static func hmac(_ key: Data, _ data: Data) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: data, using: SymmetricKey(data: key)))
    }

    /// Noise HKDF with two outputs (HMAC-SHA256, Noise spec section 4.3). Not RFC 5869 HKDF.
    static func hkdf2(_ ck: Data, _ ikm: Data) -> (Data, Data) {
        let temp = hmac(ck, ikm)
        let o1 = hmac(temp, Data([1]))
        let o2 = hmac(temp, o1 + Data([2]))
        return (o1, o2)
    }

    static func sha256(_ d: Data) -> Data { Data(SHA256.hash(data: d)) }

    /// `"clusty/v2|"` followed by the 16 raw pid bytes.
    static func clustyPrologue(pid: Data) -> Data {
        Data("clusty/v2|".utf8) + pid
    }
}

/// One direction's AEAD key and its 64-bit counter.
nonisolated struct NoiseCipher {
    private(set) var key: SymmetricKey?
    private(set) var nonce: UInt64 = 0
    static let maxNonce = UInt64.max

    init(key: Data? = nil) { self.key = key.map { SymmetricKey(data: $0) } }

    var hasKey: Bool { key != nil }

    /// 4 zero bytes followed by the little-endian counter.
    static func nonceBytes(_ n: UInt64) -> ChaChaPoly.Nonce {
        var b = Data(count: 4)
        withUnsafeBytes(of: n.littleEndian) { b.append(contentsOf: $0) }
        return try! ChaChaPoly.Nonce(data: b)
    }

    mutating func encrypt(ad: Data, _ pt: Data) throws -> Data {
        guard let key else { return pt }
        guard nonce < Self.maxNonce else { throw NoiseError.nonceExhausted }
        let box = try ChaChaPoly.seal(pt, using: key, nonce: Self.nonceBytes(nonce), authenticating: ad)
        nonce += 1
        // A SealedBox's ciphertext is a slice of its combined bytes: copy into a zero-based Data.
        var out = Data(capacity: pt.count + Noise.tagLen)
        out.append(box.ciphertext)
        out.append(box.tag)
        return out
    }

    /// The counter advances only on success.
    mutating func decrypt(ad: Data, _ ct: Data) throws -> Data {
        guard let key else { return ct }
        guard nonce < Self.maxNonce else { throw NoiseError.nonceExhausted }
        guard ct.count >= Noise.tagLen else { throw NoiseError.decryptFailed }
        let body = ct.prefix(ct.count - Noise.tagLen)
        let tag = ct.suffix(Noise.tagLen)
        do {
            let box = try ChaChaPoly.SealedBox(nonce: Self.nonceBytes(nonce), ciphertext: body, tag: tag)
            let pt = try ChaChaPoly.open(box, using: key, authenticating: ad)
            nonce += 1
            return pt
        } catch {
            throw NoiseError.decryptFailed
        }
    }

    /// Noise `Rekey()`: k = first 32 bytes of ENCRYPT(k, 2^64 - 1, empty, 32 zero bytes). The counter is kept.
    mutating func rekey() throws {
        guard let key else { throw NoiseError.badKey }
        let box = try ChaChaPoly.seal(Data(count: 32), using: key, nonce: Self.nonceBytes(Self.maxNonce), authenticating: Data())
        self.key = SymmetricKey(data: box.ciphertext.prefix(32))
    }
}

nonisolated struct NoiseSymmetric {
    var ck: Data
    var h: Data
    var cipher = NoiseCipher()

    init() {
        let name = Data(Noise.protocolName.utf8)
        // Exactly 32 bytes here, so h is the name itself, zero padded only if shorter.
        h = name.count <= Noise.hashLen ? name + Data(count: Noise.hashLen - name.count) : Noise.sha256(name)
        ck = h
    }

    mutating func mixKey(_ ikm: Data) {
        let (c, k) = Noise.hkdf2(ck, ikm)
        ck = c
        cipher = NoiseCipher(key: k)
    }

    mutating func mixHash(_ d: Data) { h = Noise.sha256(h + d) }

    mutating func encryptAndHash(_ pt: Data) throws -> Data {
        let ct = try cipher.encrypt(ad: h, pt)
        mixHash(ct)
        return ct
    }

    mutating func decryptAndHash(_ ct: Data) throws -> Data {
        let pt = try cipher.decrypt(ad: h, ct)
        mixHash(ct)
        return pt
    }

    func split() -> (NoiseCipher, NoiseCipher) {
        let (k1, k2) = Noise.hkdf2(ck, Data())
        return (NoiseCipher(key: k1), NoiseCipher(key: k2))
    }
}

nonisolated struct NoiseHandshakeResult {
    var send: NoiseCipher
    var recv: NoiseCipher
    /// Final handshake hash h. Channel binding for v2 auth and the SAS.
    var handshakeHash: Data
    /// Peer static public key (initiator: rs from the QR, responder: the phone key from message 3).
    var remoteStatic: Data
}

/// One XK handshake. Messages in turn: 1 (initiator to responder), 2 (back), 3 (initiator to responder).
nonisolated struct XKHandshake {
    let initiator: Bool
    private var ss = NoiseSymmetric()
    private let s: Curve25519.KeyAgreement.PrivateKey
    private var e: Curve25519.KeyAgreement.PrivateKey?
    private let fixedE: Curve25519.KeyAgreement.PrivateKey?
    private var rs: Data?
    private var re: Data?
    private var step = 0
    private(set) var result: NoiseHandshakeResult?

    /// `e` is a fixed ephemeral for test vectors only, never set in the app.
    init(initiator: Bool, prologue: Data, s: Curve25519.KeyAgreement.PrivateKey, rs: Data? = nil,
         e: Curve25519.KeyAgreement.PrivateKey? = nil) throws {
        self.initiator = initiator
        self.s = s
        self.fixedE = e
        self.rs = rs
        if initiator { guard let rs, rs.count == Noise.dhLen else { throw NoiseError.badKey } }
        ss.mixHash(prologue)
        // Pre-message: <- s
        ss.mixHash(initiator ? rs! : s.publicKey.rawRepresentation)
    }

    var done: Bool { result != nil }
    var myTurn: Bool { done ? false : (initiator ? step != 1 : step == 1) }
    var h: Data { ss.h }

    private func newE() -> Curve25519.KeyAgreement.PrivateKey { fixedE ?? Curve25519.KeyAgreement.PrivateKey() }

    mutating func writeMessage(_ payload: Data = Data()) throws -> Data {
        guard myTurn else { throw NoiseError.notMyTurn }
        var out: Data
        switch step {
        case 0: // -> e, es
            let e = newE()
            self.e = e
            ss.mixHash(e.publicKey.rawRepresentation)
            ss.mixKey(try Noise.dh(e, rs!))
            out = e.publicKey.rawRepresentation + (try ss.encryptAndHash(payload))
        case 1: // <- e, ee
            let e = newE()
            self.e = e
            ss.mixHash(e.publicKey.rawRepresentation)
            ss.mixKey(try Noise.dh(e, re!))
            out = e.publicKey.rawRepresentation + (try ss.encryptAndHash(payload))
        default: // -> s, se
            let encS = try ss.encryptAndHash(s.publicKey.rawRepresentation)
            ss.mixKey(try Noise.dh(s, re!))
            out = encS + (try ss.encryptAndHash(payload))
        }
        guard out.count <= Noise.maxMessage else { throw NoiseError.tooLong }
        advance()
        return out
    }

    mutating func readMessage(_ msg: Data) throws -> Data {
        guard !done, !myTurn else { throw NoiseError.notMyTurn }
        guard msg.count <= Noise.maxMessage else { throw NoiseError.tooLong }
        let m = RelayBytes.rebased(msg)
        let payload: Data
        switch step {
        case 0: // responder reads e, es
            guard m.count >= Noise.dhLen + Noise.tagLen else { throw NoiseError.tooShort }
            let re = m.prefix(Noise.dhLen)
            self.re = re
            ss.mixHash(re)
            ss.mixKey(try Noise.dh(s, re))
            payload = try ss.decryptAndHash(m.dropFirst(Noise.dhLen))
        case 1: // initiator reads e, ee
            guard m.count >= Noise.dhLen + Noise.tagLen else { throw NoiseError.tooShort }
            let re = m.prefix(Noise.dhLen)
            self.re = re
            ss.mixHash(re)
            ss.mixKey(try Noise.dh(e!, re))
            payload = try ss.decryptAndHash(m.dropFirst(Noise.dhLen))
        default: // responder reads s, se
            guard m.count >= Noise.dhLen + 2 * Noise.tagLen else { throw NoiseError.tooShort }
            let rs = try ss.decryptAndHash(m.prefix(Noise.dhLen + Noise.tagLen))
            self.rs = rs
            ss.mixKey(try Noise.dh(e!, rs))
            payload = try ss.decryptAndHash(m.dropFirst(Noise.dhLen + Noise.tagLen))
        }
        advance()
        return RelayBytes.rebased(payload)
    }

    private mutating func advance() {
        step += 1
        guard step == 3 else { return }
        let (c1, c2) = ss.split()
        result = NoiseHandshakeResult(send: initiator ? c1 : c2, recv: initiator ? c2 : c1,
                                      handshakeHash: ss.h, remoteStatic: rs ?? Data())
    }

    func finish() throws -> NoiseHandshakeResult {
        guard let result else { throw NoiseError.notComplete }
        return result
    }
}

nonisolated enum TransportError: Error, Equatable {
    case decryptFailed
    case emptyChunk
    case unknownType
    case typeChanged
    case tooLarge
    case invalidUTF8
    case invalidJSON
}

/// Noise transport framing (spec section 10): one WebSocket binary message = one Noise message = one chunk.
/// Chunk plaintext: header byte (0x80 = MORE, low 7 bits = type) then data. Type 0x01 = one v1 JSON message.
nonisolated struct NoiseTransport {
    static let typeJSON: UInt8 = 0x01
    static let flagMore: UInt8 = 0x80
    /// 65535 - 16 (tag) - 1 (header).
    static let maxChunkData = Noise.maxMessage - Noise.tagLen - 1
    static let maxMessageBytes = 8 * 1024 * 1024
    static let rekeyInterval = 4096

    let handshakeHash: Data
    let remoteStatic: Data
    private var send: NoiseCipher
    private var recv: NoiseCipher
    private(set) var sentCount = 0
    private(set) var receivedCount = 0
    private var parts = Data()
    private var partType: UInt8 = 0
    private var inMessage = false
    private let chunkSize: Int

    init(_ r: NoiseHandshakeResult, chunkSize: Int = NoiseTransport.maxChunkData) {
        send = r.send
        recv = r.recv
        handshakeHash = r.handshakeHash
        remoteStatic = r.remoteStatic
        self.chunkSize = max(1, min(chunkSize, Self.maxChunkData))
    }

    private mutating func encryptChunk(_ pt: Data) throws -> Data {
        let ct = try send.encrypt(ad: Data(), pt)
        sentCount += 1
        if sentCount % Self.rekeyInterval == 0 { try send.rekey() }
        return ct
    }

    /// One JSON message (already serialized) as one or more ciphertexts, each its own binary WS message.
    mutating func encodeJSON(_ json: Data) throws -> [Data] { try encode(type: Self.typeJSON, json) }

    mutating func encode(type: UInt8, _ data: Data) throws -> [Data] {
        guard (1...0x7f).contains(type) else { throw TransportError.unknownType }
        guard data.count <= Self.maxMessageBytes else { throw TransportError.tooLarge }
        let bytes = RelayBytes.rebased(data)
        var out: [Data] = []
        var off = 0
        repeat {
            let n = min(chunkSize, bytes.count - off)
            let more = off + n < bytes.count
            var pt = Data([type | (more ? Self.flagMore : 0)])
            pt.append(bytes.subdata(in: off..<(off + n)))
            out.append(try encryptChunk(pt))
            off += n
        } while off < bytes.count
        return out
    }

    /// Decrypts one ciphertext. Returns the whole message after its last chunk, nil before. Any throw is
    /// fatal for the session: the caller closes the socket (4400).
    mutating func decode(_ ct: Data) throws -> (type: UInt8, data: Data)? {
        guard ct.count <= Noise.maxMessage else { throw TransportError.tooLarge }
        let pt: Data
        do { pt = try recv.decrypt(ad: Data(), RelayBytes.rebased(ct)) } catch { throw TransportError.decryptFailed }
        receivedCount += 1
        if receivedCount % Self.rekeyInterval == 0 { try recv.rekey() }
        guard let header = pt.first else { throw TransportError.emptyChunk }
        let type = header & 0x7f
        let more = header & Self.flagMore != 0
        guard type == Self.typeJSON else { throw TransportError.unknownType }
        if inMessage, type != partType { throw TransportError.typeChanged }
        partType = type
        inMessage = true
        guard parts.count + pt.count - 1 <= Self.maxMessageBytes else { throw TransportError.tooLarge }
        parts.append(pt.dropFirst())
        if more { return nil }
        let data = RelayBytes.rebased(parts)
        parts = Data()
        inMessage = false
        return (type, data)
    }

    /// decode() for JSON: strict UTF-8 and valid JSON, else fatal. Returns the raw JSON bytes.
    mutating func decodeJSON(_ ct: Data) throws -> Data? {
        guard let m = try decode(ct) else { return nil }
        guard String(validating: m.data, as: UTF8.self) != nil else { throw TransportError.invalidUTF8 }
        guard (try? JSONSerialization.jsonObject(with: m.data, options: [.fragmentsAllowed])) != nil else { throw TransportError.invalidJSON }
        return m.data
    }
}
