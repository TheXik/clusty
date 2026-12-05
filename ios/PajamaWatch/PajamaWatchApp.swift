import SwiftUI
import WatchKit

@main
struct PajamaWatchApp: App {
    @WKApplicationDelegateAdaptor private var delegate: WatchAppDelegate
    @State private var store = WatchStore.shared

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(store)
                .tint(WatchTheme.moon)
        }
    }
}

final class WatchAppDelegate: NSObject, WKApplicationDelegate {
    func applicationDidFinishLaunching() {
        WatchStore.shared.activate()
    }

    func applicationDidBecomeActive() {
        WatchStore.shared.refresh()
    }

    /// WatchConnectivity wakes us in the background for new context and complication data.
    func handle(_ backgroundTasks: Set<WKRefreshBackgroundTask>) {
        for task in backgroundTasks {
            if let wc = task as? WKWatchConnectivityRefreshBackgroundTask {
                WatchStore.shared.handle(wc)
            } else {
                task.setTaskCompletedWithSnapshot(false)
            }
        }
    }
}

struct RootView: View {
    @Environment(WatchStore.self) private var store
    @State private var path: [WatchRoute] = []

    var body: some View {
        @Bindable var store = store
        NavigationStack(path: $path) {
            HomeView()
                .navigationDestination(for: WatchRoute.self) { route in
                    switch route {
                    case .yapLord(let autoStart): YapLordView(autoStart: autoStart)
                    case .tab(let id, let machine): TabDetailView(tabId: id, machineId: machine)
                    case .newClaude(let machine): NewClaudeView(machineId: machine)
                    case .launch(let requestId): LaunchView(requestId: requestId)
                    case .server: ServerHealthView()
                    }
                }
        }
        // Dismissal goes through the card's own buttons, which remove it from the store.
        .fullScreenCover(item: Binding(get: { store.currentApproval }, set: { _ in })) { approval in
            ApprovalCard(approval: approval)
                .environment(store)
        }
        // The widget link only opens the screen. It never starts the mic, types or approves.
        .onOpenURL { url in
            if url.scheme == "pajama-watch", url.host() == "yaplord" { store.pendingYap = false }
            if url.scheme == "pajama-watch", url.host() == "server" { path = [.server] }
        }
        // Leaving or replacing Yap Lord (Yap Lord is a leaf, so any path change does) discards a
        // running clip without sending it.
        .onChange(of: path) { _, _ in
            if store.recorder.isRecording || store.recorder.isStarting {
                store.recorder.cancel()
                store.setListening(false)
            }
        }
        .onAppear {
            switch MockData.screen {
            case "yap": path = [.yapLord(autoStart: false)]
            case "tab": path = [.tab("t1", machine: MockData.snapshot.machine?.id ?? "")]
            case "working", "confirm": path = [.tab("t2", machine: MockData.snapshot.machine?.id ?? "")]
            case "start": path = [.tab("t5", machine: MockData.snapshot.machine?.id ?? "")]
            case "newclaude": path = [.newClaude(machine: MockData.snapshot.machine?.id ?? "")]
            case "launch":
                let id = store.newClaude(MockData.snapshot.recents![0], machineId: MockData.snapshot.machine?.id ?? "")
                path = [.launch(requestId: id)]
            case "undo": path = [.launch(requestId: nil)]
            case "server": path = [.server]
            default: break
            }
        }
        .onChange(of: store.pendingYap, initial: true) { _, pending in
            guard let autoStart = pending else { return }
            store.pendingYap = nil
            path = [.yapLord(autoStart: autoStart)]
        }
        // New Claude in last folder (Action button, Smart Stack, Siri): the undo window, then the tab.
        .onChange(of: store.pendingNewClaude, initial: true) { _, pending in
            guard pending == true else { return }
            store.pendingNewClaude = nil
            path = [.launch(requestId: nil)]
        }
        // New Claude list -> its progress -> the new tab. Replaces the path, so Back is always Home.
        .onChange(of: store.openRoute) { _, route in
            guard let route else { return }
            store.openRoute = nil
            path = [route]
        }
    }
}
