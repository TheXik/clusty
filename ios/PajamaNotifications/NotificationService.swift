import Foundation
import UserNotifications

/// Opens relay (v2) pushes. The bridge seals the real title and body with the room's pushEncKey, so the
/// relay, the push worker and Apple only ever see the generic "Clusty / New activity" alert. This extension
/// tries the push key of every relay room this iPhone is paired with (shared Keychain group) and swaps in
/// the real text, category, thread and interruption level. If nothing opens the box the generic alert stays.
/// It never logs the plaintext. Spec: docs/relay-protocol.md section 11.
final class NotificationService: UNNotificationServiceExtension {
    private var contentHandler: ((UNNotificationContent) -> Void)?
    private var fallback: UNNotificationContent?

    override func didReceive(_ request: UNNotificationRequest, withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void) {
        self.contentHandler = contentHandler
        fallback = request.content
        let info = request.content.userInfo
        guard let content = request.content.mutableCopy() as? UNMutableNotificationContent,
              Self.isV2(info["v"]), let sealed = info["c"] as? String,
              let opened = RelayPush.open(sealed, rooms: RelayPushKeyStore.load()) else {
            contentHandler(request.content)
            return
        }
        Self.apply(opened, to: content)
        contentHandler(content)
        self.contentHandler = nil
    }

    override func serviceExtensionTimeWillExpire() {
        if let contentHandler, let fallback { contentHandler(fallback) }
        contentHandler = nil
    }

    private static func isV2(_ v: Any?) -> Bool {
        if let n = v as? Int { return n == 2 }
        if let s = v as? String { return s == "2" }
        return false
    }

    static func apply(_ p: RelayPushContent, to content: UNMutableNotificationContent) {
        content.title = String(p.title.prefix(200))
        content.body = String(p.body.prefix(1000))
        if let c = p.category, !c.isEmpty { content.categoryIdentifier = c }
        if let t = p.thread, !t.isEmpty { content.threadIdentifier = t }
        if p.quiet == true {
            content.interruptionLevel = .passive
            content.sound = nil
        }
        // Deep-link ids in the same place a direct (v1) push carries them, so the app opens the right
        // machine and tab (PushRef.from validates every id).
        var userInfo = content.userInfo
        userInfo.removeValue(forKey: "c")
        if let ids = p.ids { userInfo["pajama"] = ids }
        content.userInfo = userInfo
    }
}
