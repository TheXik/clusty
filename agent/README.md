# agent: Yap Lord

Voice orchestrator for Pajama. One warm Claude Agent SDK session (`@anthropic-ai/claude-agent-sdk`) that turns what Lukáš says on the phone or watch into iTerm2 actions. The bridge imports it and implements `TerminalControl`.

Runs on the logged-in Claude Code subscription: no API key, no bare mode. The child process gets an allowlisted environment (`src/env.ts`: HOME, USER, LOGNAME, PATH, SHELL, TMPDIR, LANG, LC_*, TERM plus a few fixed flags), so no provider switch, base URL, proxy, token or parent-session variable reaches it. The user must have run `claude auth login` once.

## Use from the bridge

```ts
import { createYapLord } from '../agent/src/index.ts'; // or the built dist/index.js

const yap = createYapLord({
  terminals,                       // your TerminalControl
  emit: (msg) => broadcast(msg),   // agent.msg and agent.status frames, protocol v1 shapes
  requestApproval: async (req) => {
    // send agent.approval (req.actionBytes base64) to the phone, wait for agent.approve, verify the
    // signature with the key the tier allows, then resolve { approvalId: req.approvalId, allow }.
    // Stop waiting when req.signal aborts (timeout, reset, close).
  },
  model: 'claude-haiku-5-5',        // default (ROUND8), or 'claude-sonnet-5-5' / 'claude-opus-5-5'
  summarizerModel: 'claude-haiku-5-5', // default
});

await yap.ready();                // session process started and initialized (prewarm)
yap.say(text, 'phone' | 'watch'); // on agent.say, resolves when the turn for THIS utterance ends
yap.hookEvent(ev);                // a Claude Code hook event the bridge mapped to a pane (ROUND7)
yap.reset();                      // on agent.reset
yap.close();                      // on shutdown
```

Options: `model` (default `claude-haiku-5-5`), `summarizerModel`, `effort` (default `low`), `thinking` (default disabled, faster voice turns), `workDir` (default `~/.pajama/yaplord`, holds the empty SDK cwd and worker prompt folders), `workerRoots` (default `~/code`, a worker cwd must be inside), `workerCommand` (default the absolute path of the installed `claude`, else `command claude`), `auditLogPath` (default `$PAJAMA_HOME/logs/agent-audit.log`, null = off), `readerPool` (default 1, about 250 MB per parked process), `ledgerPath` (default `<workDir>/handoffs.jsonl`, null = off), `machineId` (getter, stored with each hand-off), `briefing` (default on, false = no poller), `wantBrief` (getter, false = no push is built), `pathToClaudeCodeExecutable`, `log`. `workDir` follows `PAJAMA_HOME` when set.

The bridge wrapper is `bridge/src/agent/yaplord.ts`, the TerminalControl is `bridge/src/agent/adapter.ts`.

The SDK runs the native Claude Code binary from the optional package `@anthropic-ai/claude-agent-sdk-darwin-arm64` (about 144 MB). npm skips optional packages silently when the download fails. In that case Yap Lord falls back to the installed `claude` (`~/.local/bin/claude`, then `PATH`) and logs which binary it uses. Keep that CLI at a version that matches the SDK (SDK 0.3.327 pairs with Claude Code 2.1.327).

## TerminalControl (the bridge implements this)

Defined in `src/types.ts`. Tree types match the protocol v1 `tree` message.

```ts
type Key = 'enter'|'esc'|'tab'|'shift-tab'|'ctrl-c'|'ctrl-d'|'ctrl-z'|'ctrl-l'
         |'up'|'down'|'left'|'right'|'backspace'|'pgup'|'pgdn';

interface TerminalControl {
  listTree(): Promise<TerminalTree>;                        // { groups, tabs } like the `tree` frame
  readScreenText(sessionId: string, lines: number): Promise<string>; // last N lines, plain text
  sendText(sessionId: string, text: string): Promise<void>; // type text, no newline added
  sendKey(sessionId: string, key: Key): Promise<void>;
  createTab(opts: { groupId?: string | null; cwd?: string; command?: string[]; title?: string })
    : Promise<{ tabId: string; sessionId: string }>;
  closeTab(tabId: string): Promise<void>;
  createGroup(opts: { name: string; color?: string; tabIds: string[] }): Promise<{ groupId: string }>; // never opens a tab
  moveTab(opts: { tabId: string; groupId: string | null; index?: number }): Promise<void>;
  paneGeneration?(sessionId: string): Promise<string | null>; // optional: changes when a session id is reused (ledger)
}
```

Notes for the implementer:
- `command` is an argv array. If it has to be typed into a shell, use `shellJoin(argv)` from this package. Never join with plain spaces.
- `sendText` gets text that is already single-line with all control characters removed. Enter and other keys only ever arrive through `sendKey`.
- Error messages from these methods reach the model. Keep them short and never put terminal output in them.
- `color` is one of red, orange, yellow, green, blue, purple, pink, gray or `#rrggbb`.

## Messages emitted

- `{t:"agent.status", state, detail?}` with `thinking` when an utterance arrives or a tool result comes back, `acting` with the tool name while a tool runs, `listening` with `detail:"approval:<tool>"` while it waits for the user's approval, `idle` when the turn is over.
- `{t:"agent.msg", role:"agent", text, speak:true}` for each spoken piece. The first sentence of a reply is emitted as soon as it has streamed in, the rest when the text block ends, so the phone can start TTS early. Markdown is stripped before emit.
- `{t:"agent.approval.cancel", approvalId, reason}` when an open approval is withdrawn (`timeout`, `reset`, `closed`).
- `{t:"agent.brief", brief}` when a briefing item or a hand-off changes state (debounced 2 s), only while `wantBrief()` is true. `yap.brief()` builds one on demand. See PLAN.md "Hand-off ledger and briefing" (src/ledger.ts, src/brief.ts).

The bridge sends `agent.approval` itself from inside `requestApproval` (PLAN.md "Approvals v1"). The request carries `approvalId, tool, args, actionBytes, summary, tier, warnings, utterance, influencedByTerminalOutput, expiresAt, signal`. `actionBytes` = UTF-8 of `"pajama-action-v1\n" + tool + "\n" + stableStringify(args)`. `args` are the exact arguments that will run, including the live target (`tabId, job, kind, waiting` for send_to_terminal, `jobs` for close_tab).

Audit log: JSON lines (0600) with utterances, approvals, tool results and turn timings. Free text (utterances, typed text, prompts, summaries) is logged only as its length (a hash of a short dictated secret could be brute-forced), never raw terminal output.

## Tools the model gets

Only in-process MCP tools. Built-in tools are off (`tools: []` plus a deny list), `settingSources: []`, `strictMcpConfig`, claude.ai connectors disabled, auto memory off, no session persistence.

| Tool | Approval | What it does |
|---|---|---|
| `find_folder` | no | ROUND8: directory names under the worker roots (~/code), two levels deep, no `node_modules`, no dotfiles, no symlinks, never a file or file contents. Marked as folder names Lukáš created, so it does not mark the turn as terminal-influenced. Optional `query` matches a spoken name ("my web"). |
| `list_groups` | no | Group names, colors and tab counts only (user-set, tmux-backed names hidden). Does not mark the session as terminal-influenced, so a spawn planned from it can stay tier 2. |
| `list_terminals` | no | Groups, tabs, sessions, home-relative cwd, job, kind, Claude status, in a nonce envelope. Marks the session as terminal-influenced. |
| `terminal_status` | no | Raw screen goes to a separate tool-less Haiku call from a warm process pool that returns `{state, reason, subject<=60}` (enums plus a checked noun phrase). The summary sentence is built from a template. The orchestrator never sees raw bytes. |
| `send_to_terminal` | yes | Types sanitized text, then presses `key` (default enter, `none` to skip). The target's job, kind and waiting state are re-checked right before typing. |
| `spawn_worker` | yes | Needs the brief template: `objective` is required, `output, boundaries, done` fall back to code defaults (`SPEC_DEFAULTS`, part of the signed args), optional `budget, context`. The task file is composed from it. `cwd` is a folder from find_folder (`personal/my-web` or a unique `my-web`), resolved by code under the roots and signed as the real absolute path. New tab running `<abs claude> "Your task is in the file <dir>/task.md..." --add-dir <dir>` with one private 0700 folder per worker. In a new group the group is built around the worker tab. |
| `create_group` | no | Reserves a group name. It appears with its first tab (iTerm2 cannot hold an empty group, and no tab is opened without approval). |
| `move_tab` | no | Moves a tab into a group by name (existing or reserved), or ungroups it. |
| `close_tab` | yes | Closes a tab. |
| `brief_me` | no | ROUND8: the handler speaks the code-built lines itself and returns them as `alreadySpoken`, model text after it stays silent until the model calls another tool. The voice path waits at most 500 ms for summaries (hook state, the briefer's summaries, the screen cache) and starts a reader only on a warm process. The briefing (ROUND5): `spoken` lines first (ROUND7: count line, at most 3 items "name: doing, needs, next", then "Want more?", `from` pages), then every Claude pane ordered waiting, working, done, idle, with reason, task, needs and doing, in a nonce envelope. Marks the session as terminal-influenced. |
| `list_handoffs` | no | Recent hand-offs from the ledger with state active, done or dropped. Marks the session as terminal-influenced. |

## ROUND7 (hook-fed state, status reasons, stall counter, brief template, listening, read-back)

See PLAN.md "Research-backed Yap Lord". Files: `src/hookstate.ts` (hook events to the fixed status set), `src/template.ts` (the brief template), `src/announce.ts` (merged needs-me and done speech, never during a turn), the progress ledger in `src/brief.ts`, `readBackLine` in `src/tools.ts`. A `send_to_terminal` with `task` needs the template too and its text is built from it (leave `text` empty).

## ROUND8 (speed and instruction following)

- Influence is per turn: the "read terminal output" flag resets when the next utterance starts (Lukáš's decision). Inside the turn that read it, every action that is not his literal words stays tier 3. Every tier of every turn still needs the signed phone approval.
- Read-back for every tier, spoken early at the tool_use (`gate.speakEarly`, before the SDK permission round trip): "Check your phone to approve starting Fix header in WEB". Built only from the task label or title, the user-set group name and words Lukáš said (typed text is quoted only when it is word for word his), never from a tab title, cwd or screen. In a turn that read terminal output it is generic and names only a group Lukáš set (security review H3). The `readBack` field on `agent.approval` stays tier 1 and 2.
- A plain dictated send ("run the tests") into an existing Claude tab needs no task and no template.
- No double speech: a message is marked streamed at its text `content_block_start`, and a sentence is spoken at most once per turn.
- Audit `turn` events log per-turn `apiMs` and `costUsd` (deltas of the SDK's session totals, totals in `apiMsTotal` and `costUsdTotal`), plus `initMs`, `messageStartMs`, `firstToolUseMs` and `modelCalls`.
- The system prompt is a constant string (byte-stable for the prompt cache).

## ROUND8 C: switchable brain (src/brains.ts, src/aibrain.ts)

- Brains: `claude` (Claude Agent SDK, default `claude-haiku-5-5`), `openai` (default `gpt-6.1-terra`) and `gemini` (default `gemini-3.8-flash`) on the Vercel AI SDK (`ai` 7.0.165, `@ai-sdk/openai` 4.0.111, `@ai-sdk/google` 4.0.114, pinned exact). The default ids are the ROUND8 ones, not checked against the providers: no key file existed.
- One set of tools (`buildTools`) and one gate for every brain. An AI SDK session yields the same message shapes as the Claude SDK (init, stream events, assistant with tool_use, user, result), so speech, the early read-back, the turn audit and influence-per-turn run through the same code. Tool calls never execute inside the AI SDK: each one goes through the PreToolUse hook, `canUseTool` (tiers, caps, the signed phone approval) and the handler's `ensureApproved()`, exactly as on Claude.
- Keys: `<PAJAMA_HOME>/keys/openai` and `<PAJAMA_HOME>/keys/gemini`, Lukáš writes them. A key is used only when the file is a regular 0600 file owned by this uid (opened with O_NOFOLLOW and checked again through the descriptor). It goes to the provider client only: never logged (the AI SDK's own stderr error print is turned off), never in the audit, the model context or on the wire. A brain whose key is missing or refused reports `needsKey` and cannot be selected. A refused key at start falls back to Claude.
- `brain()` returns `{current, available:[{provider, model, needsKey, keyFile?, keyProblem?}]}`. `setBrain({provider, model?})` is a settings change (audited `brain.set`, no approval key), applied at once when idle, else when the running turn ends. The choice is kept in `<PAJAMA_HOME>/brain.json` (0600). `agent.status` carries `brain` on every frame.
- A switch keeps the thread: the new brain's first turn starts with a nonce-fenced block of the thread text (Lukáš's words and what was spoken, at most 30 items and 6000 characters, no hand-off cards, no notes, never terminal text). The old Claude transcript is dropped, so a switch back to Claude also starts fresh with that block.

## Approval gate (src/gate.ts)

Enforced in code, three layers:
1. `PreToolUse` hook: denies any tool that is not one of the above and forces `ask` for every action tool.
2. `canUseTool`: denies foreign tools, counts actions (max 6 per utterance), resolves the live target, checks a worker cwd, builds the request and calls `requestApproval` (max 4 prompts per utterance and 6 per minute).
3. Every approval tool handler calls `ensureApproved()` before acting. It consumes the approval from step 2 at once (keyed by tool_use_id + action hash, 60 s expiry, single use), re-resolves the target and refuses with `E_TARGET_CHANGED` when it differs. Without a recorded approval it denies (fails closed). A tool cannot run without a yes even if the SDK skipped steps 1 and 2.

Any error, timeout, wrong approvalId, stale answer after a reset or non-`true` answer is a deny. Tiers: 1 = key-only to a Claude tab, 2 = plain text to a Claude tab or a worker from Lukáš's own words, 3 = everything that can run a command, answer Claude's own permission prompt (waiting tab, bare digits, shift-tab), close a tab, or spawn in a turn that read terminal output. Tool errors reach the model as fixed codes (`E_DENIED`, `E_LIMIT`, `E_NOT_FOUND`, `E_TARGET_CHANGED`, `E_TERMINAL_FAILED`, ...).

## Scripts

```sh
npm test                 # node:test, fake TerminalControl only, no model calls
npm run typecheck
npm run build            # dist/ for the bridge
npm run bench           # latency: ms to the first agent.msg per utterance (real model, fake tree)
npm run demo -- "text"   # one real turn on the subscription against a fake tree (CONTENT, NOTES, SERVER)
DEMO_DENY=1 npm run demo -- "close the thesis tab"   # same with every approval denied
YAPLORD_MODEL=claude-opus-5-5 npm run demo -- "..."   # try another orchestrator model
```

The demo never touches iTerm2. It auto-approves (or auto-denies) and prints every emitted frame, every approval request and every fake terminal call.
