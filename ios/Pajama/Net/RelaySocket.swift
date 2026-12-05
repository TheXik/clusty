import CryptoKit
import Foundation

/// What a relay (v2) pairing cannot do yet, because it needs a separate HTTPS request to the machine or
/// binary WebSocket frames (docs/relay-protocol.md section 16). The app hides these features for a relay
/// machine even if its bridge lists them in `hello.machine.features`.
nonisolated enum RelayMode {
    static let hiddenFeatures: Set<String> = [
        BridgeFeature.takeover, BridgeFeature.takeoverDesktop, BridgeFeature.voice, "mac.screenshot",
    ]

    /// Close codes from the relay that mean "pair again", never an automatic retry (spec section 13).
    static let revoked = 4403
    static let roomGone = 4410
    static let denied = 4401
    static let rate = 4429

    /// 1 s doubling to 60 s, with jitter (spec section 13).
    static func backoff(attempt: Int, jitter: Double = Double.random(in: 0.8...1.2)) -> TimeInterval {
        min(60, pow(2, Double(max(0, attempt - 1)))) * jitter
    }

    /// The APNs environment this build registers with.
    static var pushSandbox: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }
}

extension PairedMac {
    /// The relay room id of a relay pairing, nil for a direct one.
    nonisolated var relayRoom: Data? {
        guard let r = relay, let rs = try? RelayBytes.fromB64urlStrict(r.rs), let pid = try? RelayBytes.fromB64urlStrict(r.pid) else { return nil }
        return try? RelayKeys.roomId(rs: rs, pid: pid)
    }
}

enum RelayError: LocalizedError {
    /// Admitted, but no bridge is connected to the room.
    case bridgeOffline
    /// The relay or the bridge broke the protocol (handshake or transport failure).
    case protocolFailure
    /// The Keychain has no room secrets for this machine.
    case missingSecrets

    var errorDescription: String? {
        switch self {
        case .bridgeOffline: "Your computer is not connected. Check that it is awake and the bridge is running."
        case .protocolFailure: "The secure channel to your computer failed. Retrying."
        case .missingSecrets: "This iPhone has no keys for that machine. Pair again."
        }
    }
}

/// A WebSocket to the relay carrying one Noise session (initiator). Speaks the same v1 JSON messages as
/// the direct socket, so BridgeClient runs on top of either. Spec: docs/relay-protocol.md sections 4 to 10.
final class RelaySocket: BridgeChannel {
    let task: URLSessionWebSocketTask
    private let urlSession: URLSession
    private let relay: RelayPhoneSession
    private var inbox: [ServerEvent] = []
    private(set) var admitted = false
    private(set) var bridgeOnline = false

    init(url: URL, session: RelayPhoneSession) {
        relay = session
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.waitsForConnectivity = false
        urlSession = URLSession(configuration: config)
        var req = URLRequest(url: url)
        // The room id travels only in this header. No Origin header (the relay refuses one).
        req.setValue(RelayBytes.hex(session.room), forHTTPHeaderField: "X-Clusty-Room")
        req.setValue(RelayRole.phone.rawValue, forHTTPHeaderField: "X-Clusty-Role")
        task = urlSession.webSocketTask(with: req)
        task.maximumMessageSize = 16 * 1024 * 1024
        task.resume()
    }

    /// The relay socket for a paired machine: phone admission key and Noise static from the Keychain.
    static func paired(_ info: RelayLinkInfo, secrets: RelayRoomSecrets) throws -> RelaySocket {
        guard let url = URL(string: info.relay), let relay = try? RelayPairOffer.checkRelay(url.absoluteString),
              let rs = try? RelayBytes.fromB64urlStrict(info.rs), let pid = try? RelayBytes.fromB64urlStrict(info.pid) else {
            throw RelayError.missingSecrets
        }
        let room = try RelayKeys.roomId(rs: rs, pid: pid)
        let keys = try RelayKeys.roomKeys(roomSecret: secrets.roomSecret, room: room)
        let s = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secrets.noiseStatic)
        let offerURL = RelayPairOffer.connectURL(relay: relay)
        return RelaySocket(url: offerURL, session: RelayPhoneSession(room: room, admitKey: keys.phoneAdmit, rs: rs, pid: pid, staticKey: s))
    }

    var closeCode: Int { task.closeCode.rawValue }
    var handshakeHash: Data? { relay.handshakeHash }

    /// Admission, waiting for the bridge, then the XK handshake. Returns the handshake hash.
    func open(timeout: TimeInterval) async throws -> Data {
        var timedOut = false
        let timer = Task {
            try await Task.sleep(for: .seconds(timeout))
            timedOut = true
            task.cancel(with: .goingAway, reason: nil)
        }
        defer { timer.cancel() }
        do {
            while true {
                for a in try await pump() {
                    switch a {
                    case let .secure(h): return h
                    case let .message(d): inbox.append(try ServerEvent.decode(d))
                    default: break
                    }
                }
            }
        } catch {
            if timedOut { throw admitted && !bridgeOnline ? RelayError.bridgeOffline : BridgeError.timeout }
            throw error
        }
    }

    /// One frame from the relay, through the session. Sends whatever the session answers, in order.
    private func pump() async throws -> [RelayPhoneSession.Action] {
        let msg = try await task.receive()
        let actions: [RelayPhoneSession.Action]
        do {
            switch msg {
            case let .string(s): actions = try relay.receiveText(s)
            case let .data(d): actions = try relay.receiveBinary(d)
            @unknown default: actions = []
            }
        } catch {
            // Handshake or transport failure: fatal for this session (spec sections 8 and 10).
            task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: 4400) ?? .protocolError, reason: nil)
            throw RelayError.protocolFailure
        }
        for a in actions {
            switch a {
            case let .sendText(t): enqueue(.string(t))
            case let .sendBinary(d): enqueue(.data(d))
            case let .admitted(online):
                admitted = true
                bridgeOnline = online
            case .bridgeDown:
                bridgeOnline = false
            default: break
            }
        }
        if actions.contains(.bridgeDown) {
            throw RelayError.bridgeOffline
        }
        // A handshake message went out: a bridge is there (`ready` with bridge true, or `bridge up`).
        if actions.contains(where: { if case .sendBinary = $0 { true } else { false } }) { bridgeOnline = true }
        return actions
    }

    /// Queues a WebSocket message. URLSessionWebSocketTask sends in call order, which keeps the Noise
    /// nonces in step with the frames.
    private func enqueue(_ m: URLSessionWebSocketTask.Message) {
        let t = task
        t.send(m) { error in
            if error != nil { t.cancel(with: .abnormalClosure, reason: nil) }
        }
    }

    // MARK: BridgeChannel

    func send(_ data: Data) async throws {
        // Encrypt and queue every chunk in one step (no suspension in between), then wait for the last.
        let frames = try relay.encrypt(json: data)
        guard let last = frames.last else { return }
        for f in frames.dropLast() { enqueue(.data(f)) }
        let t = task
        try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
            t.send(.data(last)) { error in
                if let error { c.resume(throwing: error) } else { c.resume() }
            }
        }
    }

    func receive() async throws -> ServerEvent {
        while inbox.isEmpty {
            for a in try await pump() {
                if case let .message(d) = a { inbox.append(try ServerEvent.decode(d)) }
            }
        }
        return inbox.removeFirst()
    }

    func cancel() { task.cancel(with: .goingAway, reason: nil) }

    func close() {
        task.cancel(with: .goingAway, reason: nil)
        urlSession.invalidateAndCancel()
    }

    func ping() {
        let t = task
        t.sendPing { error in
            if error != nil { t.cancel(with: .abnormalClosure, reason: nil) }
        }
    }

    func authMessage(nonce: String, deviceId: String, watch: Bool) -> String {
        let h = relay.handshakeHash ?? Data()
        return watch ? RelayKeys.watchAuthMessage(nonce: nonce, handshakeHash: h, deviceId: deviceId)
            : RelayKeys.authMessage(nonce: nonce, handshakeHash: h, deviceId: deviceId)
    }

    /// A relay control op (pushToken, pushTokenClear). Fire and forget: the relay prunes dead tokens and
    /// the phone sends its token again after every admission.
    func sendControl(_ fields: [String: Any]) {
        enqueue(.string(relay.op(fields).text))
    }
}
