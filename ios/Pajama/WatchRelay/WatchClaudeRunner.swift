import Foundation

// Runs a gated `WatchClaudeShortcut` on one bridge (ROUND4). The only WatchRelay file besides
// WatchRelayTab+Claude.swift that uses the app's protocol types (ClientRequest, TermKey).
// Checked by PajamaWatch/Tests/run.sh (relay checks).

nonisolated struct WatchClaudeOutcome: Sendable, Equatable {
    /// new: the created tab.
    var tabId: String?
    /// new: the created tab's pane. start: the pane.
    var sessionId: String?
    /// false: Claude shows its own folder trust prompt in that pane.
    var trusted: Bool?
    /// The bridge's error code (E_TARGET_CHANGED, ...) or message. nil = every step went through.
    var error: String?
}

extension WatchClaudeShortcut {
    static let retryGapMs = 700

    /// The bridge request for one step. nil for a pause, a pane step without a session or an unknown key.
    /// Every pane write carries requireClaude and expect, and a dialogHash only with expect waiting.
    nonisolated func request(for step: WatchClaudeStep, lastAccount: String?) -> ClientRequest? {
        switch step {
        case let .key(k, expect, hash):
            guard let sid = sessionId, let key = TermKey(rawValue: k) else { return nil }
            return .key(sessionId: sid, key: key, requireClaude: true, expect: expect,
                        dialogHash: expect == WatchExpect.waiting ? hash : nil)
        case let .text(t, expect, _):
            guard let sid = sessionId else { return nil }
            return .input(sessionId: sid, text: t, requireClaude: true, expect: expect, dialogHash: nil)
        case .pause:
            return nil
        case .claudeStart:
            guard let sid = sessionId else { return nil }
            return .claudeStart(sessionId: sid, account: lastAccount)
        case let .tabCreate(cwd, groupId, account):
            return .tabCreate(groupId: groupId, cwd: cwd, command: nil, profile: nil, claude: true, account: account)
        }
    }

    /// Runs the steps in order and stops at the first error, so Enter never follows a refused `/exit`.
    /// A tab.create is never retried (after a timeout the bridge may still open the tab).
    /// - Parameters:
    ///   - lastAccount: the phone's last used Claude account on this machine (Start Claude).
    ///   - send: one request on the watch machine's bridge. It must throw once that machine is no
    ///     longer the primary, so a sequence never continues on another machine.
    ///   - code: the bridge error code of an error (`BridgeError.code`), nil when it has none.
    func run(lastAccount: String?,
             send: (ClientRequest) async throws -> Data,
             code: (any Error) -> String?,
             sleep: (Int) async -> Void = { ms in try? await Task.sleep(for: .milliseconds(ms)) }) async -> WatchClaudeOutcome {
        var out = WatchClaudeOutcome(sessionId: sessionId)
        for step in steps {
            if case let .pause(ms) = step {
                await sleep(ms)
                continue
            }
            guard let req = request(for: step, lastAccount: lastAccount) else {
                out.error = "Couldn't build that request"
                return out
            }
            var retries = 0
            if case let .text(_, _, r) = step { retries = max(0, min(r, 3)) }
            while true {
                do {
                    let data = try await send(req)
                    switch step {
                    case .tabCreate:
                        let r = try? JSONDecoder().decode(TabCreateReply.self, from: data)
                        out.tabId = r?.tabId
                        out.sessionId = r?.sessionId
                        out.trusted = r?.trusted
                    case .claudeStart:
                        out.trusted = (try? JSONDecoder().decode(ClaudeStartReply.self, from: data))?.trusted
                    default:
                        break
                    }
                    break
                } catch {
                    let c = code(error)
                    if retries > 0, c == "E_TARGET_CHANGED" {
                        retries -= 1
                        await sleep(Self.retryGapMs)
                        continue
                    }
                    out.error = c ?? error.localizedDescription
                    return out
                }
            }
        }
        return out
    }
}
