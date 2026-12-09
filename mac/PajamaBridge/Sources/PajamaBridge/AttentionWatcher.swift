import BridgeCore
import Foundation

/// Reads ~/.pajama/attention.json whenever it changes and feeds the bubble.
/// A 1 s stat (inode, size, mtime) instead of a file system event source: the bridge replaces the file
/// with a rename, which a watch on the old file would miss. The same tick re-decides the bubble,
/// so idle and focus changes take effect within a second.
@MainActor
final class AttentionWatcher {
    static let shared = AttentionWatcher()

    private(set) var items: [AttentionItem] = []
    private var stamp: Stamp?
    private var timer: Timer?
    private let file = PajamaHome.file("attention.json")

    private struct Stamp: Equatable {
        let inode: UInt64
        let size: Int64
        let mtimeNs: Int64
    }

    func start() {
        guard timer == nil else { return }
        let t = Timer(timeInterval: 1, repeats: true) { _ in
            Task { @MainActor in AttentionWatcher.shared.tick() }
        }
        RunLoop.main.add(t, forMode: .common)
        timer = t
        tick()
    }

    private func tick() {
        let s = currentStamp()
        if s != stamp || (!items.isEmpty && !writerAlive) {
            stamp = s
            reload(exists: s != nil)
        }
        DesktopPresence.shared.sample()
        BubbleController.shared.evaluate()
        ClustyMood.shared.refresh()
    }

    private func reload(exists: Bool) {
        var next: [AttentionItem]
        if exists {
            guard let data = FileManager.default.contents(atPath: file), let f = AttentionFile.parse(data) else { return }
            writerPid = f.pid
            next = writerAlive ? f.items : []
        } else {
            next = []
        }
        guard next != items else { return }
        items = next
        // The focused session matters while anything waits, also with the island off.
        if items.isEmpty { FocusWatcher.shared.end("attention") } else { FocusWatcher.shared.begin("attention") }
        DesktopPresence.shared.itemsChanged(items)
    }

    /// The bridge that wrote the file still runs (no pid: an older bridge, trusted as before).
    private var writerPid: Int32?
    private var writerAlive: Bool {
        guard let p = writerPid, p > 0 else { return true }
        return kill(p, 0) == 0 || errno == EPERM
    }

    private func currentStamp() -> Stamp? {
        var st = stat()
        guard stat(file, &st) == 0 else { return nil }
        return Stamp(inode: UInt64(st.st_ino), size: Int64(st.st_size),
                     mtimeNs: Int64(st.st_mtimespec.tv_sec) * 1_000_000_000 + Int64(st.st_mtimespec.tv_nsec))
    }
}
