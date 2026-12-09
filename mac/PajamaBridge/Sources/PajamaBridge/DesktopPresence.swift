import AppKit
import BridgeCore
import CoreGraphics
import Foundation

/// The ~/.pajama folder (PAJAMA_HOME overrides), same rule as the bridge and FocusWorker.
enum PajamaHome {
    static var path: String {
        let env = ProcessInfo.processInfo.environment["PAJAMA_HOME"] ?? ""
        return env.isEmpty ? (NSHomeDirectory() as NSString).appendingPathComponent(".pajama") : env
    }

    static func file(_ name: String) -> String { (path as NSString).appendingPathComponent(name) }

    /// Writes 0600 through a temp file and a rename, so a reader never sees half a file.
    @discardableResult
    static func writeAtomically(_ data: Data, to file: String) -> Bool {
        let dir = (file as NSString).deletingLastPathComponent
        let fm = FileManager.default
        if !fm.fileExists(atPath: dir) {
            try? fm.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        }
        let tmp = "\(file).tmp-\(getpid())"
        guard fm.createFile(atPath: tmp, contents: data, attributes: [.posixPermissions: 0o600]) else { return false }
        chmod(tmp, 0o600)
        if rename(tmp, file) != 0 {
            unlink(tmp)
            return false
        }
        return true
    }
}

/// Writes ~/.pajama/desktop.json: idle time, screen lock, the front app, the focused iTerm2 session,
/// the items the user has seen and the bubble's focus request. Every 5 s and at once on every event.
@MainActor
final class DesktopPresence {
    static let shared = DesktopPresence()

    private(set) var seen: [String: Double] = [:]
    private(set) var idleS: Double = 0
    private(set) var locked = false
    private var focus: DesktopFocus?
    private var timer: Timer?
    private var started = false
    private let file = PajamaHome.file("desktop.json")

    var frontApp: String? { NSWorkspace.shared.frontmostApplication?.bundleIdentifier }

    /// The focused iTerm2 session, only while iTerm2 is frontmost (the PAJAMA_FOCUS_SESSION test hook always).
    var focusedSession: String? {
        guard FocusWatcher.fixedSession != nil || frontApp == BubblePolicy.itermBundle else { return nil }
        return FocusWatcher.shared.focusedSession
    }

    func start() {
        guard !started else { return }
        started = true
        // Keep what was seen before a relaunch, so old bubbles do not pop up again.
        if let data = FileManager.default.contents(atPath: file), let old = DesktopState.parse(data) {
            seen = DesktopState.pruned(old.seen, now: AttentionTime.ms(Date()))
        }
        FocusWatcher.shared.onSessionChange = { DesktopPresence.shared.event() }
        NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification,
                                                          object: nil, queue: .main) { _ in
            Task { @MainActor in DesktopPresence.shared.event() }
        }
        let dnc = DistributedNotificationCenter.default()
        for name in ["com.apple.screenIsLocked", "com.apple.screenIsUnlocked"] {
            dnc.addObserver(forName: Notification.Name(name), object: nil, queue: .main) { _ in
                Task { @MainActor in DesktopPresence.shared.event() }
            }
        }
        let t = Timer(timeInterval: 5, repeats: true) { _ in
            Task { @MainActor in DesktopPresence.shared.write() }
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
        event()
    }

    /// Something changed: refresh, mark what the user looks at as seen, write, re-decide the bubble.
    func event() {
        sample()
        markLookedAt(AttentionWatcher.shared.items)
        write()
        BubbleController.shared.evaluate()
    }

    /// Idle seconds and screen lock, read fresh.
    func sample() {
        let any = CGEventType(rawValue: ~0) ?? .null
        idleS = max(0, CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: any))
        let dict = CGSessionCopyCurrentDictionary() as? [String: Any]
        locked = (dict?["CGSSessionScreenIsLocked"] as? Bool) ?? ((dict?["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue ?? false)
    }

    /// Items whose session the user has in front in iTerm2 count as seen.
    /// Returns true when it marked something.
    @discardableResult
    func markLookedAt(_ items: [AttentionItem]) -> Bool {
        // focusedSession is nil unless iTerm2 is frontmost (or the test hook is set).
        guard let session = focusedSession else { return false }
        let now = AttentionTime.ms(Date())
        var changed = false
        for item in items where seen[item.id] == nil
            && BubblePolicy.isLooking(at: item, frontApp: BubblePolicy.itermBundle, focusedSession: session) {
            seen[item.id] = now
            changed = true
        }
        return changed
    }

    func markSeen(_ id: String) {
        seen[id] = AttentionTime.ms(Date())
        event()
    }

    /// The Show button: the bridge raises this tab when it sees a new nonce under 10 s old.
    /// Written at once, so the request never waits for the next event or the 5 s timer.
    func requestFocus(tabId: String) {
        focus = DesktopFocus(tabId: tabId, nonce: Self.nonce(), at: AttentionTime.ms(Date()))
        write()
    }

    /// New attention items arrived. Marks the ones in front as seen and writes if that changed anything.
    func itemsChanged(_ items: [AttentionItem]) {
        if markLookedAt(items) { write() }
    }

    func write() {
        let now = AttentionTime.ms(Date())
        sample()
        seen = DesktopState.pruned(seen, now: now)
        // The bridge only acts on a request under 10 s old, so an old one is just noise.
        if let f = focus, now - f.at > 60_000 { focus = nil }
        let state = DesktopState(pid: getpid(), at: now, idleS: idleS, locked: locked, frontApp: frontApp,
                                 focusedSession: focusedSession, seen: seen, focus: focus)
        PajamaHome.writeAtomically(state.encoded(), to: file)
    }

    private static func nonce() -> String {
        var bytes = [UInt8](repeating: 0, count: 16)
        if SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) != errSecSuccess {
            return UUID().uuidString
        }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
