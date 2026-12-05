import Foundation
import Observation
import UIKit

/// An offer with the machine it came from.
struct PendingTakeover: Identifiable, Hashable {
    var slot: String
    var offer: TakeoverOffer
    var id: String { slot + "|" + offer.id }
}

/// One running takeover of a Chrome tab (ROUND7 Part B). Holds the newest frame only, in memory, and
/// drops it the moment the takeover ends. Frames and typed text are never logged, written or cached.
@Observable
final class TakeoverSession: Identifiable {
    enum Phase: Equatable {
        /// Accepted, waiting for the first frame.
        case connecting
        case live
        case ended(TakeoverEndReason)
    }

    let slot: String
    let offer: TakeoverOffer
    let machineName: String
    var id: String { offer.id }

    private(set) var phase: Phase = .connecting
    private(set) var endsAt: Date
    /// The origin the tab is on now (`takeover.origin`), what the top bar shows. Starts as the offer's.
    private(set) var currentOrigin: String
    /// Bumped on every origin change, so the top bar flashes.
    private(set) var originChanges = 0
    /// The newest decoded frame. Older ones are never kept.
    private(set) var image: UIImage?
    /// The page viewport height in CSS pixels, for turning a swipe into a wheel delta.
    private(set) var deviceH: Double = 0
    private(set) var focus: TakeoverFocusKind = .none
    /// Bumped whenever the page focus may have moved (a focus event, a tap, Tab, Enter): the text field
    /// starts empty again, so typing never assumes the old field's text.
    private(set) var fieldGeneration = 0
    private(set) var fps = 0
    /// Round trip of the last input (ms), smoothed.
    private(set) var latencyMs: Int?
    private(set) var lastFrameAt: Date?
    /// A refused input, shown for a moment.
    var inputError: String?

    /// Sends one takeover request and waits for the bridge's ok (set by AppModel).
    @ObservationIgnored var send: ((ClientRequest) async throws -> Data)?
    /// The takeover is over and its screen can close.
    @ObservationIgnored var onClose: (() -> Void)?

    @ObservationIgnored private var appliedSeq = -1
    @ObservationIgnored private var decoding = false
    @ObservationIgnored private var waiting: TakeoverFrame?
    @ObservationIgnored private var frameTimes: [Date] = []
    @ObservationIgnored private var queue: [TakeoverOp] = []
    @ObservationIgnored private var pumping = false

    init(slot: String, offer: TakeoverOffer, machineName: String, endsAt: Date) {
        self.slot = slot
        self.offer = offer
        self.machineName = machineName
        self.endsAt = endsAt
        self.currentOrigin = offer.origin
    }

    var currentHost: String { TakeoverWire.host(ofOrigin: currentOrigin) }
    var currentIsSecure: Bool { currentOrigin.hasPrefix("https://") }
    /// The tab is on an origin the offer named (the offered one or a listed redirect).
    var currentIsOffered: Bool { currentOrigin == offer.origin || offer.allow.contains(currentOrigin) }

    func originChanged(_ o: String) {
        guard !isEnded, o != currentOrigin else { return }
        currentOrigin = o
        originChanges += 1
    }

    /// The bridge's `endsAt`, never later than its hard limit from now.
    func setEnds(_ d: Date) { endsAt = min(d, Date().addingTimeInterval(TakeoverWire.hardLimit)) }

    var isEnded: Bool { if case .ended = phase { true } else { false } }
    var endReason: TakeoverEndReason? { if case let .ended(r) = phase { r } else { nil } }

    // MARK: Frames (latest wins)

    func receive(_ f: TakeoverFrame) {
        guard !isEnded, f.id == offer.id, f.seq > appliedSeq else { return }
        if decoding { waiting = f; return }
        decode(f)
    }

    private func decode(_ f: TakeoverFrame) {
        decoding = true
        let jpeg = f.jpeg
        Task.detached(priority: .userInitiated) {
            let img = UIImage(data: jpeg)?.preparingForDisplay()
            await self.decoded(f, img)
        }
    }

    private func decoded(_ f: TakeoverFrame, _ img: UIImage?) {
        decoding = false
        if !isEnded, let img, f.seq > appliedSeq {
            appliedSeq = f.seq
            image = img
            if f.deviceH > 0 { deviceH = f.deviceH }
            let now = Date()
            lastFrameAt = now
            frameTimes.append(now)
            frameTimes.removeAll { now.timeIntervalSince($0) > 1 }
            fps = frameTimes.count
            if phase == .connecting { phase = .live }
        }
        if let next = waiting {
            waiting = nil
            if next.seq > appliedSeq, !isEnded { decode(next) }
        }
    }

    // MARK: Page events

    func focusChanged(_ kind: TakeoverFocusKind) {
        guard !isEnded else { return }
        focus = kind
        fieldGeneration += 1
    }

    /// The bridge ended it (or the socket dropped). Everything shown is dropped right away.
    func end(_ reason: TakeoverEndReason) {
        guard !isEnded else { return }
        phase = .ended(reason)
        image = nil
        waiting = nil
        queue = []
        focus = .none
        fieldGeneration += 1
    }

    // MARK: Input (one request at a time, neighbours merged)

    func tap(nx: Double, ny: Double) {
        enqueue(.tap(nx: nx, ny: ny))
        fieldGeneration += 1
    }

    func scroll(nx: Double, ny: Double, dy: Double) {
        guard dy != 0 else { return }
        enqueue(.scroll(nx: nx, ny: ny, dy: dy))
    }

    func type(_ ops: [TakeoverOp]) { for op in ops { enqueue(op) } }

    func key(_ k: TakeoverKey) {
        enqueue(.key(k))
        if k == .tab || k == .enter { fieldGeneration += 1 }
    }

    /// Done: tells the bridge (ok true) and closes. The bridge's `takeover.end` may arrive first, either is fine.
    func finish(ok: Bool = true) {
        guard !isEnded else { onClose?(); return }
        end(ok ? .done : .failed) // clears the queue, so the done below goes out next
        enqueue(.done(ok: ok))
    }

    private func enqueue(_ op: TakeoverOp) {
        if case .done = op {} else if isEnded { return }
        if let last = queue.last, let m = last.merged(with: op) { queue[queue.count - 1] = m } else { queue.append(op) }
        pump()
    }

    private func pump() {
        guard !pumping, !queue.isEmpty, let send else { return }
        pumping = true
        Task {
            defer { pumping = false }
            while !queue.isEmpty {
                let op = queue.removeFirst()
                if isEnded, op != .done(ok: true), op != .done(ok: false) { continue }
                let t0 = Date()
                do {
                    _ = try await send(op.request(id: offer.id))
                    let ms = Int(Date().timeIntervalSince(t0) * 1000)
                    latencyMs = latencyMs.map { ($0 * 3 + ms) / 4 } ?? ms
                } catch let e as BridgeError where e.code == "E_TAKEOVER_GONE" || e.code == "E_TAKEOVER_NAVIGATED" {
                    // The bridge's takeover.end says why. Nothing else is sent.
                    queue = []
                } catch {
                    // Never echo what was typed: the error names the problem, not the input.
                    if !isEnded {
                        inputError = TakeoverWire.errorText(code: (error as? BridgeError)?.code)
                            ?? (error as? LocalizedError)?.errorDescription ?? "That input did not reach Chrome."
                    }
                }
            }
        }
    }
}
