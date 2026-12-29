import AppKit
import BridgeCore
import Foundation

struct LogEntry: Identifiable {
    let id: Int
    let text: String
    let level: LogLevel
    let fromApp: Bool
}

enum Phase: Equatable {
    case stopped
    case starting
    case listening
    case stopping
    case external(pid: Int32)
    case failed(String)
    /// The bridge exited on its own, the next try starts after `delay` seconds.
    case restarting(attempt: Int, delay: Int)
}

/// Why the island pulses.
enum PulseKind {
    case connected, disconnected, crashed
}

/// What the menu bar dot shows.
enum Indicator: Equatable {
    case stopped, busy, listening, connected(Int), failed
}

/// Starts the bridge (the app's own Contents/MacOS/clusty serve, or `node <repo>/bridge/src/cli.ts serve`
/// with the developer setting), reads its output and stops it cleanly.
/// It only ever signals the process it started itself.
@MainActor
final class BridgeController: ObservableObject {
    static let shared = BridgeController()

    @Published private(set) var phase: Phase = .stopped
    @Published private(set) var url: String?
    @Published private(set) var fingerprint: String?
    @Published private(set) var clients = 0
    @Published private(set) var startedAt: Date?
    @Published private(set) var lastWarnAt: Date?
    @Published private(set) var pairingName: String?
    @Published private(set) var pairingAt: Date?
    @Published private(set) var nodePath: String?
    @Published private(set) var lines: [LogEntry] = []
    /// Bumped when a device connects or disconnects and when the bridge stops on its own.
    @Published private(set) var pulse = 0
    private(set) var pulseKind: PulseKind = .connected
    /// From an unexpected exit until the bridge listens again (or gives up, or the user stops it).
    @Published private(set) var autoRestarting = false
    /// Why the last run died, from its stderr ("EADDRINUSE 7878", a stack top).
    @Published private(set) var lastCrashReason: String?

    private var process: Process?
    private var stopRequested = false
    private var restartAfterStop = false
    private var stopWaiters: [() -> Void] = []
    private var killTimers: [DispatchWorkItem] = []
    private var nextId = 0
    private var node: NodeInfo?
    private var pollTimer: Timer?
    private var polling = false
    private let maxLines = 500
    /// The last stderr lines of the current run, for the crash reason.
    private var stderrTail: [String] = []
    private var restartPolicy = RestartPolicy()
    /// Crashes in a row since the last stable run or user start, for Clusty's mood.
    var crashStreak: Int { restartPolicy.attempt }
    private var restartWork: DispatchWorkItem?
    private var listenedAt: Date?
    /// Each launch gets an id, so late pipe or exit events of an earlier run are ignored.
    private var runId = 0
    private var openPipes = 0
    private var pendingExit: (status: Int32, signaled: Bool)?

    /// The checkout a developer build came from: build.sh writes it into the installed app's Info.plist
    /// (`ClustyRepoPath`) in dev mode only, so no path is compiled into the binary and a release build
    /// has none. "" when the key is missing or that folder holds no bridge.
    static let defaultRepo: String = {
        guard let path = Bundle.main.object(forInfoDictionaryKey: "ClustyRepoPath") as? String, !path.isEmpty else { return "" }
        let url = URL(fileURLWithPath: path)
        return FileManager.default.fileExists(atPath: url.appendingPathComponent("bridge/src/cli.ts").path) ? url.path : ""
    }()

    var repoPath: String {
        let v = UserDefaults.standard.string(forKey: "repoPath") ?? ""
        return v.isEmpty ? Self.defaultRepo : (v as NSString).expandingTildeInPath
    }

    /// Contents/MacOS/clusty of this app, nil in a developer build without it.
    var embeddedBinary: String? { BridgeLaunch.embeddedBinary(bundle: Bundle.main.bundleURL) }

    /// The "bridgeSource" setting: embedded (the app's own clusty), repo (developer checkout) or automatic.
    var source: BridgeSource {
        BridgeLaunch.source(setting: UserDefaults.standard.string(forKey: "bridgeSource"), embeddedAvailable: embeddedBinary != nil)
    }

    /// One line for the log and Settings: what Start runs.
    var sourceDescription: String {
        switch source {
        case .embedded: return "built-in clusty \(embeddedBinary ?? "(missing from this build)")"
        case .repo: return "repo checkout \(repoPath)"
        }
    }

    /// Stand-in executable for testing (env PAJAMA_BRIDGE_COMMAND or the bridgeCommand default). Only in
    /// developer builds: the released app runs its own signed clusty or a checkout, never a command from a setting.
    var standIn: String? {
        #if CLUSTY_RELEASE
        return nil
        #else
        let env = ProcessInfo.processInfo.environment["PAJAMA_BRIDGE_COMMAND"]
        let v = (env?.isEmpty == false ? env : nil) ?? UserDefaults.standard.string(forKey: "bridgeCommand")
        return (v?.isEmpty == false) ? v : nil
        #endif
    }

    var port: Int { PortCheck.bridgePort() }
    var ownsProcess: Bool { process != nil }
    var canStart: Bool {
        switch phase { case .stopped, .failed, .external, .restarting: return process == nil
        default: return false }
    }

    var indicator: Indicator {
        switch phase {
        case .stopped: return .stopped
        case .starting, .stopping, .restarting: return .busy
        case .failed: return .failed
        case .external: return .listening
        case .listening:
            if clients > 0 { return .connected(clients) }
            if let w = lastWarnAt, Date().timeIntervalSince(w) < 60 { return .busy }
            return .listening
        }
    }

    var statusTitle: String {
        switch phase {
        case .stopped: return "Stopped"
        case .starting: return "Starting…"
        case .stopping: return "Stopping…"
        case .external(let pid): return "A bridge is already running outside this app (pid \(pid))"
        case .failed(let msg): return msg
        case .restarting(_, let delay): return "Restarting in \(delay) s"
        case .listening:
            if clients > 0 { return clients == 1 ? "Phone connected" : "\(clients) devices connected" }
            return "Listening on \(url ?? "?")"
        }
    }

    // MARK: lifecycle

    func appLaunched() {
        append("Clusty opened. Bridge: \(sourceDescription)", .plain, fromApp: true)
        if let s = standIn { append("Stand-in command: \(s)", .plain, fromApp: true) }
        pollTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in
            Task { @MainActor in BridgeController.shared.tick() }
        }
        pollExternal()
        if UserDefaults.standard.bool(forKey: "autoStart") { start() }
    }

    /// Every 5 s: expire the warn tint and the pairing note, and look for an outside bridge.
    private func tick() {
        if let w = lastWarnAt, Date().timeIntervalSince(w) >= 60 { lastWarnAt = nil }
        if let at = pairingAt, pairingName != nil, Date().timeIntervalSince(at) >= 300 { pairingName = nil }
        pollExternal()
    }

    /// While this app runs nothing, show a bridge someone started in a terminal.
    private func pollExternal() {
        guard process == nil, !polling else { return }
        switch phase { case .stopped, .external: break
        default: return }
        polling = true
        let port = self.port
        Task.detached {
            let r = PortCheck.listeners(port: port)
            await MainActor.run {
                let c = BridgeController.shared
                c.polling = false
                guard c.process == nil else { return }
                switch (c.phase, r) {
                case (.stopped, .success(let pids)) where !pids.isEmpty: c.phase = .external(pid: pids[0])
                case (.external, .success(let pids)) where pids.isEmpty: c.phase = .stopped
                case (.external, .success(let pids)): c.phase = .external(pid: pids[0])
                default: break
                }
            }
        }
    }

    /// Start from the user (button, menu, autoStart): forgets earlier crashes.
    func start() {
        guard canStart else { return }
        cancelRestart()
        restartPolicy.reset()
        autoRestarting = false
        lastCrashReason = nil
        begin()
    }

    private func begin() {
        guard canStart else { return }
        let repo = repoPath
        let source = self.source
        let embedded = embeddedBinary
        let standIn = self.standIn
        if standIn == nil {
            // Fail early and say what is missing, before the port check and the node lookup.
            switch BridgeLaunch.precheck(source: source, embedded: embedded, repo: repo) {
            case .noEmbeddedBinary:
                phase = .failed("This build of Clusty has no built-in bridge. Choose the repo checkout in Settings.")
                return
            case .noRepoBridge(let cli):
                phase = .failed("Bridge not found at \(cli). Fix the repo folder in Settings.")
                return
            case .noNode, nil: break
            }
        }
        phase = .starting
        let port = self.port
        let cachedNode = node
        Task.detached {
            // Port first: never start a second bridge next to one that already runs.
            let ports = PortCheck.listeners(port: port)
            // Only the repo bridge needs node. The built-in one only wants the login shell's PATH.
            let needsNode = standIn == nil && source == .repo
            let found = (needsNode && cachedNode == nil) ? NodeLocator.find() : cachedNode
            let loginPath = (standIn == nil && source == .embedded) ? LoginShell.path() : nil
            await MainActor.run {
                BridgeController.shared.launch(ports: ports, node: found, loginPath: loginPath, source: source, embedded: embedded,
                                               repo: repo, standIn: standIn, port: port)
            }
        }
    }

    private func launch(ports: Result<[Int32], PortCheck.Failure>, node found: NodeInfo?, loginPath: String?, source: BridgeSource,
                        embedded: String?, repo: String, standIn: String?, port: Int) {
        guard phase == .starting, process == nil else { return }
        switch ports {
        case .failure:
            phase = .failed("Could not check port \(port) with lsof, not starting.")
            return
        case .success(let pids) where !pids.isEmpty:
            phase = .external(pid: pids[0])
            append("Port \(port) is already in use by pid \(pids[0]), not starting a second bridge.", .warn, fromApp: true)
            return
        default: break
        }

        let p = Process()
        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        var pathParts: [String] = []
        var workDir = "\(repo)/bridge"
        if let standIn {
            p.executableURL = URL(fileURLWithPath: (standIn as NSString).expandingTildeInPath)
            p.arguments = []
        } else {
            switch BridgeLaunch.plan(source: source, embedded: embedded, repo: repo, node: found, home: home) {
            case .failure(.noNode):
                phase = .failed("Node \(NodeLocator.minMajor) or newer not found (login shell and ~/.nvm).")
                return
            case .failure(.noEmbeddedBinary):
                phase = .failed("This build of Clusty has no built-in bridge. Choose the repo checkout in Settings.")
                return
            case .failure(.noRepoBridge(let cli)):
                phase = .failed("Bridge not found at \(cli). Fix the repo folder in Settings.")
                return
            case .success(let plan):
                if source == .repo, let found {
                    node = found
                    nodePath = found.path
                }
                p.executableURL = URL(fileURLWithPath: plan.executable)
                p.arguments = plan.arguments
                workDir = plan.workingDirectory
                pathParts += plan.pathPrefix
                if let lp = source == .repo ? found?.loginPath : loginPath { pathParts.append(lp) }
            }
        }
        pathParts += ["\(home)/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        env["PATH"] = pathParts.joined(separator: ":")
        p.environment = env
        p.currentDirectoryURL = URL(fileURLWithPath: workDir)
        p.standardInput = FileHandle.nullDevice

        let out = Pipe(), err = Pipe()
        p.standardOutput = out
        p.standardError = err
        runId += 1
        let run = runId
        openPipes = 2
        pendingExit = nil
        attach(out, isErr: false, run: run)
        attach(err, isErr: true, run: run)
        p.terminationHandler = { proc in
            let status = proc.terminationStatus
            let reason = proc.terminationReason
            Task { @MainActor in BridgeController.shared.processEnded(run: run, status: status, signaled: reason == .uncaughtSignal) }
        }
        do {
            try p.run()
        } catch {
            phase = .failed("Could not start the bridge: \(error.localizedDescription)")
            return
        }
        process = p
        stopRequested = false
        stderrTail = []
        listenedAt = nil
        startedAt = Date()
        url = nil
        clients = 0
        lastWarnAt = nil
        pairingName = nil
        append("Started \(p.executableURL!.path) \(p.arguments!.joined(separator: " ")) (pid \(p.processIdentifier))", .plain, fromApp: true)
    }

    /// SIGINT (the bridge logs "shutting down"), SIGTERM after 5 s, SIGKILL after 10 s.
    func stop(then done: (() -> Void)? = nil) {
        if process != nil, pendingExit != nil {
            // Already exited, only the last output is still coming in.
            stopRequested = true
            if let done { stopWaiters.append(done) }
            return
        }
        guard let p = process else {
            // Waiting for an automatic restart: Stop cancels it.
            if case .restarting = phase {
                cancelRestart()
                autoRestarting = false
                phase = .stopped
                append("Automatic restart cancelled.", .plain, fromApp: true)
            }
            done?()
            return
        }
        if let done { stopWaiters.append(done) }
        if stopRequested { return }
        stopRequested = true
        phase = .stopping
        append("Stopping (SIGINT)…", .plain, fromApp: true)
        let pid = p.processIdentifier
        kill(pid, SIGINT)
        let term = DispatchWorkItem { [weak p] in
            guard let p, p.isRunning else { return }
            Task { @MainActor in BridgeController.shared.append("Still running after 5 s, sending SIGTERM.", .warn, fromApp: true) }
            kill(pid, SIGTERM)
        }
        let hard = DispatchWorkItem { [weak p] in
            guard let p, p.isRunning else { return }
            Task { @MainActor in BridgeController.shared.append("Still running after 10 s, sending SIGKILL.", .warn, fromApp: true) }
            kill(pid, SIGKILL)
        }
        killTimers = [term, hard]
        DispatchQueue.main.asyncAfter(deadline: .now() + 5, execute: term)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10, execute: hard)
    }

    func restart() {
        if process == nil { start(); return }
        restartPolicy.reset()
        restartAfterStop = true
        stop()
    }

    /// The exit can arrive before the last stderr lines. Wait for both pipes to close (at most 1 s),
    /// so the crash reason sees the whole stack trace.
    private func processEnded(run: Int, status: Int32, signaled: Bool) {
        guard run == runId, process != nil else { return }
        pendingExit = (status, signaled)
        if openPipes <= 0 { finishExit(run: run); return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
            Task { @MainActor in BridgeController.shared.finishExit(run: run) }
        }
    }

    private func pipeClosed(run: Int) {
        guard run == runId else { return }
        openPipes -= 1
        if openPipes <= 0, pendingExit != nil { finishExit(run: run) }
    }

    private func finishExit(run: Int) {
        guard run == runId, let e = pendingExit else { return }
        pendingExit = nil
        exited(status: e.status, signaled: e.signaled)
    }

    private func exited(status: Int32, signaled: Bool) {
        killTimers.forEach { $0.cancel() }
        killTimers = []
        let wanted = stopRequested
        let ranStable = listenedAt.map { Date().timeIntervalSince($0) >= RestartPolicy.stableAfter } ?? false
        process = nil
        stopRequested = false
        clients = 0
        url = nil
        startedAt = nil
        pairingName = nil
        let how = signaled ? "signal \(status)" : "code \(status)"
        append("Bridge exited (\(how)).", wanted ? .plain : .error, fromApp: true)
        if wanted {
            phase = .stopped
            autoRestarting = false
        } else {
            let reason = CrashReason.from(stderr: stderrTail)
            lastCrashReason = reason
            if reason != nil { append("Reason: \(reason!)", .error, fromApp: true) }
            if let delay = restartPolicy.recordFailure(at: Date(), ranStable: ranStable), !restartAfterStop {
                scheduleRestart(after: delay)
            } else {
                autoRestarting = false
                let n = restartPolicy.failures.count
                let why = reason.map { "\($0) (\(how))" } ?? "The bridge stopped on its own (\(how))"
                phase = .failed(n >= RestartPolicy.maxFailures ? "\(why), \(n) times in 3 min. See the log." : "\(why). See the log.")
                firePulse(.crashed)
            }
        }
        let waiters = stopWaiters
        stopWaiters = []
        waiters.forEach { $0() }
        if restartAfterStop {
            restartAfterStop = false
            start()
        }
    }

    private func scheduleRestart(after delay: TimeInterval) {
        cancelRestart()
        autoRestarting = true
        let attempt = restartPolicy.attempt
        phase = .restarting(attempt: attempt, delay: Int(delay))
        append("Restarting in \(Int(delay)) s (try \(attempt)).", .warn, fromApp: true)
        let work = DispatchWorkItem {
            Task { @MainActor in
                let c = BridgeController.shared
                guard case .restarting = c.phase else { return }
                c.restartWork = nil
                c.begin()
            }
        }
        restartWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func cancelRestart() {
        restartWork?.cancel()
        restartWork = nil
    }

    // MARK: output

    private func attach(_ pipe: Pipe, isErr: Bool, run: Int) {
        let buffer = LineBuffer()
        pipe.fileHandleForReading.readabilityHandler = { h in
            let data = h.availableData
            let lines: [String]
            let eof = data.isEmpty
            if eof {
                h.readabilityHandler = nil
                lines = buffer.flush()
            } else {
                lines = buffer.feed(data)
            }
            guard !lines.isEmpty || eof else { return }
            Task { @MainActor in
                let c = BridgeController.shared
                if !lines.isEmpty { c.ingest(lines, isErr: isErr) }
                if eof { c.pipeClosed(run: run) }
            }
        }
    }

    private func ingest(_ raw: [String], isErr: Bool) {
        for line in raw where !line.trimmingCharacters(in: .whitespaces).isEmpty {
            let parsed = LogParser.parse(line)
            let level: LogLevel = (parsed.level == .plain && isErr) ? .error : parsed.level
            append(line, level, fromApp: false)
            if isErr {
                stderrTail.append(line)
                if stderrTail.count > 20 { stderrTail.removeFirst(stderrTail.count - 20) }
            }
            guard let event = parsed.event else { continue }
            switch event {
            case .listening(let u, _, let fp):
                url = u
                fingerprint = fp
                if phase == .starting { phase = .listening }
                listenedAt = Date()
                autoRestarting = false
            case .clientAuthenticated(let n):
                clients = n ?? clients + 1
                pairingName = nil
                firePulse(.connected)
            case .clientDisconnected(let n):
                clients = n ?? max(0, clients - 1)
                firePulse(.disconnected)
            case .pairingWaiting(let name):
                pairingName = name ?? "a device"
                pairingAt = Date()
            case .devicePaired:
                pairingName = nil
            case .tlsClientError:
                lastWarnAt = Date()
            case .shuttingDown:
                if phase != .stopping { phase = .stopping }
            }
        }
    }

    func append(_ text: String, _ level: LogLevel, fromApp: Bool) {
        lines.append(LogEntry(id: nextId, text: text, level: level, fromApp: fromApp))
        nextId += 1
        if lines.count > maxLines { lines.removeFirst(lines.count - maxLines) }
    }

    func copyLog() {
        let text = lines.map(\.text).joined(separator: "\n")
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    func forgetNode() { node = nil }

    private func firePulse(_ kind: PulseKind) {
        pulseKind = kind
        pulse += 1
    }

    var recentLines: ArraySlice<LogEntry> { lines.suffix(5) }
}

/// Splits a byte stream into lines. Each pipe has its own buffer and one reader queue.
private final class LineBuffer: @unchecked Sendable {
    private var pending = Data()

    func feed(_ data: Data) -> [String] {
        pending.append(data)
        var lines: [String] = []
        while let nl = pending.firstIndex(of: 0x0A) {
            lines.append(String(decoding: pending[pending.startIndex..<nl], as: UTF8.self))
            pending = Data(pending[pending.index(after: nl)...])
        }
        return lines
    }

    func flush() -> [String] {
        defer { pending = Data() }
        return pending.isEmpty ? [] : [String(decoding: pending, as: UTF8.self)]
    }
}
