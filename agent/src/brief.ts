// The briefing (ROUND5): every Claude pane on the machine, what it needs, what it is doing and what
// it was asked to do, ordered waiting, working, done (last 12 h), idle. Also drives the hand-off
// ledger's state changes (active -> done or dropped) and the debounced `agent.brief` push.
//
// Screen text is untrusted: it only goes to the quarantined summarizer, and what comes back is the
// fixed-schema ScreenStatus (enums plus a checked noun phrase). `needs`, `doing` and the headline are
// built by code from those fields. Summaries are cached by a hash of the sanitized screen, so an idle
// pane costs no model call, and a changed pane gets at most one call per 30 s (plus a daily cap).
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CHROME_WINDOW_MS, donePathOf, type HookState, type NeedsReason, type PaneState, type TakeoverKind } from './hookstate.ts';
import { FINISHED_WINDOW_MS, sameGeneration, tabTitle, taskText, type HandoffEntry, type HandoffLedger } from './ledger.ts';
import { redactSecrets, sanitizeLabel, stripAnsi, stripControl } from './sanitize.ts';
import { ReadBudget, type ScreenCache } from './screencache.ts';
import type { ScreenStatus, Summarizer } from './summarizer.ts';
import { claudeStatus, displayPath, screenShowsDialog, sessionKind } from './tools.ts';
import type { ClaudeStatus, TerminalSession, TerminalTab, TerminalTree } from './types.ts';

export type BriefStatus = 'waiting' | 'working' | 'idle' | 'done' | 'gone';
export const BRIEF_ORDER: readonly BriefStatus[] = ['waiting', 'working', 'done', 'idle', 'gone'];

export interface BriefTask {
  text: string;
  from: 'yaplord' | 'unknown';
  at: number;
}

/** One item of the ROUND5 wire shape. `account` is added by the bridge. */
export interface BriefItem {
  tabId: string;
  sessionId: string;
  title: string;
  folder: string;
  account?: string;
  status: BriefStatus;
  /** Why it needs Lukáš (ROUND7 item 2), only with status "waiting". Optional on the wire, old phones ignore it. */
  reason?: NeedsReason;
  task: BriefTask | null;
  needs: string | null;
  doing: string | null;
  updatedAt: number;
  /** The checked result file a finished hand-off pointed to (DONE: <path>). Local, the bridge never sends it. */
  evidence?: string;
}

/** The fixed status set on the wire: needs_me is "waiting", dropped is "gone". */
export function wireStatus(s: PaneState): BriefStatus {
  return s === 'needs_me' ? 'waiting' : s === 'dropped' ? 'gone' : s;
}

/** A pane changed to needs-me or done (for speech and silent context). Code-built fields only. */
export interface BriefTransition {
  sessionId: string;
  tabId: string;
  /** Short spoken name: folder, else title. */
  name: string;
  status: 'waiting' | 'done';
  reason?: NeedsReason;
  /** The active or just finished hand-off of this pane, if any. */
  handoff?: { id: string; title: string };
  evidence?: string;
  /** reason "takeover": what the browser needs (the takeover offer's reason). */
  takeover?: TakeoverKind;
  /**
   * reason "takeover" only: set when a Claude in Chrome tool ran in this pane within
   * CHROME_WINDOW_MS, with the tab it named when known. Without it no offer is made.
   */
  chrome?: { tabId?: number };
}

const TAKEOVER_NEEDS: Record<TakeoverKind, string> = {
  sign_in: 'You to sign in in the browser', captcha: 'You to solve a CAPTCHA in the browser',
  two_factor: 'A verification code in the browser', other: 'You to take over the browser',
};

export interface Briefing {
  generatedAt: number;
  headline: string;
  items: BriefItem[];
}

export const DONE_WINDOW_MS = FINISHED_WINDOW_MS;
/** A pane's generation is asked again after this (cheap: one variable read). */
const GEN_MAX_AGE_MS = 30_000;
export const MIN_READ_GAP_MS = 30_000;
export const PUSH_DEBOUNCE_MS = 2000;
/** brief_me waits at most this long for summaries (ROUND8 item 1). */
export const VOICE_WAIT_MS = 500;
export const MAX_ITEMS = 50;
const HEADLINE_MAX = 300;
/** Consecutive misses (tab gone, Claude gone) before a hand-off is judged. One flaky read is not enough. */
const MISSES = 3;
/** A hook event this fresh wins over a live status that disagrees (the status poll lags). */
export const HOOK_GRACE_MS = 5000;
/** Progress check interval for a working hand-off. Two checks without progress = stalled. */
export const STALL_CHECK_MS = 5 * 60_000;
export const STALL_CHECKS = 2;
/** Screen hashes remembered per hand-off to tell a loop (A, B, A) from progress. */
const HASH_MEMORY = 4;
/** Claude Code's working footer, near the bottom of the screen. */
const LIVE_SPINNER_RE = /\besc to interrupt\b/i;
/** A spawned worker that never shows a verified Claude within this is dropped. */
const START_TIMEOUT_MS = 10 * 60_000;
/** The DONE marker is looked for at most this often per hand-off. */
const DONE_CHECK_GAP_MS = 6000;
/** A DONE in the first seconds after a hand-off is an old one still on screen, never the answer. */
export const DONE_GRACE_MS = 4000;

/**
 * Claude's own "DONE plus one line" at the start of an output line, not the brief echoed in the
 * prompt (which says "say DONE plus one line"). Untrusted like any screen text: it only ends a hand-off.
 */
const DONE_RE = /^\s*(?:[⏺●•*]\s*)?DONE\b(?:\s*[:.!\-–]|\s*$)/;
const norm = (r: string) => r.replace(/\s+/g, ' ').trim();
/** Rows of the echoed brief itself ("say DONE plus one line", "DONE: <absolute path of ...>"), never an answer. */
const ECHO_RE = /plus one line|absolute path of|DONE:\s*(<|$)/i;

/** The DONE rows of a screen, normalized (the snapshot taken when a hand-off is recorded). */
export function doneRows(screen: string): string[] {
  return stripControl(stripAnsi(screen), { keepNewlines: true }).split('\n').filter((r) => !ECHO_RE.test(r) && DONE_RE.test(r)).map(norm);
}

/**
 * True when Claude answered DONE to THIS hand-off: when the brief's first words are on screen, any
 * DONE row below their last echo counts. When the echo has scrolled off, rows that were already
 * there when the hand-off was recorded (`before`) never count, so an old DONE in a reused pane is ignored.
 */
export function screenSaysDone(screen: string, o: { anchor?: string; before?: readonly string[] } = {}): boolean {
  let rows = stripControl(stripAnsi(screen), { keepNewlines: true }).split('\n').slice(-60);
  const anchor = o.anchor ? norm(o.anchor).slice(0, 24) : '';
  let anchored = false;
  if (anchor.length >= 8) {
    let at = -1;
    rows.forEach((r, i) => { if (norm(r).includes(anchor)) at = i; });
    if (at >= 0) {
      rows = rows.slice(at + 1);
      anchored = true;
    }
  }
  // Below the echoed brief every DONE is new, even one worded like the last. The snapshot only
  // filters when the echo has scrolled off.
  const seen = new Set(anchored ? [] : (o.before ?? []));
  return rows.some((r) => !ECHO_RE.test(r) && DONE_RE.test(r) && !seen.has(norm(r)));
}

/** The path of the last `DONE: <path>` row on a screen, or undefined. */
export function lastDonePath(screen: string): string | undefined {
  const rows = stripControl(stripAnsi(screen), { keepNewlines: true }).split('\n').filter((r) => !ECHO_RE.test(r) && DONE_RE.test(r));
  return donePathOf(rows[rows.length - 1]?.replace(/^\s*(?:[⏺●•*]\s*)?/, ' '));
}

/** Hash of the sanitized screen with digits and spinner glyphs folded, so a ticking timer is no change. */
export function screenHash(screen: string): string {
  const clean = stripControl(stripAnsi(screen), { keepNewlines: true })
    .replace(/\d+/g, '0')
    .replace(/[✳✶✻✽✢·⏺●◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(clean).digest('hex');
}

/** Hook-fed needs text (ROUND7): from the reason and a checked tool name. Null = use the reader. */
export function hookNeedsText(reason: NeedsReason | undefined, tool?: string, stalledMin = 10, takeover?: TakeoverKind): string | null {
  if (reason === 'takeover') return TAKEOVER_NEEDS[takeover ?? 'other'];
  if (reason === 'permission') return tool ? `Permission to use ${tool}` : null;
  if (reason === 'question') return 'An answer';
  if (reason === 'review') return 'A review of the plan';
  if (reason === 'stalled') return `A check, no progress for ${stalledMin} minutes`;
  return null;
}

function hookNeedsPhrase(reason: NeedsReason | undefined, tool?: string): string | null {
  if (reason === 'takeover') return 'needs you in the browser';
  if (reason === 'permission') return tool ? `wants permission to use ${tool}` : null;
  if (reason === 'question') return 'asks a question';
  if (reason === 'review') return 'has a plan for you to review';
  if (reason === 'stalled') return 'seems stuck';
  return null;
}

/** Code-built from the reader's enums and checked subject. Without a fresh reading: generic, from the dialog check. */
export function needsText(st: ScreenStatus | null, dialog = false): string {
  if (!st && dialog) return 'Approval for an action';
  const s = st?.subject;
  if (st?.reason === 'waiting_for_approval' || st?.state === 'claude_awaiting_approval') return s ? `Approval for ${s}` : 'Approval for an action';
  if (st?.reason === 'waiting_for_input' || st?.state === 'waiting_input') return s ? `An answer about ${s}` : 'An answer';
  return 'Your answer in the terminal';
}

function needsPhrase(st: ScreenStatus | null, dialog = false): string {
  if (!st && dialog) return 'wants an approval';
  const s = st?.subject;
  if (st?.reason === 'waiting_for_approval' || st?.state === 'claude_awaiting_approval') return s ? `wants approval for ${s}` : 'wants an approval';
  if (st?.reason === 'waiting_for_input' || st?.state === 'waiting_input') return s ? `asks about ${s}` : 'asks a question';
  return 'is waiting';
}

export function doingText(status: BriefStatus, st: ScreenStatus | null, evidence?: string): string | null {
  if (status === 'done' && evidence) return 'Finished, the result file is ready';
  if (status === 'working') return st?.state === 'claude_working' && st.subject ? `Working on ${st.subject}` : 'Working';
  if ((status === 'done' || status === 'idle') && st && st.state !== 'unknown' && st.state !== 'claude_working') return st.summary;
  return null;
}

/** Short spoken name of an item: the folder's last part, else the title. */
export function itemName(i: Pick<BriefItem, 'folder' | 'title'>): string {
  return folderName(i.folder) || sanitizeLabel(i.title || 'a Claude', 30);
}

/** Last part of a folder path, "" for none or home. */
function folderName(folder: string): string {
  const base = folder ? path.basename(folder.replace(/^…/, '')) : '';
  return base && base !== '~' ? sanitizeLabel(base, 30) : '';
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** One spoken sentence or two, code-built. */
export function headline(items: BriefItem[], phrases: Map<string, string> = new Map()): string {
  const by = (s: BriefStatus) => items.filter((i) => i.status === s);
  const waiting = by('waiting');
  const working = by('working');
  const done = by('done');
  const names = (list: BriefItem[]) => {
    const shown = list.slice(0, 3).map(itemName);
    return shown.join(', ') + (list.length > 3 ? ` and ${list.length - 3} more` : '');
  };
  let out: string;
  if (waiting.length) {
    const n = waiting.length;
    const parts = waiting.slice(0, 3).map((i) => `${itemName(i)} ${phrases.get(i.sessionId) ?? 'is waiting'}`);
    out = `${n} ${plural(n, 'Claude needs', 'Claudes need')} you: ${parts.join(', ')}${n > 3 ? ` and ${n - 3} more` : ''}.`;
    const rest = [working.length ? `${working.length} working` : '', done.length ? `${done.length} finished` : ''].filter(Boolean);
    if (rest.length) out += ` ${rest.join(', ')}.`;
  } else if (working.length) {
    out = `${working.length} working: ${names(working)}.`;
    if (done.length) out += ` ${done.length} finished: ${names(done)}.`;
  } else if (done.length) {
    out = `${done.length} finished: ${names(done)}. Nothing needs you.`;
  } else if (items.some((i) => i.status === 'idle')) {
    const n = by('idle').length;
    out = `${n === 1 ? 'One Claude is' : `All ${n} Claudes are`} idle. Nothing needs you.`;
  } else {
    out = 'No Claude sessions are open.';
  }
  return sanitizeLabel(out, HEADLINE_MAX);
}

const lowerFirst = (x: string) => (x ? x[0].toLowerCase() + x.slice(1) : x);

/** "next" of a spoken item: what Lukáš would do now. Code-built from the status and reason. */
export function nextStep(i: Pick<BriefItem, 'status' | 'reason' | 'evidence'>): string {
  if (i.status === 'waiting') {
    if (i.reason === 'question') return 'reply in that tab';
    if (i.reason === 'review') return 'review the plan in that tab';
    if (i.reason === 'stalled') return 'look at that tab';
    if (i.reason === 'takeover') return 'take over the browser from the phone';
    return 'answer the prompt in that tab';
  }
  if (i.status === 'done') return i.evidence ? 'read the result file' : 'check what it did';
  if (i.status === 'working') return 'nothing for you yet';
  return 'nothing';
}

/** One spoken item in the shape "name: doing, needs, next" (Hwang et al.: short, one idea per item). */
export function spokenItem(i: BriefItem): string {
  const doing = i.status === 'waiting'
    ? (i.reason === 'stalled' ? 'working without visible progress' : 'waiting')
    : i.doing ? lowerFirst(i.doing) : i.status === 'gone' ? 'closed' : i.status === 'done' ? 'finished' : i.status;
  const needs = i.needs ? lowerFirst(i.needs) : 'nothing';
  // An idle pane needs nothing and has no next step: "x: idle, needs nothing, next nothing." was
  // spoken once per idle pane after "every Claude is idle" (live QA 2026-11-23). Just its state.
  if (i.status === 'idle' && !i.needs) return sanitizeLabel(`${itemName(i)}: ${doing.replace(/[.\s]+$/, '')}.`, 200);
  return sanitizeLabel(`${itemName(i)}: ${doing.replace(/[.\s]+$/, '')}, needs ${needs.replace(/[.\s]+$/, '')}, next ${nextStep(i)}.`, 200);
}

export const SPOKEN_ITEMS = 3;

/**
 * Listening-shaped briefing (ROUND7 item 5, after Hwang et al. DIS 2023: summarize, signpost,
 * split): a one-line count first, then at most 3 items needs-me first, then "Want more?" when
 * more are left. `from` pages through the rest. Idle panes are spoken only when nothing else is.
 */
export function spokenBriefing(b: Briefing, from = 0): { spoken: string[]; more: number; next: number } {
  const active = b.items.filter((i) => i.status !== 'idle' && i.status !== 'gone');
  const list = active.length ? active : b.items;
  const start = Math.max(0, Math.floor(from) || 0);
  const page = list.slice(start, start + SPOKEN_ITEMS);
  const more = Math.max(0, list.length - start - page.length);
  const n = (s: BriefStatus) => b.items.filter((i) => i.status === s).length;
  const counts = [
    n('waiting') ? `${n('waiting')} ${n('waiting') === 1 ? 'needs' : 'need'} you` : '',
    n('working') ? `${n('working')} working` : '',
    n('done') ? `${n('done')} finished` : '',
  ].filter(Boolean);
  const spoken: string[] = [];
  if (start === 0) spoken.push(counts.length ? `${counts.join(', ')}.` : b.items.length ? 'Nothing needs you, every Claude is idle.' : 'No Claude sessions are open.');
  spoken.push(...page.map(spokenItem));
  if (more > 0) spoken.push('Want more?');
  return { spoken, more, next: start + page.length };
}

export function sortItems(items: BriefItem[]): BriefItem[] {
  return [...items].sort((a, b) => BRIEF_ORDER.indexOf(a.status) - BRIEF_ORDER.indexOf(b.status) || b.updatedAt - a.updatedAt);
}


export interface BrieferOptions {
  terminals: { listTree(): Promise<TerminalTree>; readScreenText(sessionId: string, lines: number): Promise<string>; paneGeneration?(sessionId: string): Promise<string | null> };
  summarize: Summarizer;
  ledger?: HandoffLedger | null;
  /** Hook-fed pane state (ROUND7). Wins over the screen when present. */
  hooks?: HookState | null;
  /** A pane turned needs-me or done. Not called for the first sighting of a pane. */
  onTransition?: (t: BriefTransition) => void;
  /** Progress check interval for working hand-offs (tests). */
  stallCheckMs?: number;
  /** Background summaries: written after each read, and the voice path falls back to them (`get` optional). */
  cache?: Pick<ScreenCache, 'put'> & Partial<Pick<ScreenCache, 'get'>>;
  /** Push target. Called with a fresh briefing after a debounced state change. */
  onBrief?: (b: Briefing) => void;
  /** False = nobody listens: no push is built (and no model call made for one). */
  wantPush?: () => boolean;
  pollMs?: number;
  debounceMs?: number;
  minReadGapMs?: number;
  maxReadsPerDay?: number;
  /** Shared daily read budget (with the screen cache). Default: a private one of maxReadsPerDay. */
  budget?: ReadBudget;
  /** How long a build waits for summaries before it answers with what it has. */
  waitMs?: number;
  /** The same for the voice path (brief_me). Default VOICE_WAIT_MS, never more than waitMs. */
  voiceWaitMs?: number;
  /** Pushes may start model calls only this long after markActive() or a requested brief. */
  activeWindowMs?: number;
  screenLines?: number;
  now?: () => number;
  log?: (line: string) => void;
}

interface Summary {
  /** Hash of the screen `status` describes. A status is used only while the screen still has this hash. */
  hash: string;
  status: ScreenStatus | null;
  /** ms of the last model call for this pane. */
  readAt: number;
  pending: Promise<void> | null;
  /** Hash of the screen the pending read is for. */
  pendingHash: string | null;
  /** Hash of the last screen a read was attempted for, usable or not: never read the same screen twice. */
  attemptHash: string | null;
}

interface Pane {
  status: BriefStatus;
  reason?: NeedsReason;
  claude: ClaudeStatus;
  since: number;
  firstSeen: number;
}

interface Watch {
  seenWorking: boolean;
  wasVerified: boolean;
  misses: number;
  doneCheckAt: number;
  /** DONE rows already on screen when the hand-off was recorded. */
  before?: string[];
  /** Progress ledger (ROUND7 item 3). */
  progress?: Progress;
}

/** Magentic-One style progress ledger of one working hand-off: cheap signals first, a reader call only when ambiguous. */
interface Progress {
  checkAt: number;
  hashes: string[];
  eventAt: number;
  stalls: number;
  stalledSince: number | null;
}

/**
 * One progress verdict from cheap signals. `ambiguous` = the screen went back to a recent state
 * (A, B, A): a loop or real work, only a reader can tell.
 */
export function progressVerdict(p: { hashes: readonly string[]; eventAt: number; checkAt: number }, hash: string, lastEventAt: number): 'progress' | 'none' | 'ambiguous' {
  if (lastEventAt > p.eventAt) return 'progress';
  const last = p.hashes[p.hashes.length - 1];
  if (last === undefined) return 'progress';
  if (hash === last) return 'none';
  return p.hashes.includes(hash) ? 'ambiguous' : 'progress';
}

/**
 * A `DONE: <path>` result file counts only when it is a regular file (symlinks followed) inside the
 * spawned worker's own private prompt folder (outDir). Never /tmp, the pane's folder or any other
 * path: hook and screen text are untrusted, and a send into an existing Claude has no such folder.
 */
export function checkEvidence(raw: string | undefined, e: Pick<HandoffEntry, 'via' | 'outDir'>, _paneCwd?: string): string | undefined {
  if (!raw || e.via !== 'spawn' || !e.outDir) return undefined;
  const p = raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : raw;
  if (!path.isAbsolute(p) || p.length > 400) return undefined;
  let real: string;
  try {
    real = fs.realpathSync.native(p);
    if (!fs.statSync(real).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const inside = (dir: string | undefined) => {
    if (!dir) return false;
    try {
      const d = fs.realpathSync.native(dir);
      return real.startsWith(d + path.sep);
    } catch {
      return false;
    }
  };
  return inside(e.outDir) ? real : undefined;
}

interface Live {
  tab: TerminalTab;
  session: TerminalSession;
}

export class Briefer {
  private readonly o: BrieferOptions;
  private readonly now: () => number;
  private summaries = new Map<string, Summary>();
  private panes = new Map<string, Pane>();
  private watches = new Map<string, Watch>();
  private gens = new Map<string, { gen: string | null; at: number }>();
  private readonly budget: ReadBudget;
  private lastSig: string | null = null;
  private pushTimer: NodeJS.Timeout | null = null;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;
  private activeAt = Number.NEGATIVE_INFINITY;
  /** Model calls made (tests and logs). */
  reads = 0;

  constructor(o: BrieferOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.budget = o.budget ?? new ReadBudget(o.maxReadsPerDay ?? 300, this.now);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.o.pollMs ?? 2000);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    this.timer = null;
    this.pushTimer = null;
  }

  markActive(): void {
    this.activeAt = this.now();
  }

  get active(): boolean {
    return this.now() - this.activeAt < (this.o.activeWindowMs ?? 15 * 60_000);
  }

  /**
   * A hand-off was just recorded: snapshot the DONE rows already on its screen (so an old DONE in a
   * reused pane never ends it), then poll at once so the push goes out without waiting.
   */
  changed(entry?: Pick<HandoffEntry, 'id' | 'sessionId'> & { gen?: string }): void {
    void (async () => {
      if (entry) {
        // The entry's generation was read at record time: newer than any cached one.
        if (entry.gen) this.gens.set(entry.sessionId, { gen: entry.gen, at: this.now() });
        const screen = await this.o.terminals.readScreenText(entry.sessionId, this.o.screenLines ?? 60).catch(() => '');
        const w = this.watches.get(entry.id) ?? { seenWorking: false, wasVerified: false, misses: 0, doneCheckAt: 0 };
        w.before = doneRows(screen);
        this.watches.set(entry.id, w);
      }
      await this.tick();
    })().catch(() => {});
  }

  /** One poll: ledger state changes and push scheduling. Public for tests. */
  async tick(): Promise<void> {
    if (this.stopped || this.ticking) return;
    // Nothing to watch and nobody listening: no tree read at all.
    // A hook-fed needs-me (a takeover offer, an announcement) is judged even when no phone listens.
    if (this.o.wantPush?.() === false && !this.o.ledger?.active().length && !this.o.hooks?.anyNeedsMe()) return;
    this.ticking = true;
    try {
      let tree: TerminalTree;
      try {
        tree = await this.o.terminals.listTree();
      } catch (err) {
        this.o.log?.(`brief: tree failed: ${(err as Error).message}`);
        return;
      }
      // iTerm2 not connected yet (empty tree right after a restart): judge nothing.
      if (!tree.tabs.length) return;
      const live = this.claudePanes(tree);
      await this.refreshGens(tree);
      await this.updateLedger(tree, live);
      this.updatePanes(live);
      const sig = this.signature(live);
      if (this.lastSig !== null && sig !== this.lastSig) this.schedulePush();
      this.lastSig = sig;
    } finally {
      this.ticking = false;
    }
  }

  /**
   * The briefing now. Requested by a client or brief_me: model calls allowed (bounded).
   * `voice` (brief_me, ROUND8 item 1): answer from hook state and cached summaries within
   * VOICE_WAIT_MS, and start a reader only on an already warm process, never a cold one.
   */
  async brief(o: { voice?: boolean } = {}): Promise<Briefing> {
    this.markActive();
    return this.build(true, true, o.voice === true);
  }

  private schedulePush(): void {
    if (this.pushTimer || this.stopped) return;
    // A fixed window from the first change: changes inside it ride along, a busy machine still pushes.
    this.pushTimer = setTimeout(() => {
      this.pushTimer = null;
      if (this.stopped || this.o.wantPush?.() === false || !this.o.onBrief) return;
      void this.build(this.active).then((b) => {
        if (!this.stopped) this.o.onBrief?.(b);
      }, (err) => this.o.log?.(`brief: push build failed: ${(err as Error).message}`));
    }, this.o.debounceMs ?? PUSH_DEBOUNCE_MS);
    this.pushTimer.unref?.();
  }

  /** Generation of every session in the tree, asked at most every 30 s per session. Forgotten when a session leaves the tree. */
  private async refreshGens(tree: TerminalTree): Promise<void> {
    const fn = this.o.terminals.paneGeneration?.bind(this.o.terminals);
    const ids = new Set(tree.tabs.flatMap((tab) => tab.sessions.map((x) => x.id)));
    for (const sid of [...this.gens.keys()]) if (!ids.has(sid)) this.gens.delete(sid);
    if (!fn) return;
    const t = this.now();
    await Promise.all([...ids].filter((sid) => {
      const g = this.gens.get(sid);
      return !g || t - g.at >= GEN_MAX_AGE_MS;
    }).map(async (sid) => {
      this.gens.set(sid, { gen: await fn(sid).catch(() => null), at: t });
    }));
  }

  private gen(sid: string): string | null {
    return this.gens.get(sid)?.gen ?? null;
  }

  /** Reads the generation now (bypassing the 30 s cache) and stores it. */
  private async freshGen(sid: string): Promise<string | null> {
    const fn = this.o.terminals.paneGeneration?.bind(this.o.terminals);
    if (!fn) return null;
    const gen = await fn(sid).catch(() => null);
    this.gens.set(sid, { gen, at: this.now() });
    return gen;
  }

  private claudePanes(tree: TerminalTree): Map<string, Live> {
    const out = new Map<string, Live>();
    for (const tab of tree.tabs) for (const s of tab.sessions) if (sessionKind(s) === 'claude') out.set(s.id, { tab, session: s });
    return out;
  }

  private sessionIn(tree: TerminalTree, sid: string): TerminalSession | undefined {
    for (const t of tree.tabs) for (const s of t.sessions) if (s.id === sid) return s;
    return undefined;
  }

  private async updateLedger(tree: TerminalTree, live: Map<string, Live>): Promise<void> {
    const ledger = this.o.ledger;
    if (!ledger) return;
    const t = this.now();
    const activeIds = new Set<string>();
    for (const e of ledger.active()) {
      activeIds.add(e.id);
      const w = this.watches.get(e.id) ?? { seenWorking: false, wasVerified: false, misses: 0, doneCheckAt: 0 };
      this.watches.set(e.id, w);
      const pane = live.get(e.sessionId);
      // The session id now belongs to another pane (tmux restarted): the hand-off's pane is gone.
      // The cached generation can be up to 30 s old, so it is read again before anything is dropped.
      if (!sameGeneration(e.gen, this.gen(e.sessionId)) && !sameGeneration(e.gen, await this.freshGen(e.sessionId))) {
        this.finish(e, 'dropped');
        continue;
      }
      if (!this.sessionIn(tree, e.sessionId)) {
        if (++w.misses >= MISSES) this.finish(e, 'dropped');
        continue;
      }
      if (!pane) {
        // The tab is there but no verified Claude runs in it: not started yet, or Claude exited.
        if (w.wasVerified) {
          if (++w.misses >= MISSES) this.finish(e, w.seenWorking ? 'done' : 'dropped');
        } else if (t - e.at > START_TIMEOUT_MS) this.finish(e, 'dropped');
        continue;
      }
      w.misses = 0;
      w.wasVerified = true;
      const cs = claudeStatus(pane.session);
      // Hook events first (ROUND7): only ones newer than the hand-off count for it.
      const h = this.o.hooks?.get(e.sessionId);
      if (h && h.at > e.at) {
        if (h.state === 'working') w.seenWorking = true;
        if (h.state === 'done') { this.finish(e, 'done', checkEvidence(h.donePath, e, pane.session.cwd)); continue; }
        if (h.state === 'dropped') { this.finish(e, w.seenWorking ? 'done' : 'dropped'); continue; }
      }
      if (cs === 'working' || (h && h.at > e.at && h.state === 'working' && t - h.at < HOOK_GRACE_MS)) {
        w.seenWorking = true;
        await this.checkProgress(e, w, h?.lastEventAt ?? 0, pane);
        continue;
      }
      w.progress = undefined;
      if (cs === 'waiting') continue;
      if (h && h.at > e.at && h.state === 'needs_me') continue;
      if (w.seenWorking) { this.finish(e, 'done', await this.screenEvidence(e, w)); continue; }
      // Idle and never seen working (a quick task between two polls): done only when Claude said DONE
      // to this hand-off, not in its first seconds, below the echoed brief, and not an old DONE row.
      if (t - e.at >= DONE_GRACE_MS && t - w.doneCheckAt >= DONE_CHECK_GAP_MS) {
        w.doneCheckAt = t;
        const screen = await this.o.terminals.readScreenText(e.sessionId, this.o.screenLines ?? 60).catch(() => '');
        if (screenSaysDone(screen, { anchor: e.brief.split('\n')[0], before: w.before })) this.finish(e, 'done', checkEvidence(lastDonePath(screen), e, pane.session.cwd));
      }
    }
    for (const id of this.watches.keys()) if (!activeIds.has(id)) this.watches.delete(id);
  }

  private finish(e: HandoffEntry, state: 'done' | 'dropped', evidence?: string): void {
    this.o.ledger?.setState(e.id, state, evidence ? { evidence } : {});
    this.watches.delete(e.id);
  }

  /** The result file from the screen of a pane that just went idle after work, if any. No model call. */
  private async screenEvidence(e: HandoffEntry, w: Watch): Promise<string | undefined> {
    const screen = await this.o.terminals.readScreenText(e.sessionId, this.o.screenLines ?? 60).catch(() => '');
    if (!screenSaysDone(screen, { anchor: e.brief.split('\n')[0], before: w.before })) return undefined;
    const tree = await this.o.terminals.listTree().catch(() => null);
    const cwd = tree ? this.sessionIn(tree, e.sessionId)?.cwd : undefined;
    return checkEvidence(lastDonePath(screen), e, cwd);
  }

  /**
   * Progress ledger (ROUND7 item 3): every stallCheckMs while a hand-off claims to be working,
   * answer "progressing?" from hook events and the screen hash. Only a loop-shaped screen (back to
   * a recent state) asks the reader, within the shared daily budget. STALL_CHECKS checks without
   * progress mark it stalled, any progress clears it.
   */
  private async checkProgress(e: HandoffEntry, w: Watch, lastEventAt: number, l: Live): Promise<void> {
    const t = this.now();
    const every = this.o.stallCheckMs ?? STALL_CHECK_MS;
    if (!w.progress) {
      w.progress = { checkAt: t, hashes: [], eventAt: lastEventAt, stalls: 0, stalledSince: null };
      const screen = await this.o.terminals.readScreenText(e.sessionId, this.o.screenLines ?? 60).catch(() => null);
      if (screen !== null) w.progress.hashes.push(screenHash(screen));
      return;
    }
    const p = w.progress;
    if (t - p.checkAt < every) return;
    p.checkAt = t;
    const screen = await this.o.terminals.readScreenText(e.sessionId, this.o.screenLines ?? 60).catch(() => null);
    if (screen === null) return; // unreadable: no verdict
    const hash = screenHash(screen);
    let verdict = progressVerdict(p, hash, lastEventAt);
    // A live "esc to interrupt" spinner is Claude Code working inside one long tool call (a build,
    // a test run) that fires no hook: progress, not a stall (ROUND7 review 4).
    if (verdict !== 'progress' && LIVE_SPINNER_RE.test(stripControl(stripAnsi(screen), { keepNewlines: true }).split('\n').slice(-8).join('\n'))) verdict = 'progress';
    if (verdict === 'ambiguous') {
      verdict = 'none';
      if (this.budget.take()) {
        this.reads++;
        try {
          const st = await this.o.summarize(screen, { title: l.tab.title, job: l.session.job ?? undefined });
          if (st.state === 'claude_working') verdict = 'progress';
        } catch (err) {
          this.o.log?.(`brief: progress read failed: ${(err as Error).message}`);
        }
      }
    }
    p.eventAt = Math.max(p.eventAt, lastEventAt);
    p.hashes = [...p.hashes, hash].slice(-HASH_MEMORY);
    if (verdict === 'progress') {
      p.stalls = 0;
      p.stalledSince = null;
    } else if (++p.stalls >= STALL_CHECKS && p.stalledSince === null) {
      p.stalledSince = t;
      this.o.log?.(`brief: hand-off ${e.id} stalled`);
    }
  }

  /** Minutes without progress of the pane's stalled hand-off, or null when it is not stalled. */
  private stalledMinutes(sid: string): number | null {
    const e = this.o.ledger?.activeForSession(sid, this.gen(sid));
    const p = e ? this.watches.get(e.id)?.progress : undefined;
    if (!p || p.stalledSince === null) return null;
    const every = this.o.stallCheckMs ?? STALL_CHECK_MS;
    return Math.max(1, Math.round((STALL_CHECKS * every + (this.now() - p.stalledSince)) / 60_000));
  }

  /**
   * The pane's status and reason. Hook events first (ROUND7 item 2), then the live Claude status and
   * the screen dialog check, then the ledger. A stalled hand-off turns working into needs-me.
   */
  private statusOf(l: Live, screenDialog = false): { status: BriefStatus; reason?: NeedsReason } {
    const sid = l.session.id;
    const cs = claudeStatus(l.session);
    const t = this.now();
    const stalled = () => (this.stalledMinutes(sid) !== null ? { status: 'waiting' as const, reason: 'stalled' as const } : { status: 'working' as const });
    const dialog = cs === 'waiting' || (cs !== 'working' && screenDialog);
    const h = this.o.hooks?.get(sid);
    if (h && h.state !== 'dropped') {
      const fresh = t - h.at < HOOK_GRACE_MS;
      let state: PaneState = h.state;
      let reason = h.reason;
      // The status poll moved on after the event (answered on the Mac, or a new prompt typed there).
      if (!fresh && cs === 'working' && state !== 'working') { state = 'working'; reason = undefined; }
      // A permission prompt that is no longer on screen (denied, Esc'd, answered on the Mac): the
      // live status is known and not waiting, and no dialog shows (ROUND7 review 1).
      if (!fresh && state === 'needs_me' && reason === 'permission' && cs !== null && cs !== 'waiting' && !dialog) { state = 'idle'; reason = undefined; }
      if (state !== 'needs_me' && dialog && !(fresh && state === 'working')) { state = 'needs_me'; reason = 'permission'; }
      if (state === 'done' && t - h.at >= DONE_WINDOW_MS) state = 'idle';
      if (state === 'idle') {
        const e = this.o.ledger?.latestForSession(sid, this.gen(sid));
        if (e?.state === 'done' && t - e.updatedAt < DONE_WINDOW_MS) state = 'done';
      }
      if (state === 'working') return stalled();
      return state === 'needs_me' ? { status: 'waiting', reason: reason ?? 'permission' } : { status: wireStatus(state) };
    }
    if (dialog) return { status: 'waiting', reason: 'permission' };
    if (cs === 'working') return stalled();
    const e = this.o.ledger?.latestForSession(sid, this.gen(sid));
    if (e?.state === 'done' && t - e.updatedAt < DONE_WINDOW_MS) return { status: 'done' };
    const p = this.panes.get(sid);
    if (cs === 'done' && (!p || p.claude !== 'done' || t - p.since < DONE_WINDOW_MS)) return { status: 'done' };
    return { status: 'idle' };
  }

  private updatePanes(live: Map<string, Live>): void {
    const t = this.now();
    for (const [sid, l] of live) {
      const { status, reason } = this.statusOf(l);
      const cs = claudeStatus(l.session);
      const p = this.panes.get(sid);
      if (!p) {
        this.panes.set(sid, { status, reason, claude: cs, since: t, firstSeen: t });
        // A first sighting is no transition (a bridge start would announce everything), unless a
        // fresh hook event put it there: then it really just happened.
        const hv = this.o.hooks?.get(sid);
        if (status === 'waiting' && hv && hv.state === 'needs_me' && t - hv.at < 30_000) this.transition(l, status, reason);
      }
      else if (p.status !== status || p.reason !== reason || p.claude !== cs) {
        const moved = p.status !== status || p.reason !== reason;
        Object.assign(p, { status, reason, claude: cs, since: t });
        if (moved && (status === 'waiting' || status === 'done')) this.transition(l, status, reason);
      }
    }
    for (const sid of [...this.panes.keys()]) if (!live.has(sid)) this.panes.delete(sid);
    for (const sid of [...this.summaries.keys()]) if (!live.has(sid)) this.summaries.delete(sid);
    this.o.hooks?.prune(new Set(live.keys()));
  }

  /** The pane used Claude in Chrome recently: the tab it drives (when named), else null. */
  private chromeBinding(sid: string): { tabId?: number } | null {
    const hv = this.o.hooks?.get(sid);
    if (!hv?.chromeAt || this.now() - hv.chromeAt > CHROME_WINDOW_MS) return null;
    return hv.chromeTabId !== undefined ? { tabId: hv.chromeTabId } : {};
  }

  private transition(l: Live, status: 'waiting' | 'done', reason?: NeedsReason): void {
    if (!this.o.onTransition) return;
    const sid = l.session.id;
    const e = this.o.ledger?.latestForSession(sid, this.gen(sid));
    const name = folderName(displayPath(l.session.cwd) ?? '') || (e ? sanitizeLabel(e.title, 40) : '') || 'a Claude';
    try {
      this.o.onTransition({
        sessionId: sid, tabId: l.tab.id, name, status,
        ...(status === 'waiting' && reason ? { reason } : {}),
        ...(e ? { handoff: { id: e.id, title: e.title } } : {}),
        ...(status === 'done' && e?.evidence ? { evidence: e.evidence } : {}),
        ...(status === 'waiting' && reason === 'takeover' ? { takeover: this.o.hooks?.get(sid)?.takeover ?? 'other' } : {}),
        ...(status === 'waiting' && reason === 'takeover' && this.chromeBinding(sid) ? { chrome: this.chromeBinding(sid)! } : {}),
      });
    } catch (err) {
      this.o.log?.(`brief: transition handler failed: ${(err as Error).message}`);
    }
  }

  private signature(live: Map<string, Live>): string {
    const panes = [...live.keys()].sort().map((sid) => `${sid}=${this.panes.get(sid)?.status}:${this.panes.get(sid)?.reason ?? ''}`);
    const ledger = (this.o.ledger?.list(50) ?? []).map((e) => `${e.id}=${e.state}`).sort();
    return [...panes, '|', ...ledger].join(',');
  }

  /**
   * Starts a reader call for a changed screen when allowed (one per pane per 30 s, the shared daily
   * budget). Returns the pending read, or null. The status is stored with the hash it was read for.
   */
  private refresh(l: Live, screen: string, allowModel: boolean, warmOnly = false): Promise<void> | null {
    const sid = l.session.id;
    const hash = screenHash(screen);
    const s = this.summaries.get(sid) ?? { hash: '', status: null, readAt: Number.NEGATIVE_INFINITY, pending: null, pendingHash: null, attemptHash: null };
    this.summaries.set(sid, s);
    if (s.status && s.hash === hash) return null;
    if (s.pending) return s.pendingHash === hash ? s.pending : null;
    // Already tried this exact screen (an unknown or failed reading): wait for it to change.
    if (s.attemptHash === hash) return null;
    if (!allowModel || this.now() - s.readAt < (this.o.minReadGapMs ?? MIN_READ_GAP_MS)) return null;
    // Voice path: no cold reader process. Not an attempt, so a later build may still read this screen.
    if (warmOnly && this.o.summarize.warmReady && this.o.summarize.warmReady() < 1) return null;
    if (!this.budget.take()) return null;
    const cs = claudeStatus(l.session);
    s.readAt = this.now();
    s.pendingHash = hash;
    s.attemptHash = hash;
    this.reads++;
    s.pending = (async () => {
      try {
        const st = await this.o.summarize(screen, { title: l.tab.title, job: l.session.job ?? undefined });
        // Only a usable reading replaces the old one, and it is valid for exactly this screen.
        if (st.state !== 'unknown') {
          s.status = st;
          s.hash = hash;
          this.o.cache?.put(sid, cs, st);
        }
      } catch (err) {
        this.o.log?.(`brief: summary failed: ${(err as Error).message}`);
      } finally {
        s.pending = null;
        s.pendingHash = null;
      }
    })();
    return s.pending;
  }

  /** The reader status for this exact screen, or null (changed since the last reading, or none yet). */
  private freshStatus(sid: string, screen: string): ScreenStatus | null {
    const s = this.summaries.get(sid);
    return s?.status && s.hash === screenHash(screen) ? s.status : null;
  }

  /** `baseline`: what the caller now has is the state later changes are pushed against (a requested brief). */
  private async build(allowModel: boolean, baseline = false, voice = false): Promise<Briefing> {
    const tree = await this.o.terminals.listTree();
    const live = this.claudePanes(tree);
    await this.refreshGens(tree);
    this.updatePanes(live);
    // Polls skip while nobody listens, so a request sets the baseline: the next change is pushed.
    if (baseline && tree.tabs.length) this.lastSig = this.signature(live);
    const t = this.now();
    const screens = new Map<string, string>();
    await Promise.all([...live.keys()].map(async (sid) => {
      screens.set(sid, await this.o.terminals.readScreenText(sid, this.o.screenLines ?? 60).catch(() => ''));
    }));
    const pending: Promise<void>[] = [];
    for (const [sid, l] of live) {
      // The screen summarizer is the fallback (ROUND7 item 1): a pane with hook data costs no model call.
      const hv = this.o.hooks?.get(sid);
      if (hv && hv.state !== 'dropped') continue;
      const p = this.refresh(l, screens.get(sid) ?? '', allowModel, voice);
      if (p) pending.push(p);
    }
    if (pending.length) {
      let timer: NodeJS.Timeout | undefined;
      // A read that misses the wait still lands in the summaries, for the next ask and the push.
      const wait = voice ? Math.min(this.o.voiceWaitMs ?? VOICE_WAIT_MS, this.o.waitMs ?? VOICE_WAIT_MS) : this.o.waitMs ?? 3000;
      await Promise.race([Promise.all(pending), new Promise<void>((r) => { timer = setTimeout(r, wait); timer.unref?.(); })]);
      clearTimeout(timer);
    }

    const items: BriefItem[] = [];
    const phrases = new Map<string, string>();
    const shown = new Set<string>();
    for (const [sid, l] of live) {
      // Voice path: a fresh background summary (same Claude status) beats waiting for a reader.
      const st = this.freshStatus(sid, screens.get(sid) ?? '') ?? (voice ? this.o.cache?.get?.(sid, claudeStatus(l.session)) ?? null : null);
      const dialog = screenShowsDialog(stripControl(stripAnsi(screens.get(sid) ?? ''), { keepNewlines: true }));
      const { status, reason: rawReason } = this.statusOf(l, dialog || st?.state === 'claude_awaiting_approval');
      // A screen-detected wait reads as a question when the reader says the prompt asks for input.
      const reason = status === 'waiting' && rawReason === 'permission' && !this.o.hooks?.get(sid) && (st?.reason === 'waiting_for_input' || st?.state === 'waiting_input') ? 'question' as const : rawReason;
      const e = this.o.ledger?.latestForSession(sid, this.gen(sid));
      const hv = this.o.hooks?.get(sid);
      const tool = reason === 'permission' && hv?.reason === 'permission' ? hv.tool : undefined;
      if (e) shown.add(e.id);
      const p = this.panes.get(sid);
      const titleText = tabTitle(l.tab.title) || tabTitle(l.session.title);
      const task: BriefTask | null = e
        ? { text: taskText(e), from: 'yaplord', at: e.at }
        : titleText
          ? { text: redactSecrets(titleText).slice(0, 200), from: 'unknown', at: p?.firstSeen ?? t }
          : null;
      const stalledMin = reason === 'stalled' ? this.stalledMinutes(sid) ?? 10 : 10;
      // Hook-fed (or stalled) reasons get their own words, a screen-detected wait keeps the reader's subject.
      const own = reason === 'stalled' || (hv?.state === 'needs_me' && hv.reason === reason);
      if (status === 'waiting') phrases.set(sid, (own ? hookNeedsPhrase(reason, tool) : null) ?? needsPhrase(st, dialog));
      const evidence = status === 'done' && e?.state === 'done' ? e.evidence : undefined;
      items.push({
        tabId: l.tab.id,
        sessionId: sid,
        title: e?.title || redactSecrets(titleText).slice(0, 80) || folderName(displayPath(l.session.cwd) ?? '') || 'Claude',
        folder: displayPath(l.session.cwd) ?? e?.folder ?? '',
        status,
        ...(status === 'waiting' && reason ? { reason } : {}),
        task,
        needs: status === 'waiting' ? ((own ? hookNeedsText(reason, tool, stalledMin, hv?.takeover) : null) ?? needsText(st, dialog)) : null,
        doing: status === 'waiting' && reason === 'stalled' ? 'Working, no visible progress' : doingText(status, st, evidence),
        updatedAt: Math.max(p?.since ?? t, e?.updatedAt ?? 0),
        ...(evidence ? { evidence } : {}),
      });
    }
    // Finished hand-offs whose pane is gone, from the last 12 h: done stays done, dropped is "gone".
    for (const e of this.o.ledger?.list(100) ?? []) {
      const reused = live.has(e.sessionId) && !sameGeneration(e.gen, this.gen(e.sessionId));
      if (shown.has(e.id) || (live.has(e.sessionId) && !reused) || e.state === 'active' || t - e.updatedAt >= DONE_WINDOW_MS) continue;
      if (!reused && items.some((i) => i.sessionId === e.sessionId)) continue;
      if (items.some((i) => i.sessionId === e.sessionId && i.task?.at === e.at)) continue;
      items.push({
        tabId: e.tabId, sessionId: e.sessionId, title: e.title, folder: e.folder,
        status: e.state === 'done' ? 'done' : 'gone',
        task: { text: taskText(e), from: 'yaplord', at: e.at },
        needs: null, doing: e.state === 'done' && e.evidence ? 'Finished, the result file is ready' : null, updatedAt: e.updatedAt,
        ...(e.state === 'done' && e.evidence ? { evidence: e.evidence } : {}),
      });
    }
    const sorted = sortItems(items).slice(0, MAX_ITEMS);
    return { generatedAt: t, headline: headline(sorted, phrases), items: sorted };
  }
}
