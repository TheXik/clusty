// Hook-fed pane state (ROUND7 item 1 and 2). The bridge receives Claude Code hook events over a
// 0600 unix socket, maps each to a pane and hands it here. Hook input is untrusted (the message and
// the last assistant message are model or program text): every field is validated again here, free
// text is sanitized, secret-redacted and capped, and it only ever decides an enum state, a checked
// tool name or a checked evidence path. It never reaches the orchestrator, speech or a lock screen.
import { redactSecrets, sanitizeLabel, stripControl } from './sanitize.ts';

/** The fixed status set. On the wire: needs_me = "waiting", dropped = "gone". */
export type PaneState = 'working' | 'needs_me' | 'done' | 'dropped' | 'idle';
export const PANE_STATES: readonly PaneState[] = ['working', 'needs_me', 'done', 'dropped', 'idle'];
export type NeedsReason = 'permission' | 'question' | 'review' | 'stalled' | 'takeover';
export const NEEDS_REASONS: readonly NeedsReason[] = ['permission', 'question', 'review', 'stalled', 'takeover'];
/** What a browser takeover is for (the takeover manager's reason enum). */
export type TakeoverKind = 'sign_in' | 'captcha' | 'two_factor' | 'other';

/**
 * CLIs other than Claude Code whose events reach HookState: Codex and agy (ROUND8 B), the Gemini
 * CLI, OpenCode and Aider through agent-hook.mjs, Amp from the bridge's own reading of its PTY
 * stream ("Any terminal", PLAN.md).
 */
export const HOOK_PROVIDERS = ['codex', 'agy', 'gemini', 'opencode', 'aider', 'amp'] as const;
export type HookProvider = (typeof HOOK_PROVIDERS)[number];
export const isHookProvider = (v: unknown): v is HookProvider => typeof v === 'string' && (HOOK_PROVIDERS as readonly string[]).includes(v);

export const HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'Notification', 'Stop', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse'] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

/** Notification types Claude Code sends (hooks docs). Anything else is "other" and changes nothing. */
export const NOTIFICATION_TYPES = [
  'permission_prompt', 'idle_prompt', 'elicitation_dialog', 'elicitation_url_dialog', 'elicitation_complete',
  'elicitation_response', 'agent_needs_input', 'agent_completed', 'auth_success', 'other',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

const PERMISSION_MODES = ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions'] as const;

export const MESSAGE_MAX = 300;
export const LAST_MESSAGE_MAX = 500;
const ID_RE = /^[A-Za-z0-9:_.\-]{1,128}$/;

/** One hook event, already mapped to a pane by the bridge. */
export interface PaneHookEvent {
  /** The bridge's session id of the pane. */
  sessionId: string;
  /** Claude Code's own session id. */
  claudeSessionId: string;
  event: HookEventName;
  notificationType?: NotificationType;
  /** Sanitized, redacted, max 300. */
  message?: string;
  /** Stop only. Sanitized, redacted, max 500. */
  lastMessage?: string;
  permissionMode?: (typeof PERMISSION_MODES)[number];
  /** PreToolUse and PostToolUse only: the tool name as a plain token, never its input. */
  toolName?: string;
  /** PreToolUse of a Claude in Chrome tool: the Chrome tab it drives. */
  chromeTabId?: number;
  /** ms epoch the bridge received it. */
  ts: number;
  /** The hook's parent was checked to be the pane's verified Claude. False only for a SessionEnd after Claude left. */
  verified: boolean;
  /**
   * Set when the line came from agent-hook.mjs (ROUND8 B): the CLI that sent it. Absent = Claude
   * Code. A provider event is never unverified and never updates a Claude pane's view (review H4).
   */
  provider?: HookProvider;
}

export interface HookView {
  state: PaneState;
  reason?: NeedsReason;
  /** ms epoch of the event that set this state. */
  at: number;
  /** ms epoch of the newest event of any kind (progress signal). */
  lastEventAt: number;
  claudeSessionId: string;
  /** Tool named by a permission notification ("Bash"), checked. */
  tool?: string;
  /** Raw `DONE: <path>` path from the last Stop message, not yet checked against the file system. */
  donePath?: string;
  /** needs_me/takeover only: what the browser needs from Lukáš. */
  takeover?: TakeoverKind;
  /** Last Claude in Chrome tool use in this pane (ms) and the tab it named, kept across states. */
  chromeAt?: number;
  chromeTabId?: number;
  /** The CLI this view comes from (Codex, agy). Absent = Claude Code. */
  provider?: HookProvider;
}

// Claude (often Claude in Chrome) asking Lukáš to do something in the browser himself. Only a
// request to him counts, not a mention ("I added a login page" is not one).
const ASK = String.raw`(?:please|you(?:'ll| will)? (?:need|have) to|you must|can you|could you|requires? you to|need you to|waiting for you to|once you(?:'ve| have)?|after you)`;
const TAKEOVER_RES: Array<[TakeoverKind, RegExp]> = [
  ['captcha', /\b(?:re|h)?captcha\b|\bI'?m not a robot\b/i],
  ['two_factor', new RegExp(String.raw`\b(?:verification code|2fa|two[- ]factor|one[- ]time (?:code|password)|authenticator code|security code)\b`, 'i')],
  ['sign_in', new RegExp(String.raw`${ASK}[^.?!]{0,60}\b(?:log ?in|sign ?in|login|authenticate)\b|\b(?:sign|log)[- ]?in (?:is )?required\b|\b(?:login|sign[- ]in) (?:page|screen|wall|prompt) (?:is )?(?:blocking|showing|shown|appeared)`, 'i')],
  ['other', /\bhandle (?:it|this|that) manually\b|\b(?:do|complete|finish) (?:it|this|that|the [a-z ]{1,30}) manually\b|\btake over (?:the|this) (?:browser|tab)\b/i],
];

/** The takeover a message asks for, or null. */
export function takeoverKind(text: string | undefined): TakeoverKind | null {
  const t = text ?? '';
  if (!t) return null;
  for (const [kind, re] of TAKEOVER_RES) {
    if (!re.test(t)) continue;
    // A captcha or a code is only a takeover when it is asked for or blocks, not merely mentioned.
    if ((kind === 'captcha' || kind === 'two_factor') && !new RegExp(`${ASK}|\\b(?:solve|enter|blocked|blocking|shows|showing|appeared|requires?|needs?)\\b`, 'i').test(t)) continue;
    return kind;
  }
  return null;
}

/** Cleans free text from a hook: no controls, bidi or invisible characters, secrets redacted, capped. */
export function cleanHookText(v: unknown, max: number): string {
  return redactSecrets(sanitizeLabel(stripControl(String(v ?? ''), { max: max * 4 }), max * 2)).slice(0, max);
}

/** Validates an event again (the bridge already did). Null when unusable. */
export function cleanHookEvent(raw: unknown): PaneHookEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const sessionId = String(e.sessionId ?? '');
  const claudeSessionId = String(e.claudeSessionId ?? '');
  if (!ID_RE.test(sessionId) || !ID_RE.test(claudeSessionId)) return null;
  if (!(HOOK_EVENTS as readonly string[]).includes(String(e.event))) return null;
  const ts = Number(e.ts);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  const nt = String(e.notificationType ?? '');
  const pm = String(e.permissionMode ?? '');
  const out: PaneHookEvent = { sessionId, claudeSessionId, event: e.event as HookEventName, ts, verified: e.verified === true };
  if (isHookProvider(e.provider)) out.provider = e.provider;
  else if (e.provider !== undefined && e.provider !== null) return null;
  if (out.event === 'Notification') out.notificationType = (NOTIFICATION_TYPES as readonly string[]).includes(nt) ? (nt as NotificationType) : 'other';
  if ((PERMISSION_MODES as readonly string[]).includes(pm)) out.permissionMode = pm as PaneHookEvent['permissionMode'];
  if (e.message !== undefined && e.message !== null) {
    const m = cleanHookText(e.message, MESSAGE_MAX);
    if (m) out.message = m;
  }
  if ((out.event === 'PreToolUse' || out.event === 'PostToolUse') && typeof e.toolName === 'string' && TOOL_RE.test(e.toolName)) out.toolName = e.toolName;
  // Only Claude's own hooks may name a Claude in Chrome tool (a browser takeover starts from it).
  if (out.provider && out.toolName?.startsWith(CHROME_PREFIX)) delete out.toolName;
  if (out.event === 'PreToolUse' && out.toolName?.startsWith(CHROME_PREFIX) && Number.isInteger(e.chromeTabId) && (e.chromeTabId as number) >= 0 && (e.chromeTabId as number) < 2 ** 31) out.chromeTabId = e.chromeTabId as number;
  if (out.event === 'Stop' && e.lastMessage !== undefined && e.lastMessage !== null) {
    const m = cleanHookText(e.lastMessage, LAST_MESSAGE_MAX);
    if (m) out.lastMessage = m;
  }
  return out;
}

/** Claude in Chrome's MCP tools: a takeover offer needs one of them used recently in the pane. */
export const CHROME_PREFIX = 'mcp__claude-in-chrome__';
/** How recent that Claude in Chrome tool use must be. */
export const CHROME_WINDOW_MS = 5 * 60_000;
const TOOL_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}(?:__[A-Za-z0-9_-]{1,40}){0,2}$/;

/**
 * The last message of a plan-mode Stop really presents a plan (a "plan" heading or phrase, or a
 * numbered list of steps). A clarifying question in plan mode is not a plan to review.
 */
export function presentsPlan(last: string | undefined): boolean {
  const t = (last ?? '').trim();
  return /\b(here'?s|here is|my|the|this|proposed|implementation|updated) plan\b|(^|[\s#*])plan:|^#*\s*plan\b/i.test(t) || (/(^|\s)1[.)]\s/.test(t) && /(^|\s)2[.)]\s/.test(t));
}

/** "Claude needs your permission to use Bash" -> "Bash". Only a plain tool-like token, else undefined. */
export function permissionTool(message: string | undefined): string | undefined {
  const m = /permission to use ([A-Za-z][A-Za-z0-9_]{0,39}(?:__[A-Za-z0-9_]{1,40}){0,2})\b/.exec(message ?? '');
  return m ? m[1] : undefined;
}

/** The last assistant message hands the turn back with a question. */
export function asksQuestion(last: string | undefined): boolean {
  const t = (last ?? '').trim();
  if (!t) return false;
  if (/\?\s*["')\]]?\s*$/.test(t)) return true;
  return /\b(should I|shall I|do you want me to|would you like me to|which (one|option) do you|let me know (if|whether|which))\b[^.!]*$/i.test(t.slice(-200));
}

/** `DONE: <path>` in a message (a worker's evidence hand-back). Only the path token, capped. */
export function donePathOf(text: string | undefined): string | undefined {
  const m = /(?:^|\s)DONE:\s*(~?\/[^\s"'`<>|;&$]{1,400})/.exec(text ?? '');
  return m ? m[1].replace(/[.,)]+$/, '') : undefined;
}

export interface HookStateOptions {
  now?: () => number;
  /** Max panes kept. Oldest first out. */
  maxPanes?: number;
}

/**
 * The newest hook-fed view per pane. Events older than the one that set the state are ignored
 * (async hooks can arrive out of order).
 */
export class HookState {
  private views = new Map<string, HookView>();
  private readonly maxPanes: number;
  constructor(o: HookStateOptions = {}) {
    this.maxPanes = Math.max(8, o.maxPanes ?? 200);
  }

  get(sessionId: string): HookView | undefined {
    return this.views.get(sessionId);
  }

  get size(): number { return this.views.size; }

  /** Some pane's hook state needs Lukáš (cheap, no I/O). */
  anyNeedsMe(): boolean {
    for (const v of this.views.values()) if (v.state === 'needs_me') return true;
    return false;
  }

  /** Applies one event. Returns the new view when the state, reason or evidence changed, else null. */
  ingest(raw: PaneHookEvent): HookView | null {
    const ev = cleanHookEvent(raw);
    if (!ev) return null;
    const cur = this.views.get(ev.sessionId);
    // Review H4: a Codex or agy line is never unverified (no SessionEnd after the CLI left), and it
    // never updates the live view of a Claude pane. Once that Claude view is dropped it may start over.
    if (ev.provider && !ev.verified) return null;
    if (ev.provider && cur && !cur.provider && cur.state !== 'dropped') return null;
    // A different session in the same pane starts over, a SessionEnd of an old one is ignored. Same
    // provider too (security review L): a Codex or agy line reusing a dropped Claude view's session
    // id must not inherit its Chrome use, needs_me or takeover.
    const same = cur && cur.claudeSessionId === ev.claudeSessionId && (cur.provider ?? null) === (ev.provider ?? null);
    if (!ev.verified && !(ev.event === 'SessionEnd' && same)) return null;
    if (same && ev.ts < cur.at) {
      cur.lastEventAt = Math.max(cur.lastEventAt, ev.ts);
      return null;
    }
    const base = same ? cur : undefined;
    // Claude in Chrome use is remembered on the pane, whatever the state does.
    if (base && ev.event === 'PreToolUse' && ev.toolName?.startsWith(CHROME_PREFIX)) {
      base.chromeAt = ev.ts;
      if (ev.chromeTabId !== undefined) base.chromeTabId = ev.chromeTabId;
    }
    const chrome = base?.chromeAt !== undefined ? { chromeAt: base.chromeAt, ...(base.chromeTabId !== undefined ? { chromeTabId: base.chromeTabId } : {}) }
      : ev.event === 'PreToolUse' && ev.toolName?.startsWith(CHROME_PREFIX) ? { chromeAt: ev.ts, ...(ev.chromeTabId !== undefined ? { chromeTabId: ev.chromeTabId } : {}) } : {};
    let next: HookView | null = null;
    const set = (state: PaneState, extra: Partial<HookView> = {}) => {
      next = { state, at: ev.ts, lastEventAt: Math.max(ev.ts, base?.lastEventAt ?? 0), claudeSessionId: ev.claudeSessionId, ...chrome, ...(ev.provider ? { provider: ev.provider } : {}), ...extra };
    };
    switch (ev.event) {
      case 'SessionStart': set('idle'); break;
      case 'SessionEnd': set('dropped'); break;
      case 'UserPromptSubmit': set('working'); break;
      // Progress signals during one long turn (ROUND7 review 4): a tool starting or finishing
      // means Claude is working, and a PostToolUse after a permission prompt means it was answered.
      case 'PreToolUse':
      case 'PostToolUse':
        if (!base || base.state !== 'working') set('working');
        break;
      case 'Stop': {
        const donePath = donePathOf(ev.lastMessage);
        const tk = donePath ? null : takeoverKind(ev.lastMessage);
        if (tk) { set('needs_me', { reason: 'takeover', takeover: tk }); break; }
        if (ev.permissionMode === 'plan' && presentsPlan(ev.lastMessage)) set('needs_me', { reason: 'review' });
        else if (ev.permissionMode === 'plan' && !donePath) set('needs_me', { reason: 'question' });
        else if (!donePath && asksQuestion(ev.lastMessage)) set('needs_me', { reason: 'question' });
        else set('done', donePath ? { donePath } : {});
        break;
      }
      case 'Notification': {
        // A sign-in, CAPTCHA, code or "handle it manually" request (not Claude's own permission prompt).
        const tk = ev.notificationType === 'permission_prompt' ? null : takeoverKind(ev.message);
        if (tk) { set('needs_me', { reason: 'takeover', takeover: tk }); break; }
        switch (ev.notificationType) {
          case 'permission_prompt': {
            const tool = permissionTool(ev.message);
            set('needs_me', { reason: 'permission', ...(tool ? { tool } : {}) });
            break;
          }
          case 'elicitation_dialog':
          case 'elicitation_url_dialog':
          case 'agent_needs_input':
            set('needs_me', { reason: 'question' });
            break;
          case 'idle_prompt':
            // Back at the input prompt: a permission prompt was denied or Esc'd, or a turn ended.
            // Keeps done, a question, a review and dropped as they are.
            if (!base || base.state === 'working' || (base.state === 'needs_me' && base.reason === 'permission')) set('idle');
            break;
          default:
            break;
        }
        break;
      }
    }
    if (!next) {
      if (base) base.lastEventAt = Math.max(base.lastEventAt, ev.ts);
      return null;
    }
    const n = next as HookView;
    this.views.delete(ev.sessionId);
    this.views.set(ev.sessionId, n);
    while (this.views.size > this.maxPanes) this.views.delete(this.views.keys().next().value as string);
    const changed = !base || base.state !== n.state || base.reason !== n.reason || base.donePath !== n.donePath || base.tool !== n.tool || base.takeover !== n.takeover;
    return changed ? n : null;
  }

  /** Panes that left the tree are forgotten. */
  prune(live: Set<string>): void {
    for (const sid of [...this.views.keys()]) if (!live.has(sid)) this.views.delete(sid);
  }
}
