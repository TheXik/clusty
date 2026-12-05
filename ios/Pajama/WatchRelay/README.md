# WatchRelay (phone side of the watch link)

The watch never talks to the Mac. It talks to the iPhone over WatchConnectivity, and the phone
app forwards everything on its own authenticated bridge socket.

```
Watch app  <-- WatchConnectivity -->  WatchRelay (this folder)  <-- app wiring -->  BridgeClient  <-- WSS -->  bridge
```

## Files

| File | Targets | What |
|---|---|---|
| `WatchWire.swift` | Pajama, PajamaWatch, PajamaWatchWidgets | Wire format: message kinds, payload structs, ANSI stripping. Foundation only. |
| `WatchRelay.swift` | Pajama | `WatchRelay` (WCSessionDelegate) and the `WatchRelaying`, `WatchRelayGroup`, `WatchRelayTab` protocols. |
| `WatchTranscriber.swift` | Pajama | `WatchSpeechTranscribing` protocol and `VoiceTranscriber` (the default: WhisperKit with the pinned model when it is ready, else `SpeechAnalyzerTranscriber`, iOS 26 SpeechAnalyzer, on device). Hints are ignored. |
| `WatchClaudeGate.swift` | Pajama | ROUND4 Claude shortcuts: `ClaudeShortcutGate` (Stop, Exit, Start, New Claude against the tree), `WatchRecentsBook` (recent Claude folders). Foundation only. |
| `WatchClaudeRunner.swift` | Pajama | Runs a gated `WatchClaudeShortcut` on one bridge (`ClientRequest`), in order, first error stops it. |
| `WatchRelayTab+Claude.swift` | Pajama | `TermTab` witnesses for the recents (the Claude pane's folder and account). |

Everything except the last two compiles on its own: they are the only files that use the app's
types (`ClientRequest`, `TermKey`, `TermTab`).

## Wiring (in the app, e.g. `AppModel`)

```swift
// 1. Conformances (TabGroup already has id, name, color).
extension TabGroup: WatchRelayGroup {}
extension TermTab: WatchRelayTab {
    // The Claude pane, not the first pane: in a split tab a quick reply must never land in a shell.
    private var claudeSession: TermSession? {
        sessions.filter { $0.claude?.status != nil }.max { ($0.claude?.status?.priority ?? 0) < ($1.claude?.status?.priority ?? 0) }
    }
    var watchSessionId: String? { claudeSession?.id ?? primary?.id }
    var watchStatus: String? { claudeSession?.claude?.status?.rawValue }
    var watchDetail: String? { claudeSession?.claude?.detail }
}

// 2. Create once, at launch (the watch can wake the app in the background).
let watch: any WatchRelaying = WatchRelay()   // VoiceTranscriber() by default

// The one machine the watch follows (the primary), with the phone's label. Again on every change.
watch.setMachine(WatchMachine(id: primary.machineId, name: label(for: primary)))

// Every callback carries the machineId the watch showed (already matched by the relay). Act only
// if it is still the primary, and only on that machine's bridge.
watch.onUtterance = { text, machineId in bridgeOf(machineId)?.send(.agentSay(text: text, source: "watch")) }
watch.onApprovalDecision = { approvalId, allow, machineId in
    // The relay already checked: pending id, tier <= 2, rendered in full on the watch, unexpired,
    // sent < 60 s ago, and the watch echoed sha256 of exactly the bytes passed to forwardApproval.
    // Sign "pajama-approve-v1|" + approvalId + "|" + hex(sha256(storedActionBytes)) + "|" + allow
    // with the watch approval key and send agent.approve {key: "watch"} (Approvals v1).
    // Report the outcome: bridge ack -> watch.approvalDelivered(id), failure -> watch.approvalFailed(id, error:).
    approve(approvalId: approvalId, allow: allow, via: .watch)
}
watch.onNeedsPhone = { approvalId, machineId in
    // Tier 3 or too long for the watch: the user tapped "Open on iPhone". Post the local notification.
    notifyApproveOnPhone(approvalId)
}
// One callback for every quick reply, already gated by the relay. Forward with requireClaude,
// expect and (for expect "waiting") dialogHash. The bridge re-checks all three fresh.
watch.onQuickReply = { r in   // r.machineId: send on that machine's bridge only
    switch r.action {
    case .text(let t): send(.input(sessionId: r.sessionId, text: t, requireClaude: true, expect: r.expect, dialogHash: r.dialogHash))
    case .key(let k): send(.key(sessionId: r.sessionId, key: k, requireClaude: true, expect: r.expect, dialogHash: r.dialogHash))
    }
    // on an err reply: watch.quickReplyFailed(sessionId: r.sessionId, code: err.code ?? err.text)
}
watch.allowPromptAnswers = settings.answerClaudePromptsFromWatch   // default false
// The VISIBLE SCREEN ROWS (top to bottom, blank rows kept), e.g. from the latest frame. Not the
// non-blank scrollback lines: the dialogHash must match what the bridge reads from the screen.
watch.linesProvider = { sessionId, count, machineId in try await screenRows(sessionId, last: count, on: machineId) }
// ROUND4 Claude shortcuts (Exit Claude, Start Claude, New Claude), already gated by the relay against
// the tree. Run them on that machine's bridge only while it is still the primary, then report back.
watch.onClaudeShortcut = { [weak self] s in
    guard let self else { return }
    guard let link = watchTarget(s.machineId), let bridge = link.bridge else {
        watch.claudeShortcutDone(requestId: s.requestId, tabId: nil, error: "The watch follows another machine now. Nothing was sent.")
        return
    }
    let account = lastAccount(on: link.slot)   // Start Claude: the phone's last used account there
    Task {
        let out = await s.run(lastAccount: account, send: { req in
            // Every step re-checks the primary: a switch mid-sequence stops it.
            guard self.watchTarget(s.machineId) === link else { throw BridgeError.notConnected }
            return try await bridge.request(req)
        }, code: { e in
            let b = e as? BridgeError
            return b?.code ?? ((b?.isTimeout == true || b?.isClosed == true) ? "E_TIMEOUT" : nil)
        })
        if out.trusted == false, let sid = out.sessionId { link.trustPrompts.insert(sid) }
        self.watch.claudeShortcutDone(requestId: s.requestId, tabId: out.tabId, error: out.error)
    }
}
// Optional: the phone's own recents store for the primary (newest first). nil = derive from the tree.
watch.updateRecents(recentsStore.folders(for: primary).map { WatchRecentFolder(path: $0.path, accountId: $0.account,
                     accountLabel: $0.accountLabel, groupId: $0.groupId, usedAt: $0.usedAt) })
watch.activate()

// 3. Forward bridge pushes.
onTree { tree in watch.updateTree(groups: tree.groups, tabs: tree.tabs, bridgeOnline: true) }
onDisconnect { watch.updateTree(groups: tree.groups, tabs: tree.tabs, bridgeOnline: false) }
// Usage complication (ROUND3): the primary machine's last used account, 5-hour window. nil clears it.
onUsage { a in watch.updateUsage(a.fiveHour.map { WatchUsage(accountLabel: a.label, pct: $0.pct, resetsAt: $0.resetDate, updatedAt: a.updatedDate) }) }
onAgentMsg { m in watch.forwardAgentMessage(text: m.text, speak: m.speak ?? true) }
onAgentStatus { s in watch.forwardAgentStatus(state: s.state, detail: s.detail) }
onAgentApproval { a in
    guard let bytes = a.actionBytes else { return }
    watch.forwardApproval(approvalId: a.approvalId, summary: a.summary, tool: a.tool ?? a.action?.tool,
                          actionBytes: bytes, tier: a.tier ?? 3, warnings: a.warnings ?? [],
                          expiresAt: a.expiresAt.map { Date(timeIntervalSince1970: $0 / 1000) })
}
// Approved/denied (on the phone or from the watch), agent.approval.cancel, or expired:
watch.resolveApproval(approvalId: id)
// A watch decision the bridge acknowledged (the only thing that buzzes success on the watch):
watch.approvalDelivered(approvalId: id)
// A watch decision could not be signed or sent (locked out, socket down, bridge said no):
watch.approvalFailed(approvalId: id, error: error.localizedDescription)
```

The method names on `bridge` above are placeholders for whatever `BridgeClient` exposes.
`expiresAt` from the bridge is ms epoch, the relay wants a `Date`.

## What the relay does by itself

- **One machine (`setMachine`, `WatchMachineGate`):** the watch follows the phone's primary only.
  Every watch -> phone message (input, key, lines, approve, needsPhone, say, audio metadata `m`)
  carries the machineId of the snapshot the watch showed. A missing id (old watch build), no
  machine, or another machine's id is refused with a notice ("That was for <old machine>, nothing
  was sent") before any other gate runs. A new machine id retires every forwarded approval, clears
  the tabs and agent state, and pushes a fresh context. A clip transcribed or a screen read across
  a switch is dropped too.
- **Input gate (security, `QuickReplyGate`):** only fixed quick replies, only into the tab's Claude
  pane, each carrying the `expect` state the watch showed. `expect: idle` (pane not waiting):
  `yes\r`, `continue\r`, `esc` (the watch's "no") and `ctrl-c`. `expect: waiting` (Claude Code's
  permission prompt) only while `allowPromptAnswers` is on: one menu digit `1`-`9` or `esc`, both
  with a `dialogHash`. The relay checks this against its own tree, the bridge re-checks it fresh.
- **Answering permission prompts (iPhone setting, default OFF):** the watch parses the dialog from
  the screen rows with `PromptMenu.parseDialog`, a line-by-line port of the bridge's
  `bridge/src/server/dialog.ts` (anchored on the full-width header border at column 0, truncation
  and the old boxed layout = no dialog). The tests pin pajama-qa's vectors for every capture in
  `bridge/test/fixtures/` (real Claude Code 2.1.328 screens, including the spoof captures). The
  watch shows the exact hashed rows in full, offers only answerable options ("Yes", "No", "No, and
  tell Claude what to do differently") plus Esc, all bound to `dialogHash`. No parsed dialog means
  nothing is offered. Buttons arm 1 s after status, detail or rows last changed. Bridge error codes
  show as friendly text (`WatchRelay.friendly`).
- **Limits:** `say` text at most 2 KB, inline audio at most 64 KB, clip files at most 2 MB and
  70 s. `say`, `approve` and clips older than 60 s, or stamped more than 30 s in the future, are
  dropped (late queued deliveries). Clip ids must be 8 to 64 of `[A-Za-z0-9-]`.
- **Tree:** keeps the latest summary (titles clipped to 60 chars, details to 140) and pushes it as
  the WatchConnectivity application context, coalesced to once per second. The watch gets the
  latest one even if it was asleep. When the waiting or working count changes it also sends
  `transferCurrentComplicationUserInfo` (system budget, about 50 a day) so the complication updates.
- **Agent messages:** `sendMessage` when the watch is reachable, otherwise queued with
  `transferUserInfo`. The watch only speaks replies younger than 60 s.
- **Approvals (v1):** the relay hashes `actionBytes` (SHA-256) and decodes them
  (`pajama-action-v1\n<tool>\n<json>`) into tool + sorted args. Control characters become symbols
  (`⏎ ↵ ⇥ ␛ ^C`), and every format or default-ignorable scalar (bidi, zero-width, tag characters,
  variation selectors) becomes `⟦U+XXXX⟧`. Length is counted in Unicode scalars. The card shows those args, the tier, warnings and the target tab's
  status ("waiting" highlighted). Tier 3, undecodable bytes, or more than 800 rendered chars:
  the card says "Approve on iPhone" and the relay refuses any decision for it. The watch echoes the
  hash in its decision. A decision is accepted only for a known, unexpired id with the same hash,
  sent less than 60 s ago (and at most 5 s in the future), with the current **attempt**: every armed
  card carries a random 128-bit `attempt` the watch must echo. Then `onApprovalDecision` fires once
  and the id is in flight. `approvalDelivered` (bridge ack) retires it and is the only thing that
  plays the success haptic. `approvalFailed` shows the error and, if unexpired, re-arms the card
  with a NEW attempt, so a stale decision still sitting in a WatchConnectivity queue cannot match.
  `resolveApproval` (cancel, timeout, decided on the phone) retires it without a success buzz. A second `forwardApproval` with the
  same id and different bytes cancels the approval, a retired id is never accepted again, and a
  card without `expiresAt` is shown for 60 s but is iPhone only. Cards are ordered oldest first on both sides, and their
  buttons go live 1 s after a card appears. Pending approvals stay in the context, so a watch that
  opens later still shows the card.
- **Audio:** clips arrive inline (`sendMessage`, up to 48 KB) or by `transferFile`. Clips older
  than 60 s are dropped (the watch has given up on them). Duplicates (same clip id) are dropped.
  Each clip is transcribed with `SpeechTranscriber` (falls back to
  `DictationTranscriber` for unsupported locales), with terminal and group titles as contextual
  strings. The watch gets `heard {text}` back, then `onUtterance(text)` fires. Temp files are deleted.
- **Last lines:** the watch asks for N rows (14 normally, 200 on a waiting pane so the whole screen
  and the dialog's header border come along). The relay calls `linesProvider` (the bottom N visible
  rows, blank rows kept), strips ANSI (NUL becomes a space) and trailing whitespace, drops trailing
  blank rows, keeps the reply under 48 KB by dropping rows from the top, and replies.

## Phone target changes needed (not made here, owned by the phone app)

1. Entitlements/capabilities: none extra for WatchConnectivity. Speech needs no special
   entitlement for on-device SpeechAnalyzer.
2. `Info.plist`: SpeechAnalyzer with an on-device model may not need speech authorization (not
   verified). If the first watch clip fails with an authorization error, add
   `NSSpeechRecognitionUsageDescription` and call `SFSpeechRecognizer.requestAuthorization` once.
3. Background: the watch's `sendMessage` wakes the phone app in the background for a short window.
   If replies to the watch must work while the phone is locked, the bridge socket has to be up then
   (or reconnect inside that window). Nothing to configure, but expect gaps until P5 (APNs).
4. Approvals from the watch are signed with the watch approval key (no biometry, Approvals v1),
   so they work with the phone locked. Tier 3 never comes from the watch: wire `onNeedsPhone` to
   the "approve on iPhone" notification.
6. Call `watch.approvalDelivered(approvalId:)` when the bridge acks a decision that came from the
   watch, and `watch.approvalFailed(approvalId:error:)` when it fails to sign or send.
7. `WatchConformances.swift`: target the tab's Claude pane, not `primary` (snippet above).
8. Send watch quick replies (`onQuickReply`) with `requireClaude: true`, `expect` and `dialogHash`, and report errors with
   `watch.quickReplyFailed(sessionId:code:)`. `E_TARGET_CHANGED` shows "That tab isn't Claude anymore".
5. Exclude `WatchRelay/README.md` from the Pajama target sources (XcodeGen otherwise copies it
   into the app bundle as a resource).

## Claude shortcuts (ROUND4)

- **Stop** is a `key` (`esc`, `expect: idle`) with `op: "stop"`: on top of the quick reply gate the
  relay requires the pane's Claude to be `working` now. It goes through `onQuickReply` like any quick
  reply. An older phone ignores `op` and forwards a plain Esc (already allowed there).
- **Exit Claude, Start Claude, New Claude** are `claude.op` messages, `sendMessage` with a reply only,
  never queued, and dropped when older than 30 s. The relay checks, in order: the machine
  (`WatchMachineGate`), age, request id, duplicates (a second delivery is acked, never run), one at a
  time per pane (and one New Claude at a time), then `ClaudeShortcutGate.plan` against its own tree:
  - Exit: the tab and pane the watch showed, Claude running there, and the status the watch showed
    still current. Working: Esc, 800 ms, `/exit`, 300 ms, Enter. Waiting: only with "Answer Claude
    prompts from watch" on and the dialog hash the watch showed (Esc declines it, the same rule as
    the Esc button), then `/exit` and Enter. Otherwise `/exit` and Enter.
  - Start: the pane has no Claude (and the watch showed none), not an ssh tab. `claude.start` with the
    phone's last used account on that machine.
  - New Claude: the watch sends a recent id only. The relay resolves it to a folder from its own list
    and refuses unknown ids. `tab.create {claude: true}` with that folder, its account, and its group
    if the group still exists.
  Every pane write carries `requireClaude: true` and `expect`, so the bridge re-checks it fresh.
  The runner stops at the first error (Enter never follows a refused `/exit`), retries `/exit` at
  most twice and only after `E_TARGET_CHANGED`, and never retries `tab.create`.
- **Recents:** `snapshot.recents` (optional, at most 6, folder name + account label, no paths).
  Derived from the tree (each Claude pane's folder, newest = most recently seen starting) until the
  app calls `updateRecents` with its own store. A machine switch clears them.

## Limits worth knowing

- `sendMessage` works only while the watch app is in the foreground. Everything else is queued
  (context, userInfo, files) and arrives when the system decides.
- WatchConnectivity is end-to-end between the paired devices, no public endpoint.
- First transcription in a new locale downloads the speech model (system managed, then cached).

## Watch-side notes

- The 60 s recording cap never sends by itself: the watch asks "Send it?" first.
- The Start Yap Lord intent requires an unlocked watch. The `pajama-watch://yaplord` link (widget)
  only opens the screen, it never starts the mic, types or approves.
- The watch App Group holds only group and tab titles, statuses and counts for the widget. Status
  details, approvals, tokens and terminal lines are never written there.
