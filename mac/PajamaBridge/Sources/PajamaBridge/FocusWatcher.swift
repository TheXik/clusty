import AppKit
import BridgeCore
import Foundation

/// Watches the focused iTerm2 tab while iTerm2 is frontmost and finds the Claude account it runs.
/// Once a second it asks iTerm2 for the focused session id, matches it to a `claude` process of this
/// user by ITERM_SESSION_ID and reads that account's non-secret oauthAccount block.
@MainActor
final class FocusWatcher: ObservableObject {
    static let shared = FocusWatcher()
    nonisolated static let itermBundle = "com.googlecode.iterm2"
    /// Test hook PAJAMA_FOCUS_SESSION: a fixed session, followed even while iTerm2 is in the background.
    nonisolated static let fixedSession: String? = {
        let v = ProcessInfo.processInfo.environment["PAJAMA_FOCUS_SESSION"] ?? ""
        return v.isEmpty ? nil : v.uppercased()
    }()

    @Published private(set) var account: AccountInfo?
    @Published private(set) var usage: UsageSnapshot?
    /// Bumped when the focused account changes, so the island can show the tag for a moment.
    @Published private(set) var changed = 0
    /// The focused iTerm2 session (uppercase unique id), nil while iTerm2 is not frontmost or cannot be asked.
    @Published private(set) var focusedSession: String?
    /// Called on the main actor whenever `focusedSession` changes (desktop.json writes at once).
    var onSessionChange: (@MainActor () -> Void)?

    private var timer: Timer?
    private var busy = false
    private var backoffUntil = Date.distantPast
    private let worker = FocusWorker()

    private var observing = false
    /// Who needs the watcher: the island, and the attention bubble while attention items exist.
    private var reasons: Set<String> = []
    private var enabled: Bool { !reasons.isEmpty }

    /// Starts following iTerm2 focus. Only asks iTerm2 while it is the frontmost app.
    func begin(_ reason: String = "island") {
        reasons.insert(reason)
        if !observing {
            observing = true
            observe()
        }
        setActive(Self.fixedSession != nil || NSWorkspace.shared.frontmostApplication?.bundleIdentifier == Self.itermBundle)
    }

    func end(_ reason: String = "island") {
        reasons.remove(reason)
        if !enabled { setActive(false) }
    }

    private func observe() {
        let nc = NSWorkspace.shared.notificationCenter
        nc.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
            let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            let isIterm = FocusWatcher.fixedSession != nil || app?.bundleIdentifier == FocusWatcher.itermBundle
            Task { @MainActor in FocusWatcher.shared.setActive(isIterm) }
        }
    }

    private func setActive(_ on: Bool) {
        if on && enabled {
            guard timer == nil else { return }
            let t = Timer(timeInterval: 1, repeats: true) { _ in
                Task { @MainActor in FocusWatcher.shared.tick() }
            }
            RunLoop.main.add(t, forMode: .common)
            timer = t
            tick()
        } else {
            timer?.invalidate()
            timer = nil
            publish(nil, nil)
            publishSession(nil)
        }
    }

    private func tick() {
        guard !busy, Date() >= backoffUntil else { return }
        busy = true
        let worker = self.worker
        Task.detached {
            let result = worker.lookup()
            await MainActor.run {
                let w = FocusWatcher.shared
                w.busy = false
                guard w.timer != nil else { return }
                switch result {
                case .account(let s, let a, let u): w.publish(a, u); w.publishSession(s)
                case .none(let s): w.publish(nil, nil); w.publishSession(s)
                case .unavailable:
                    // Automation not allowed yet, or iTerm2 busy: ask again later, not every second.
                    w.backoffUntil = Date().addingTimeInterval(15)
                    w.publish(nil, nil)
                    w.publishSession(nil)
                }
            }
        }
    }

    private func publish(_ a: AccountInfo?, _ u: UsageSnapshot?) {
        if a != account {
            account = a
            if a != nil { changed += 1 }
        }
        if u != usage { usage = u }
    }

    private func publishSession(_ s: String?) {
        guard s != focusedSession else { return }
        focusedSession = s
        onSessionChange?()
    }
}

enum FocusResult: Sendable {
    /// The focused session runs Claude with this account.
    case account(String, AccountInfo, UsageSnapshot?)
    /// The focused session runs no Claude.
    case none(String)
    case unavailable
}

/// Runs off the main thread, one lookup at a time.
final class FocusWorker: @unchecked Sendable {
    private struct ClaudeProc { let session: String?; let configDir: String? }
    private var procs: [ClaudeProc] = []
    private var procsAt = Date.distantPast
    private var oauthCache: [String: (mtime: Date, account: OAuthAccount?)] = [:]
    private let lock = NSLock()

    private let home = NSHomeDirectory()
    private var pajamaHome: String {
        let env = ProcessInfo.processInfo.environment["PAJAMA_HOME"] ?? ""
        return env.isEmpty ? (home as NSString).appendingPathComponent(".pajama") : env
    }

    func lookup() -> FocusResult {
        lock.lock()
        defer { lock.unlock() }
        guard let session = focusedSession() else { return .unavailable }
        if Date().timeIntervalSince(procsAt) > 2 { refreshProcs() }
        guard let p = procs.first(where: { $0.session == session }) else { return .none(session) }
        let registry = AccountRegistry.load(pajamaHome: pajamaHome)
        let oauth = oauthAccount(at: AccountResolver.claudeJSONPath(configDir: p.configDir, home: home))
        let info = AccountResolver.resolve(configDir: p.configDir, oauth: oauth, registry: registry, home: home)
        let usage = info.id.flatMap { UsageSnapshot.load(pajamaHome: pajamaHome, id: $0) }
        return .account(session, info, usage)
    }

    /// The focused session's unique id, or nil when iTerm2 cannot be asked (no permission, no window).
    private func focusedSession() -> String? {
        if let fixed = FocusWatcher.fixedSession { return fixed }
        let script = "with timeout of 2 seconds\ntell application id \"\(FocusWatcher.itermBundle)\" to get unique id of current session of current window\nend timeout"
        guard let r = runTool("/usr/bin/osascript", ["-e", script], timeout: 3), r.status == 0 else { return nil }
        let id = r.out.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        return id.isEmpty ? nil : id
    }

    /// `claude` processes of this user with their iTerm2 session and config folder.
    private func refreshProcs() {
        procsAt = Date()
        guard let r = runTool("/usr/bin/pgrep", ["-x", "-U", String(getuid()), "claude"], timeout: 2) else { procs = []; return }
        procs = r.out.split(separator: "\n").compactMap { Int32($0.trimmingCharacters(in: .whitespaces)) }.compactMap { pid in
            guard let env = ProcEnv.environment(pid: pid) else { return nil }
            return ClaudeProc(session: ProcEnv.sessionUUID(fromItermSessionID: env["ITERM_SESSION_ID"]),
                              configDir: env["CLAUDE_CONFIG_DIR"])
        }
    }

    /// Re-reads a .claude.json only when it changed. Keeps nothing but the parsed oauthAccount.
    private func oauthAccount(at path: String) -> OAuthAccount? {
        let mtime = (try? FileManager.default.attributesOfItem(atPath: path)[.modificationDate] as? Date) ?? .distantPast
        if let c = oauthCache[path], c.mtime == mtime { return c.account }
        let account = FileManager.default.contents(atPath: path).flatMap(OAuthAccount.parse(claudeJSON:))
        oauthCache[path] = (mtime, account)
        return account
    }
}
