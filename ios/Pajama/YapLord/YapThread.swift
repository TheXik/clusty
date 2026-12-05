import Foundation

/// The phone's copy of the one Yap Lord thread, in memory only (never written to disk, no tokens).
/// Pure merge rules, so the wire tests can run them without a UI:
/// - `agent.history` without `before` gives the newest page. Same thread: merged by seq. New thread: replaces all.
/// - `agent.history` with `before` gives an older page, prepended.
/// - `agent.item` inserts or updates in place by seq. A different `threadId` drops everything and asks for a refetch.
/// - Items that arrive while a newest-page request is in flight are replayed on top of its reply, in order.
nonisolated struct YapThread: Sendable {
    enum Outcome: Equatable { case applied, ignored, refetch }

    private(set) var threadId: String?
    /// Oldest first, unique seq.
    private(set) var items: [ThreadItem] = []
    /// The bridge has older items than `items.first`.
    private(set) var more = false
    /// A newest page has been applied at least once for `threadId`.
    private(set) var loaded = false
    private(set) var inFlight = false
    private var pending: [AgentItemEvent] = []

    static let pendingCap = 200
    /// The bridge keeps the last 2000 items, the phone never holds more (Y8). The oldest go first.
    /// A full list stops paging older (it would only trim what it adds).
    static let itemCap = 2000

    var oldestSeq: Int? { items.first?.seq }

    /// Before sending `agent.history` without `before`.
    mutating func beginLoad() {
        inFlight = true
        pending = []
    }

    mutating func loadFailed() {
        inFlight = false
        pending = []
    }

    /// Drops the cache (new thread, unpair, reset).
    mutating func clear() {
        threadId = nil
        items = []
        more = false
        loaded = false
        pending = []
    }

    /// The newest page. Returns `.refetch` when a buffered item shows the thread changed after this reply.
    @discardableResult
    mutating func applyLatest(_ r: AgentHistoryReply) -> Outcome {
        inFlight = false
        let page = r.items.sorted { $0.seq < $1.seq }
        if !loaded || r.threadId != threadId || !r.more {
            // A new thread, or the page is the whole thread: it replaces everything.
            replace(threadId: r.threadId, page: page, more: r.more)
        } else if let last = items.last, let first = page.first, first.seq > last.seq + 1 {
            // Items between our newest and this page's oldest may exist: start over from this page.
            replace(threadId: r.threadId, page: page, more: r.more)
        } else {
            let keepOlder = (items.first?.seq ?? Int.max) < (page.first?.seq ?? Int.max)
            for it in page { upsert(it, force: true) }
            if !keepOlder { more = r.more }
        }
        let buffered = pending
        pending = []
        var outcome = Outcome.applied
        for e in buffered {
            if e.threadId == threadId { upsert(e.item, force: false) } else { outcome = .refetch }
        }
        if outcome == .refetch { clear() }
        return outcome
    }

    /// An older page (`before` = the oldest seq we had). A different thread means start over.
    @discardableResult
    mutating func applyOlder(_ r: AgentHistoryReply) -> Outcome {
        guard loaded, r.threadId == threadId else {
            clear()
            return .refetch
        }
        // Full (the bridge itself keeps only the last 2000): paging further would trim what it adds.
        if items.count >= Self.itemCap {
            more = false
            return .applied
        }
        for it in r.items { upsert(it, force: true) }
        more = r.more && items.count < Self.itemCap
        return .applied
    }

    /// A live `agent.item`.
    @discardableResult
    mutating func apply(_ e: AgentItemEvent) -> Outcome {
        if inFlight {
            if pending.count < Self.pendingCap { pending.append(e) }
            // The reply decides which thread is current. Until then only same-thread updates show.
            guard loaded, e.threadId == threadId else { return .ignored }
            upsert(e.item, force: false)
            return .applied
        }
        guard loaded else { return .ignored }
        guard e.threadId == threadId else {
            clear()
            return .refetch
        }
        upsert(e.item, force: false)
        return .applied
    }

    private mutating func replace(threadId: String?, page: [ThreadItem], more: Bool) {
        self.threadId = threadId
        items = []
        for it in page { upsert(it, force: true) }
        self.more = more && items.count < Self.itemCap
        loaded = true
    }

    /// Insert or update by seq. `force`: the bridge's history is the latest state. A live update to a
    /// hand-off never moves it back to an older `updatedAt`. An item older than a partial window is left
    /// for paging, so the list never shows a hole.
    private mutating func upsert(_ it: ThreadItem, force: Bool) {
        if let i = items.firstIndex(where: { $0.seq == it.seq }) {
            let cur = items[i]
            if !force, cur.kind == .handoff, let old = cur.updatedAt, let new = it.updatedAt, new < old { return }
            items[i] = it
            return
        }
        if !force, more, let first = items.first, it.seq < first.seq { return }
        let at = items.firstIndex { $0.seq > it.seq } ?? items.endIndex
        items.insert(it, at: at)
        if items.count > Self.itemCap {
            items.removeFirst(items.count - Self.itemCap)
        }
    }
}
