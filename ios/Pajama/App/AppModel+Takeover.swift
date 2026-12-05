import Foundation
import UIKit

/// Taking over one Chrome tab from the phone (docs/ROUND7.md Part B) and the full-desktop fallback.
/// Only a machine whose `hello.machine.features` has `takeover` gets any of this: from any other bridge
/// takeover messages are ignored.
extension AppModel {
    func supportsTakeover(on slot: String?) -> Bool { link(slot: slot)?.features.contains(BridgeFeature.takeover) ?? false }
    func supportsDesktopTakeover(on slot: String?) -> Bool { link(slot: slot)?.features.contains(BridgeFeature.takeoverDesktop) ?? false }

    // MARK: Events

    func handleTakeover(_ ev: ServerEvent, from link: MachineLink) {
        guard link.features.contains(BridgeFeature.takeover) else { return }
        switch ev {
        case let .takeoverOffer(o):
            guard !o.isExpired, !link.takeoverOffers.contains(where: { $0.id == o.id }) else { return }
            link.takeoverOffers.append(o)
            if link.takeoverOffers.count > 8 { link.takeoverOffers.removeFirst(link.takeoverOffers.count - 8) }
            resolveTakeoverDeepLink()
            if isMock { mockLaunchScreen(PendingTakeover(slot: link.slot, offer: o)) }
        case let .takeoverFocus(f):
            if let t = takeover, t.slot == link.slot, t.id == f.id { t.focusChanged(f.kind) }
        case let .takeoverEnd(e):
            link.takeoverOffers.removeAll { $0.id == e.id }
            link.takeoverSnoozed.remove(e.id)
            if takeoverSheet?.slot == link.slot, takeoverSheet?.offer.id == e.id { takeoverSheet = nil }
            if let t = takeover, t.slot == link.slot, t.id == e.id { t.end(e.reason) }
        case let .takeoverFrame(f):
            if let t = takeover, t.slot == link.slot { t.receive(f) }
        case let .takeoverOrigin(o):
            if let t = takeover, t.slot == link.slot, t.id == o.id { t.originChanged(o.origin) }
        default: break
        }
    }

    /// The socket of that machine dropped: its offers are stale (the bridge resends live ones after auth)
    /// and a running takeover is over.
    func takeoverLinkWentOffline(_ link: MachineLink) {
        link.takeoverOffers = []
        if takeoverSheet?.slot == link.slot { takeoverSheet = nil }
        if let t = takeover, t.slot == link.slot { t.end(.disconnected) }
    }

    // MARK: Offers

    /// Every live offer, oldest machine first.
    var takeoverOffers: [PendingTakeover] {
        links.flatMap { l in l.takeoverOffers.filter { !$0.isExpired }.map { PendingTakeover(slot: l.slot, offer: $0) } }
    }

    func takeoverOffers(on slot: String?) -> [PendingTakeover] {
        guard let l = link(slot: slot) else { return [] }
        return l.takeoverOffers.filter { !$0.isExpired }.map { PendingTakeover(slot: l.slot, offer: $0) }
    }

    /// The offer the in-app banner shows: newest, not snoozed, while nothing else about takeover is on screen.
    var takeoverBanner: PendingTakeover? {
        guard takeover == nil, takeoverSheet == nil else { return nil }
        for l in links.reversed() {
            if let o = l.takeoverOffers.last(where: { !$0.isExpired && !l.takeoverSnoozed.contains($0.id) }) {
                return PendingTakeover(slot: l.slot, offer: o)
            }
        }
        return nil
    }

    func showTakeoverOffer(_ p: PendingTakeover) {
        guard takeover == nil else { return }
        takeoverSheet = p
    }

    /// "Not now": the banner goes, the offer stays on the Mac tab until it expires. Nothing is sent:
    /// the bridge's offer simply runs out.
    func snoozeTakeover(_ p: PendingTakeover) {
        link(slot: p.slot)?.takeoverSnoozed.insert(p.offer.id)
        if takeoverSheet == p { takeoverSheet = nil }
    }

    enum TakeoverStart: Equatable {
        case started
        /// Another debugger holds the tab: the user must confirm sharing it (the offer stays valid).
        case needsShared
        case failed
    }

    /// Take over: Face ID with the approval key over (id, origin, tabId, "accept"), then `takeover.accept`.
    /// `shared` only after the user confirmed sharing the tab with another debugger (`accept-shared`).
    func acceptTakeover(_ p: PendingTakeover, shared: Bool = false) async -> TakeoverStart {
        guard takeover == nil else { return .failed }
        guard let l = link(slot: p.slot), let bridge = l.bridge else { errorMessage = BridgeError.notConnected.localizedDescription; return .failed }
        guard let offer = l.takeoverOffers.first(where: { $0.id == p.offer.id }), !offer.isExpired else {
            errorMessage = TakeoverWire.errorText(code: "E_TAKEOVER_GONE")
            if takeoverSheet == p { takeoverSheet = nil }
            return .failed
        }
        // Never sign an offer whose expiry is missing, past or more than 11 minutes ahead.
        guard let expiresAt = offer.signableExpiresAt() else {
            l.takeoverOffers.removeAll { $0.id == offer.id }
            if takeoverSheet == p { takeoverSheet = nil }
            errorMessage = TakeoverWire.invalidRequest
            return .failed
        }
        if offer.otherDebugger && !shared { return .needsShared }
        let sig: String
        do {
            if isMock {
                // Mock mode only: no key, no Face ID (screenshots and the UI test).
                sig = "mock"
            } else {
                let on = hasSeveralMachines ? " on \(label(for: l))" : ""
                sig = try await ApprovalSigner.signTakeover(offer, expiresAt: expiresAt, shared: shared, reason: "\(offer.headline) in Chrome\(on)", slot: l.slot)
            }
        } catch {
            // Face ID cancelled or failed: nothing was sent, the offer is still good.
            return .failed
        }
        let session = TakeoverSession(slot: l.slot, offer: offer, machineName: label(for: l), endsAt: Date().addingTimeInterval(TakeoverWire.hardLimit))
        session.send = { [weak bridge] req in
            guard let bridge else { throw BridgeError.notConnected }
            return try await bridge.request(req)
        }
        session.onClose = { [weak self, weak session] in
            guard let self, let session, self.takeover === session else { return }
            self.closeTakeover()
        }
        // Routing first: takeover.origin and frames can arrive before the bridge's ok.
        takeover = session
        do {
            let reply = try await bridge.request(.takeoverAccept(id: offer.id, sig: sig, shared: shared), as: TakeoverAcceptReply.self)
            l.takeoverOffers.removeAll { $0.id == offer.id }
            if let ends = reply.endsAt { session.setEnds(Date(timeIntervalSince1970: ends / 1000)) }
            if takeoverSheet == nil { takeoverShown = true } else { takeoverSheet = nil }
            return .started
        } catch {
            if takeover === session { takeover = nil }
            let code = (error as? BridgeError)?.code
            switch code {
            case "E_TAKEOVER_OTHER_DEBUGGER":
                // The extension saw another debugger the offer did not know about. The id stays valid.
                if let i = l.takeoverOffers.firstIndex(where: { $0.id == offer.id }) { l.takeoverOffers[i].otherDebugger = true }
                if takeoverSheet?.offer.id == offer.id { takeoverSheet?.offer.otherDebugger = true }
                return .needsShared
            case "E_TAKEOVER_BUSY", "E_TAKEOVER_NO_EXTENSION", "E_TAKEOVER_RATE":
                break // refused before the id was used: it can be tried again
            default:
                l.takeoverOffers.removeAll { $0.id == offer.id }
                if takeoverSheet == p { takeoverSheet = nil }
            }
            errorMessage = TakeoverWire.errorText(code: code) ?? (error as? LocalizedError)?.errorDescription ?? "Could not start the takeover."
            return .failed
        }
    }

    /// The offer sheet finished closing: show the accepted takeover full screen.
    func takeoverSheetDismissed() {
        if let t = takeover, !t.isEnded { takeoverShown = true }
    }

    /// Drops the takeover and everything it showed.
    func closeTakeover() {
        takeover?.end(.cancelled)
        takeoverShown = false
        takeover = nil
    }

    /// `-screen takeover-sheet` and `takeover-shared` (another debugger attached) open the offer, `-screen takeover-live` and `takeover-connecting` accept it (mock only).
    private func mockLaunchScreen(_ p: PendingTakeover) {
        switch LaunchOptions.screen {
        case "takeover-sheet", "takeover-shared": showTakeoverOffer(p)
        case "takeover-live", "takeover-connecting": Task { _ = await acceptTakeover(p, shared: p.offer.otherDebugger) }
        default: break
        }
    }

    // MARK: Push

    /// A takeover alert was opened. The offer usually arrives right after the socket signs in.
    func openTakeoverFromPush(slot: String, id: String?) {
        takeoverDeepLink = (slot, id, Date())
        resolveTakeoverDeepLink()
    }

    func resolveTakeoverDeepLink() {
        guard let d = takeoverDeepLink else { return }
        if Date().timeIntervalSince(d.at) > 60 { takeoverDeepLink = nil; return }
        guard takeover == nil, let l = link(slot: d.slot) else { return }
        let live = l.takeoverOffers.filter { !$0.isExpired }
        guard let o = d.id.flatMap({ id in live.first { $0.id == id } }) ?? (d.id == nil ? live.last : nil) else { return }
        takeoverDeepLink = nil
        takeoverSheet = PendingTakeover(slot: l.slot, offer: o)
    }

    // MARK: Full desktop (Screens or VNC over the tailnet)

    /// The host to open: the bridge's `desktopHost`, else the tailnet name this phone paired with.
    func desktopHost(on slot: String?) -> String? {
        guard let l = link(slot: slot) else { return nil }
        return l.desktopHost ?? TakeoverWire.hostName(l.paired.host)
    }

    /// Opens screens://host, then vnc://host. False when no installed app takes either.
    func openDesktop(on slot: String?) async -> Bool {
        guard let host = desktopHost(on: slot) else { return false }
        for scheme in ["screens", "vnc"] {
            guard let url = URL(string: "\(scheme)://\(host)") else { continue }
            if await UIApplication.shared.open(url) { return true }
        }
        return false
    }
}
