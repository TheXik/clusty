import CryptoKit
import Foundation

nonisolated enum ConnectionState: Equatable, Sendable {
    case idle
    case connecting(host: String, attempt: Int)
    case authenticating
    case online
    case offline(reason: String, retryIn: TimeInterval)
    /// The bridge rejected this device (revoked or unknown). No automatic retry.
    case rejected(reason: String)

    var isOnline: Bool { self == .online }

    var label: String {
        switch self {
        case .idle: "Idle"
        case .connecting(_, let a): a > 1 ? "Reconnecting…" : "Connecting…"
        case .authenticating: "Signing in…"
        case .online: "Online"
        case .offline: "Offline"
        case .rejected: "Not paired"
        }
    }
}

nonisolated extension BridgeError {
    var isTimeout: Bool { if case .timeout = self { true } else { false } }
    var isClosed: Bool { if case .closed = self { true } else { false } }
}

enum BridgeError: LocalizedError {
    case notConnected
    case timeout
    case server(String)
    /// An `err` reply that carried a `code`.
    case serverCode(String, code: String)
    case closed
    case badResponse
    case pinMismatch
    /// Uploads, screenshots and previews are separate HTTPS requests that the relay does not carry yet.
    case unavailableOverRelay

    var errorDescription: String? {
        switch self {
        case .notConnected: "Not connected to your computer."
        case .timeout: "The machine did not answer in time."
        case let .server(m), let .serverCode(m, _): m
        case .closed: "Connection closed."
        case .badResponse: "Unexpected answer from the bridge."
        case .pinMismatch: "This computer's certificate does not match the one you paired with."
        case .unavailableOverRelay: "This needs a direct connection over Tailscale. It is not available through the relay yet."
        }
    }

    /// The bridge answered (`err`), as opposed to a transport failure.
    var isServerReply: Bool {
        switch self {
        case .server, .serverCode: true
        default: false
        }
    }

    var code: String? {
        if case let .serverCode(_, c) = self { return c }
        return nil
    }

    static func reply(_ message: String, code: String?) -> BridgeError {
        code.map { .serverCode(message, code: $0) } ?? .server(message)
    }
}

/// What the UI talks to. `BridgeClient` is the real one, `MockBridge` serves fake data for `-mock`.
protocol BridgeService: AnyObject {
    var onEvent: ((ServerEvent) -> Void)? { get set }
    var onState: ((ConnectionState) -> Void)? { get set }
    func start()
    func stop()
    /// Fire-and-forget (input, key, subscribe).
    func send(_ req: ClientRequest)
    /// Request with an `id`, resolves with the raw `ok` frame or throws on `err`.
    func request(_ req: ClientRequest) async throws -> Data
    func upload(fileURL: URL, filename: String) async throws -> UploadResult
    /// Pinned HTTPS GET of a bridge path (e.g. `/v1/screenshot/<id>`) with this device's session token.
    func fetch(path: String) async throws -> Data
    /// Base URL for pinned HTTPS (upload, preview).
    var fingerprint: String { get }
}

extension BridgeService {
    func request<T: Decodable>(_ req: ClientRequest, as: T.Type) async throws -> T {
        let data = try await request(req)
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw BridgeError.badResponse }
    }
}

// MARK: - TLS pinning

/// Trusts exactly one self-signed leaf certificate: the one whose SHA-256 is in the QR.
nonisolated final class PinningDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, Sendable {
    let fingerprint: String

    init(fingerprint: String) { self.fingerprint = PairingOffer.normalizeFingerprint(fingerprint) }

    static func leafFingerprint(_ trust: SecTrust) -> String? {
        guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate], let leaf = chain.first else { return nil }
        let der = SecCertificateCopyData(leaf) as Data
        return Data(SHA256.hash(data: der)).hexString
    }

    static func evaluate(_ challenge: URLAuthenticationChallenge, fingerprint: String) -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust else {
            return (.performDefaultHandling, nil)
        }
        if leafFingerprint(trust) == fingerprint {
            return (.useCredential, URLCredential(trust: trust))
        }
        return (.cancelAuthenticationChallenge, nil)
    }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        Self.evaluate(challenge, fingerprint: fingerprint)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didReceive challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        Self.evaluate(challenge, fingerprint: fingerprint)
    }
}

// MARK: - Channel

/// One connection that carries the v1 JSON messages: the direct pinned WSS (v1) or a Noise session
/// through the hosted relay (v2, RelaySocket). BridgeClient runs the same protocol over either.
protocol BridgeChannel: AnyObject {
    func send(_ data: Data) async throws
    func receive() async throws -> ServerEvent
    /// Aborts a pending receive (timeouts).
    func cancel()
    func close()
    /// Liveness ping. A failed ping closes the channel.
    func ping()
    /// The WebSocket close code once closed (bridge or relay), 0 before.
    var closeCode: Int { get }
    /// The auth signature input, bound to this channel: the pinned certificate (v1) or the Noise
    /// handshake hash (v2).
    func authMessage(nonce: String, deviceId: String, watch: Bool) -> String
}

extension BridgeChannel {
    /// Receives until `match` returns a value, or throws after `timeout`.
    func receive<T>(timeout: TimeInterval, match: (ServerEvent) throws -> T?) async throws -> T {
        var timedOut = false
        let timer = Task {
            try await Task.sleep(for: .seconds(timeout))
            timedOut = true
            cancel()
        }
        defer { timer.cancel() }
        do {
            while true {
                let ev = try await receive()
                if let v = try match(ev) { return v }
            }
        } catch {
            throw timedOut ? BridgeError.timeout : error
        }
    }
}

// MARK: - Socket

/// One pinned WebSocket to the bridge (direct mode, v1).
private final class Socket: BridgeChannel {
    let task: URLSessionWebSocketTask
    let session: URLSession
    let fingerprint: String

    init(host: String, port: Int, fingerprint: String) {
        self.fingerprint = fingerprint
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.waitsForConnectivity = false
        session = URLSession(configuration: config, delegate: PinningDelegate(fingerprint: fingerprint), delegateQueue: nil)
        let host = host.contains(":") ? "[\(host)]" : host
        task = session.webSocketTask(with: URL(string: "wss://\(host):\(port)/v1")!)
        task.maximumMessageSize = 16 * 1024 * 1024
        task.resume()
    }

    func send(_ data: Data) async throws {
        try await task.send(.string(String(decoding: data, as: UTF8.self)))
    }

    func receive() async throws -> ServerEvent {
        let msg = try await task.receive()
        switch msg {
        case let .string(s): return try ServerEvent.decode(Data(s.utf8))
        case let .data(d): return ServerEvent.decodeBinary(d)
        @unknown default: throw BridgeError.badResponse
        }
    }

    func cancel() { task.cancel(with: .goingAway, reason: nil) }

    func close() {
        task.cancel(with: .goingAway, reason: nil)
        session.invalidateAndCancel()
    }

    var closeCode: Int { task.closeCode.rawValue }

    func ping() {
        let t = task
        t.sendPing { error in
            if error != nil { t.cancel(with: .abnormalClosure, reason: nil) }
        }
    }

    func authMessage(nonce: String, deviceId: String, watch: Bool) -> String {
        watch ? WireMessage.watchAuth(nonce: nonce, fingerprint: fingerprint, deviceId: deviceId)
            : WireMessage.auth(nonce: nonce, fingerprint: fingerprint, deviceId: deviceId)
    }
}

// MARK: - Client

final class BridgeClient: BridgeService {
    var onEvent: ((ServerEvent) -> Void)?
    var onState: ((ConnectionState) -> Void)?

    let paired: PairedMac
    var fingerprint: String { paired.fingerprint }
    /// Supplies the key for the next auth. Implemented by the app so Face ID runs only when needed.
    /// `watchScope`: the watch key, used in the background to serve the watch (limited connection).
    private let keyProvider: () async throws -> (key: any SigningKey, watchScope: Bool)
    /// The current connection was signed with the watch key: only watch actions, no session token.
    private(set) var watchScoped = false

    private var socket: (any BridgeChannel)?
    /// The room secrets of a relay pairing, read from the Keychain on each connect.
    private let relaySecrets: () -> RelayRoomSecrets?
    var isRelay: Bool { paired.relay != nil }
    private var runTask: Task<Void, Never>?
    private var pending: [String: CheckedContinuation<Data, Error>] = [:]
    private var nextId = 1
    private(set) var sessionToken: String?
    private var tokenExpires: Date?
    private var authFailures = 0
    private var subscriptions: Set<String> = []
    private var state: ConnectionState = .idle { didSet { onState?(state) } }

    init(paired: PairedMac, relaySecrets: @escaping () -> RelayRoomSecrets? = { nil },
         keyProvider: @escaping () async throws -> (key: any SigningKey, watchScope: Bool)) {
        self.paired = paired
        self.relaySecrets = relaySecrets
        self.keyProvider = keyProvider
    }

    func start() {
        guard runTask == nil else { return }
        runTask = Task { await runLoop() }
    }

    func stop() {
        runTask?.cancel()
        runTask = nil
        teardown(error: BridgeError.closed)
        state = .idle
    }

    private func runLoop() async {
        // `attempt` drives the backoff and only starts over after a stable connection (Reconnect).
        // `hostIndex` moves on only when a host could not be reached at all.
        var attempt = 0
        var hostIndex = 0
        while !Task.isCancelled {
            attempt += 1
            let host = paired.relay.flatMap { URL(string: $0.relay)?.host() } ?? paired.hosts[hostIndex % paired.hosts.count]
            state = .connecting(host: host, attempt: attempt)
            var onlineAt: Date?
            do {
                try await connect(host: host)
                onlineAt = Date()
                try await receiveLoop()
            } catch is CancellationError {
                break
            } catch {
                if onlineAt == nil { hostIndex += 1 }
                attempt = Reconnect.attempt(after: attempt, onlineFor: onlineAt.map { Date().timeIntervalSince($0) })
                // Close codes from the bridge or the relay: 4401 auth failed or admission denied, 4403 device
                // revoked, 4410 relay room deleted (pair again), 4429 rate limited.
                let code = socket?.closeCode ?? 0
                teardown(error: error)
                if Task.isCancelled { break }
                var authFailed = code == 4401
                if let e = error as? BridgeError, e.isServerReply, e.localizedDescription.lowercased().contains("auth failed") { authFailed = true }
                if authFailed { authFailures += 1 }
                let roomGone = isRelay && code == RelayMode.roomGone
                if code == 4403 || roomGone || authFailures >= 3 {
                    state = .rejected(reason: code == 4403 || roomGone
                        ? "\(paired.displayName) revoked this iPhone. Pair again."
                        : "\(paired.displayName) no longer accepts this iPhone's key. Pair again.")
                    runTask = nil
                    return
                }
                var wait = isRelay ? RelayMode.backoff(attempt: attempt) : Reconnect.backoff(attempt: attempt)
                // Stay under the bridge's limit of 5 failed auths per minute.
                if authFailed || code == 4429 { wait = max(wait, 15) }
                state = .offline(reason: Self.describe(error, relay: isRelay, machine: paired.displayName), retryIn: wait)
                try? await Task.sleep(for: .seconds(wait))
            }
        }
    }

    /// Wake up a sleeping retry, e.g. when the app returns to the foreground.
    func retryNow() {
        if case .online = state { return }
        runTask?.cancel()
        runTask = nil
        teardown(error: BridgeError.closed)
        start()
    }

    private static func describe(_ error: Error, relay: Bool, machine: String) -> String {
        let ns = error as NSError
        if relay, ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed, NSURLErrorCannotConnectToHost, NSURLErrorTimedOut:
                return "Can't reach the Clusty relay. Check this iPhone's internet connection."
            case NSURLErrorNotConnectedToInternet: return "No network."
            default: break
            }
        }
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorCancelled, NSURLErrorServerCertificateUntrusted: return "Certificate mismatch or connection cancelled."
            case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed: return "Can't reach your computer. Both devices need to be on the same Tailscale network."
            case NSURLErrorTimedOut: return "\(machine) did not answer."
            case NSURLErrorNotConnectedToInternet: return "No network."
            case NSURLErrorCannotConnectToHost: return "Check that it is awake and the bridge is running."
            default: break
            }
        }
        return error.localizedDescription
    }

    private func connect(host: String) async throws {
        let s: any BridgeChannel
        if let info = paired.relay {
            guard let secrets = relaySecrets() else { throw RelayError.missingSecrets }
            let r = try RelaySocket.paired(info, secrets: secrets)
            socket = r
            // Admission, the bridge, then a fresh XK handshake (empty message 3).
            _ = try await r.open(timeout: 25)
            // Every admission: the push token for this room (the relay prunes dead ones).
            if let token = PushToken.current { r.sendControl(RelayPhoneSession.pushTokenOp(token: token, sandbox: RelayMode.pushSandbox)) }
            s = r
        } else {
            s = Socket(host: host, port: paired.port, fingerprint: paired.fingerprint)
            socket = s
        }
        let hello = try await s.receive(timeout: 10) { ev -> Hello? in
            if case let .hello(h) = ev { return h }
            return nil
        }
        state = .authenticating
        let (key, watch) = try await keyProvider()
        // v1: bound to the pinned certificate. v2: bound to the Noise handshake hash, v2 prefixes.
        let message = s.authMessage(nonce: hello.nonce, deviceId: paired.deviceId, watch: watch)
        let sig = try key.sign(message).base64EncodedString()
        try await s.send(ClientRequest.auth(deviceId: paired.deviceId, sig: sig, scope: watch ? "watch" : nil).encoded(id: "auth"))
        let reply = try await s.receive(timeout: 10) { ev -> Data? in
            switch ev {
            case let .ok(_, data): return data
            case let .err(_, msg, code): throw BridgeError.reply(msg, code: code)
            default: return nil
            }
        }
        storeToken(try? JSONDecoder().decode(AuthReply.self, from: reply))
        watchScoped = watch
        authFailures = 0
        state = .online
        // The bridge's name for itself, for labels. Only when its id is the certificate we pinned.
        if let m = hello.machine, m.id == nil || m.id == paired.machineId { onEvent?(.hello(hello)) }
        send(.snapshot)
        for sid in subscriptions { send(.subscribe(sessionId: sid)) }
    }

    private func receiveLoop() async throws {
        guard let s = socket else { throw BridgeError.notConnected }
        let pinger = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                s.ping()
            }
        }
        defer { pinger.cancel() }
        while !Task.isCancelled {
            let ev = try await s.receive()
            handle(ev)
        }
    }

    private func handle(_ ev: ServerEvent) {
        switch ev {
        case let .ok(id?, data):
            if let c = pending.removeValue(forKey: id) { c.resume(returning: data) }
        case let .err(id?, msg, code):
            if let c = pending.removeValue(forKey: id) { c.resume(throwing: BridgeError.reply(msg, code: code)) }
            else { onEvent?(ev) }
        case .hello:
            break
        default:
            onEvent?(ev)
        }
    }

    private func storeToken(_ r: AuthReply?) {
        sessionToken = r?.sessionToken
        // Tokens live 10 min. Use the bridge's expiry when it sends one.
        tokenExpires = r?.expiresAt.map { Date(timeIntervalSince1970: $0 / 1000) } ?? Date().addingTimeInterval(600)
    }

    /// A session token with at least a minute left, refreshed over the socket when needed.
    private func freshToken() async throws -> String {
        if let t = sessionToken, let exp = tokenExpires, exp.timeIntervalSinceNow > 60 { return t }
        let r = try await request(.tokenRefresh, as: AuthReply.self)
        storeToken(r)
        guard let t = sessionToken else { throw BridgeError.notConnected }
        return t
    }

    private func teardown(error: Error) {
        socket?.close()
        socket = nil
        sessionToken = nil
        tokenExpires = nil
        let waiting = pending
        pending = [:]
        for c in waiting.values { c.resume(throwing: error) }
    }

    func send(_ req: ClientRequest) {
        switch req {
        case let .subscribe(sid): subscriptions.insert(sid)
        case let .unsubscribe(sid): subscriptions.remove(sid)
        default: break
        }
        guard state == .online, let s = socket, let data = try? req.encoded(id: nil) else { return }
        Task { try? await s.send(data) }
    }

    func request(_ req: ClientRequest) async throws -> Data {
        guard state == .online, let s = socket else { throw BridgeError.notConnected }
        // takeover.* carry the takeover id in `id` (the fixed wire contract), so the bridge's reply comes
        // back under that id. The takeover screen sends them one at a time, never two with the same id.
        let id: String
        if let tid = req.takeoverId {
            guard pending[tid] == nil else { throw BridgeError.server("A takeover request is still on its way.") }
            id = tid
        } else {
            id = "r\(nextId)"
            nextId += 1
        }
        let data = try req.encoded(id: id)
        let timeout = Task {
            try await Task.sleep(for: .seconds(req.timeout))
            if let c = self.pending.removeValue(forKey: id) { c.resume(throwing: BridgeError.timeout) }
        }
        defer { timeout.cancel() }
        return try await withCheckedThrowingContinuation { cont in
            pending[id] = cont
            Task {
                do { try await s.send(data) } catch {
                    if let c = self.pending.removeValue(forKey: id) { c.resume(throwing: error) }
                }
            }
        }
    }

    func upload(fileURL: URL, filename: String) async throws -> UploadResult {
        if isRelay { throw BridgeError.unavailableOverRelay }
        let token = try await freshToken()
        let host = paired.host
        var req = URLRequest(url: URL(string: "https://\(host):\(paired.port)/v1/upload")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 300
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        // Header values must be ASCII, so non-ASCII names are percent-encoded.
        let safeName = filename.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? "upload"
        req.setValue(safeName, forHTTPHeaderField: "X-Filename")
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let session = URLSession(configuration: .ephemeral, delegate: PinningDelegate(fingerprint: paired.fingerprint), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, resp) = try await session.upload(for: req, fromFile: fileURL)
        guard let http = resp as? HTTPURLResponse else { throw BridgeError.badResponse }
        guard (200..<300).contains(http.statusCode) else {
            let msg = (try? JSONDecoder().decode(ErrReply.self, from: data).text) ?? "Upload failed (\(http.statusCode))"
            throw BridgeError.server(msg)
        }
        return try JSONDecoder().decode(UploadResult.self, from: data)
    }

    func fetch(path: String) async throws -> Data {
        if isRelay { throw BridgeError.unavailableOverRelay }
        guard path.hasPrefix("/v1/"), !path.contains(".."), !path.contains("//") else { throw BridgeError.badResponse }
        let token = try await freshToken()
        var req = URLRequest(url: URL(string: "https://\(paired.host):\(paired.port)\(path)")!)
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.timeoutInterval = 60
        let session = URLSession(configuration: .ephemeral, delegate: PinningDelegate(fingerprint: paired.fingerprint), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else { throw BridgeError.badResponse }
        guard (200..<300).contains(http.statusCode) else {
            throw BridgeError.server((try? JSONDecoder().decode(ErrReply.self, from: data).text) ?? "Request failed (\(http.statusCode))")
        }
        return data
    }

    // MARK: Relay push (v2)

    /// Registers the APNs token for this machine's room at the relay. Only on a relay pairing.
    func registerRelayPush(token: String) {
        guard state == .online, let r = socket as? RelaySocket else { return }
        r.sendControl(RelayPhoneSession.pushTokenOp(token: token, sandbox: RelayMode.pushSandbox))
    }

    /// Deletes this phone's push tokens in the room (unpairing).
    func clearRelayPush() {
        guard let r = socket as? RelaySocket else { return }
        r.sendControl(["t": "pushTokenClear"])
    }

    // MARK: Pairing

    /// One-time pairing over a socket pinned to the QR fingerprint. Returns the new deviceId.
    /// The bridge answers only after the user confirms the SAS on the Mac, so the reply can take minutes.
    static func pair(offer: PairingOffer, name: String, keys: PairKeys) async throws -> String {
        if offer.isExpired { throw PairingError.expired }
        var lastError: Error = BridgeError.notConnected
        for host in [offer.host] + (offer.ip.map { [$0] } ?? []) {
            let s = Socket(host: host, port: offer.port, fingerprint: offer.fingerprint)
            defer { s.close() }
            do {
                _ = try await s.receive(timeout: 10) { ev -> Hello? in
                    if case let .hello(h) = ev { return h }
                    return nil
                }
                let req = ClientRequest.pair(name: name, keys: keys, mac: offer.mac(keys))
                try await s.send(req.encoded(id: "pair"))
                let wait = max(20, offer.expires.timeIntervalSinceNow + 10)
                let data = try await s.receive(timeout: wait) { ev -> Data? in
                    switch ev {
                    case let .ok(_, data): return data
                    case let .err(_, msg, code): throw BridgeError.reply(msg, code: code)
                    default: return nil
                    }
                }
                return try JSONDecoder().decode(PairReply.self, from: data).deviceId
            } catch let e as BridgeError {
                if e.isServerReply { throw e }
                lastError = e
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    /// Pairing through the relay (v2): admission with the QR's pair key, XK with the pairing payload in
    /// message 3, the SAS from the handshake hash (shown through `onSAS`), then the bridge's `ok` once the
    /// code was typed on the computer. Returns the deviceId and the machine id from the `hello` that follows.
    static func pairRelay(offer: RelayPairOffer, name: String, keys: PairKeys, secrets: RelayRoomSecrets,
                          onSAS: @escaping (String) -> Void) async throws -> (deviceId: String, machineId: String?) {
        if offer.isExpired { throw PairingError.expired }
        let room = try RelayKeys.roomId(rs: offer.rs, pid: offer.pid)
        let staticKey = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secrets.noiseStatic)
        let inputs = RelayPairInputs(name: RelayPairing.fitName(name), pubkey: keys.pubkey, approvalPubkey: keys.approval,
                                     watchApprovalPubkey: keys.watch, roomSecret: secrets.roomSecret)
        let payload = try RelayPairing.payload(offer: offer, phoneStatic: staticKey.publicKey.rawRepresentation, inputs)
        let session = RelayPhoneSession(room: room, admitKey: try RelayKeys.pairAdmitKey(s: offer.s, room: room),
                                        rs: offer.rs, pid: offer.pid, staticKey: staticKey, payload3: payload)
        let s = RelaySocket(url: offer.connectURL, session: session)
        defer { s.close() }
        let h = try await s.open(timeout: 20)
        // The phone shows the code and sends nothing until the bridge answers.
        onSAS(RelayKeys.sas(handshakeHash: h))
        let wait = max(20, offer.expires.timeIntervalSinceNow + 10)
        let data = try await s.receive(timeout: wait) { ev -> Data? in
            switch ev {
            case let .ok(_, data): return data
            case let .err(_, msg, code): throw BridgeError.reply(msg, code: code)
            default: return nil
            }
        }
        let deviceId = try JSONDecoder().decode(PairReply.self, from: data).deviceId
        // The bridge goes on with hello in the same channel: its machine id is pinned for this pairing.
        let hello = try? await s.receive(timeout: 10) { ev -> Hello? in
            if case let .hello(h) = ev { return h }
            return nil
        }
        return (deviceId, hello?.machine?.id)
    }
}
