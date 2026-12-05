import Observation
import SwiftUI

/// The tabs at the bottom of the app. `server` shows only when a machine reports server health.
enum AppTab: String, Hashable {
    case claudes, yapLord, briefing, mac, server
}

/// Screens pushed inside a tab. Terminal screens live in the Claudes tab, usage and dev servers in
/// the Mac tab. They are bound to the machine they were opened on (tab ids are per bridge).
enum HomeRoute: Hashable {
    case terminal(slot: String, tabId: String)
    case ports(slot: String)
    case usage(slot: String)
}

/// Which tab is on screen and what each tab has pushed. Every "open this" in the app goes through
/// here, so a terminal opened from Yap Lord or the Briefing lands in the Claudes tab.
@Observable
final class AppNav {
    var tab: AppTab = .claudes
    var claudesPath: [HomeRoute] = []
    var macPath: [HomeRoute] = []

    /// Switches to the tab that owns `route` and shows it there.
    func open(_ route: HomeRoute) {
        switch route {
        case .terminal:
            tab = .claudes
            claudesPath = [route]
        case .ports, .usage:
            tab = .mac
            macPath = [route]
        }
    }

    func show(_ tab: AppTab) { self.tab = tab }

    /// `-screen <name>` (screenshots and development): the tab and pushed screen for it. Sheets and
    /// filters on the Claudes tab (newtab, groups, waiting) are applied by HomeView itself.
    func applyLaunchScreen(_ screen: String?, slot: String) {
        switch screen {
        case "terminal", "actions", "scrollback":
            open(.terminal(slot: slot, tabId: LaunchOptions.tab ?? MockBridge.featuredTabId))
        case "ports", "preview": open(.ports(slot: slot))
        case "usage": open(.usage(slot: slot))
        case "mac", "mac-notakeover": show(.mac)
        case "yaplord": show(.yapLord)
        case "briefing": show(.briefing)
        case "server": show(.server)
        default: break
        }
    }
}

/// The signed-in app: four labeled tabs. Each tab keeps its own navigation stack.
struct MainTabs: View {
    @Environment(AppModel.self) private var model
    @State private var nav = AppNav()

    var body: some View {
        let slot = model.current?.slot ?? ""
        TabView(selection: $nav.tab) {
            // User-facing names: Agents and Assistant (the types keep their old names).
            Tab("Agents", systemImage: "terminal", value: AppTab.claudes) {
                HomeView()
            }
            .badge(waitingCount)
            Tab("Assistant", systemImage: "waveform", value: AppTab.yapLord) {
                NavigationStack { YapLordScreen() }
            }
            Tab("Briefing", systemImage: "list.bullet.rectangle.portrait", value: AppTab.briefing) {
                NavigationStack { BriefingView(slot: slot).id(slot) }
            }
            Tab(isMac ? "Mac" : "Machine", systemImage: isMac ? "macbook" : "server.rack", value: AppTab.mac) {
                NavigationStack(path: $nav.macPath) {
                    MacPanelView(slot: slot)
                        .id(slot)
                        .navigationDestination(for: HomeRoute.self) { HomeRouteScreen(route: $0) }
                }
            }
            if !model.healthLinks.isEmpty {
                Tab("Server", systemImage: "stethoscope", value: AppTab.server) {
                    NavigationStack { ServerView() }
                }
                .badge(serverProblems)
            }
        }
        .environment(nav)
        .onAppear { nav.applyLaunchScreen(LaunchOptions.screen, slot: slot) }
        // A push tap, a shortcut or a new tab: show that terminal in the Claudes tab, whatever tab is open.
        .onChange(of: model.openServerRequest, initial: true) { _, open in
            guard open else { return }
            model.openServerRequest = false
            nav.show(.server)
        }
        .onChange(of: model.openTabRequest, initial: true) { _, ref in
            guard let ref else { return }
            model.openTabRequest = nil
            nav.open(.terminal(slot: ref.slot, tabId: ref.tabId))
        }
    }

    /// Apps that need care on any machine with server health (the Server tab's badge).
    private var serverProblems: Int {
        model.healthLinks.reduce(0) { n, l in n + Set((l.health?.checks ?? []).filter { !$0.ok }.map(\.service)).count }
    }

    /// Agents waiting for an answer on the machine on screen (the Agents tab's badge).
    private var waitingCount: Int { model.tree.tabs.filter { $0.claude?.status == .waiting }.count }

    /// A machine without the Mac tools (Linux) gets a neutral tab name. Unknown (never connected) counts as a Mac.
    private var isMac: Bool { model.features.isEmpty || model.hasMacTools(on: nil) }
}

/// The screen for a pushed route, the same in every tab.
struct HomeRouteScreen: View {
    let route: HomeRoute

    var body: some View {
        switch route {
        case let .terminal(slot, tabId):
            TerminalScreen(slot: slot, tabId: tabId)
                // The terminal keeps the whole height for its keys and composer.
                .toolbar(.hidden, for: .tabBar)
        case let .ports(slot): PortsView(slot: slot)
        case let .usage(slot): UsageView(slot: slot)
        }
    }
}
