# Attention: labeled pushes and the Mac bubble

Which terminal needs you, said in words you recognize: the task Claude is on, the project folder and the git branch, instead of "Tab 20".

## 1. The label (bridge, `bridge/src/server/label.ts`)

Built per verified Claude session from what the bridge already knows. Never from screen text.

| Part | Source | Example |
|---|---|---|
| `task` | The session title Claude Code sets (iTerm2 name, tmux window, PTY OSC title). Leading status glyphs and a trailing ` (job)` are stripped. Dropped when generic (`zsh`, `claude`, `Chat`, a path, the project name). Max 60 characters. | `Apple Watch terminal notifications` |
| `project` | The pane name the user set in Clusty, else the git repo root folder of the session's cwd, else the cwd folder. `~` for the home folder. Max 40. | `phone-agent` |
| `branch` | `.git/HEAD` of that repo (worktrees and `gitdir:` files followed), short sha when detached. Max 40. Cached 15 s per folder. | `feat/attention-labels` |

Every part goes through the same sanitizer: control, bidi and invisible characters out, whitespace collapsed.
Titles are program-settable, so a label is display only. Nothing decides on it, and Yes and No stay bound to the prompt hash and the read-only check.

## 2. Sealed push content

The sealed plaintext (`docs/relay-protocol.md` section 11) gains an optional `subtitle` (max 120 characters). For Claude alerts:

| Event | title | subtitle | body |
|---|---|---|---|
| waiting | task, else project, else `A terminal needs you` | `project · branch` (project left out when it is the title) | `Needs you · Tab <n> on <machine>` |
| done | same | same | `Finished · Tab <n> on <machine>` |

The phone appends the prompt line (`Bash: npm test`) to the body as before. An app without `subtitle` support ignores it.

Labels exist only in sealed content and in the local attention file. A push Apple can read keeps the fixed v1 text.

## 3. Sealed pushes for direct (Tailscale) phones

`push.register {token, kind: "alert", seal?: {key, room}}`: `key` is b64url of 32 random bytes, `room` b64url of 16 bytes. The phone generates them once per machine (room = first 16 bytes of SHA-256(`"clusty direct push" || machineId`)), keeps them in the shared Keychain item `relay-push-keys` (the same `RelayPushKey {room, pushEncKey}` list the relay rooms use) and sends the same pair on every registration. The reply gains `sealed: true` when the bridge stored it.

The bridge keeps the pair next to the token in `push-tokens.json` (0600) and then sends that device's alerts as:

```json
{"aps":{"alert":{"title":"Clusty","body":"New activity"},"mutable-content":1,"sound":"default","thread-id":"pajama"},"c":"<sealed>","v":2}
```

Sealed exactly like a relay push, with `room` as the associated data's room id. Quiet alerts use `"interruption-level":"passive"` and no sound. The Notification Service Extension opens it with the keys it already tries. A device without `seal` keeps today's fixed plain text.

## 4. Mac first, phone after 60 s

Two files in `~/.pajama` (0600, written to a temp file and renamed).

### `attention.json` (bridge writes, on every change)

```json
{"v":1,"at":0,"machine":"MacBook","pid":4242,"items":[
  {"id":"<sessionId>:waiting:<since>","sessionId":"…","tabId":"…","kind":"waiting","title":"Apple Watch terminal notifications",
   "subtitle":"phone-agent · feat/attention-labels","detail":"Bash: npm test","where":"Tab 3 · iTerm2","since":0,"canFocus":true}]}
```

- Times everywhere are epoch milliseconds. `pid` is the bridge's: Clusty.app drops the items when that process is gone (a crash leaves the file behind).
- `sessionId` is the tree's session id. Only iTerm2 ids (unprefixed UUIDs) can match `focusedSession`.
- One item per verified Claude session that is `waiting`, or `done` in the last 10 minutes. An item goes away when its status changes.
- `detail` is the prompt line (tool and the first 100 characters of the command) for waiting items, else null.

### `desktop.json` (Clusty.app writes, every 5 s and on every event)

```json
{"v":1,"pid":123,"at":0,"idleS":3.2,"locked":false,"frontApp":"com.googlecode.iterm2","focusedSession":"<iTerm2 session UUID>|null",
 "seen":{"<item id>":0},"focus":{"tabId":"…","nonce":"<random>","at":0}}
```

- `idleS`: seconds since the last keyboard or mouse event. `locked`: the screen is locked.
- `seen`: items the user clicked, dismissed, or looked at (the focused iTerm2 session matched the item). Kept 30 minutes.
- `focus`: the bubble's Show button. The bridge raises that tab (`focusTab`) when the nonce is new, `at` is under 10 s old and the tab is in an attention item.

### The rule

- The user is **at the Mac** when `desktop.json` is under 15 s old, `locked` is false and `idleS` is under 120.
- At the Mac: the bubble shows at once and the phone alert waits 60 s. It is sent only when the session is still in the same status, the item is not in `seen`, and the user is not looking at that session (`frontApp` iTerm2 with `focusedSession` equal to it).
- Not at the Mac, or no Clusty.app running: the phone alert goes out at once, as before.
- The bubble never shows for the session the user is looking at, or while idle or locked.
- No new bubble pops up while a terminal or code editor is frontmost (`BubblePolicy.terminalBundles`): the user is already in the tabs. It pops once they switch to another app, on every screen.
