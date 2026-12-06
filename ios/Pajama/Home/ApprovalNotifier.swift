import Foundation
import UIKit
import UserNotifications

/// Tier 3 approvals can't be signed with the watch key, so the phone asks for Face ID instead.
enum ApprovalNotifier {
    /// Asked only from the Home primer card ("Get a ping when an agent needs you"), never cold.
    static func requestPermission() async -> Bool {
        let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        if granted { UIApplication.shared.registerForRemoteNotifications() }
        return granted
    }

    /// On every connect: registers for push when notifications are already allowed. Never prompts.
    static func registerIfAuthorized() {
        Task {
            let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
            guard [.authorized, .provisional, .ephemeral].contains(status) else { return }
            UIApplication.shared.registerForRemoteNotifications()
        }
    }

    /// True until the user has answered the system prompt once.
    static func notAskedYet() async -> Bool {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus == .notDetermined
    }

    /// "A terminal needs you" alerts. CLAUDE_PROMPT: a read-only prompt with its hash, Yes and No (with
    /// "Answer Claude prompts from watch" on) plus "Open Clusty". CLAUDE_PROMPT_OPEN: only "Open Clusty".
    /// For relay pushes the Notification Service Extension picks the category itself (PromptPush), so an
    /// older bridge's CLAUDE_PROMPT without prompt details ends up as CLAUDE_PROMPT_OPEN. Yes and No both
    /// need the device unlocked, and a Yes without the alerted hash is never sent (AppModel.answerPrompt).
    static let promptCategory = PromptPush.category
    static let openPromptCategory = PromptPush.openCategory
    static let yesAction = "prompt.yes"
    static let noAction = "prompt.no"
    static let openAction = "prompt.open"

    static func registerCategories(promptAnswers: Bool) {
        let open = UNNotificationAction(identifier: openAction, title: "Open Clusty", options: [.foreground, .authenticationRequired])
        let answers = promptAnswers ? [
            UNNotificationAction(identifier: yesAction, title: "Yes", options: [.authenticationRequired]),
            UNNotificationAction(identifier: noAction, title: "No", options: [.authenticationRequired, .destructive]),
        ] : []
        let prompt = UNNotificationCategory(identifier: promptCategory, actions: answers + [open], intentIdentifiers: [])
        let openOnly = UNNotificationCategory(identifier: openPromptCategory, actions: [open], intentIdentifiers: [])
        UNUserNotificationCenter.current().setNotificationCategories([prompt, openOnly])
    }

    /// A plain local notification, for when a Yes or No from a notification could not be delivered.
    static func notice(_ title: String, _ body: String) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
    }

    static func askOnPhone(_ a: AgentApproval) {
        let content = UNMutableNotificationContent()
        // Fixed text: the lock screen must not show what the agent wants to do.
        content.title = "Approve on iPhone"
        content.body = "The assistant needs your approval"
        content.sound = .default
        content.interruptionLevel = .timeSensitive
        let req = UNNotificationRequest(identifier: "approval-" + a.approvalId, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req)
    }
}

/// The APNs device token, hex. Set by the app delegate, sent to the bridge as `push.register`.
@MainActor
enum PushToken {
    static var current: String?
    static var onToken: ((String) -> Void)?
}

/// A tapped bridge alert, routed to its machine (AppModel.openFromPush). Kept until the model is ready.
@MainActor
enum PushRoute {
    static var onOpen: ((PushRef) -> Void)?
    static var pending: PushRef?
    /// Yes (true) or No from a notification's buttons. Returns an error to show, nil when it was sent.
    static var onAnswer: ((PushRef, Bool) async -> String?)?

    static func answer(_ ref: PushRef, yes: Bool) -> Task<String?, Never> {
        Task { @MainActor in
            guard let onAnswer else { return "Clusty was not ready." }
            return await onAnswer(ref, yes)
        }
    }

    static func open(_ ref: PushRef) {
        if let onOpen { onOpen(ref) } else { pending = ref }
    }
}

final class PajamaAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    /// Home Screen icon menu taps arrive at the scene delegate (Intents/ShortcutInbox.swift).
    func application(_ application: UIApplication, configurationForConnecting connectingSceneSession: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        config.delegateClass = PajamaSceneDelegate.self
        return config
    }

    /// Opening an alert: switch to the machine it came from and open its tab, or its takeover offer.
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let ref = PushRef.from(userInfo: response.notification.request.content.userInfo) else { return }
        let action = response.actionIdentifier
        let category = response.notification.request.content.categoryIdentifier
        if (action == ApprovalNotifier.yesAction || action == ApprovalNotifier.noAction)
            && category == ApprovalNotifier.promptCategory {
            // Runs in the background: iOS keeps the app alive until this returns.
            let yes = action == ApprovalNotifier.yesAction
            let error: String? = await MainActor.run { PushRoute.answer(ref, yes: yes) }.value
            if let error { ApprovalNotifier.notice("Not answered", error) }
            return
        }
        await MainActor.run { PushRoute.open(ref) }
    }

    /// In the foreground the app shows its own state, as before (no banner). Server alerts are the
    /// exception: they are about another machine, so they show as a banner anywhere in the app.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        notification.request.content.threadIdentifier == "server" ? [.banner, .list] : []
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.hexString
        PushToken.current = hex
        PushToken.onToken?(hex)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        // Push is optional (no .p8 on the Mac, simulator, or no entitlement). Everything else keeps working.
    }
}
