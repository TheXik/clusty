// Lieutenants: one watcher per handed-off task, bound to one terminal session (PLAN.md "Yap Lord
// thread and lieutenants"). Not a model. It watches the verified Claude status from the tree, asks
// the quarantined screen reader for a code-built summary on waiting/done, updates the handoff card
// in the thread and speaks one fixed line. Reports reach the orchestrator only at the next user
// turn (takeReports), and that turn counts as influenced by terminal output.
import { randomUUID } from 'node:crypto';
import { sanitizeLabel } from './sanitize.ts';
import type { Summarizer } from './summarizer.ts';
import type { HandoffStatus, ThreadItem, ThreadStore } from './thread.ts';
import type { TerminalControl } from './types.ts';

export const MAX_LIEUTENANTS = 8;
export const TASK_MAX = 80;
const POLL_MS = 2000;
/** A prompt that never shows Claude working counts as done after this, if Claude is idle. */
const QUICK_DONE_MS = 20_000;
/** sent, and Claude never verified in the tab. */
const START_TIMEOUT_MS = 10 * 60_000;
const SCREEN_LINES = 60;
/** Consecutive bad reads (tab missing, not verified, error) before a card fails: one flaky read is not enough. */
const MISSES_TO_FAIL = 3;

/** Model-written label: one line, no control, bidi or invisible characters, max 80 chars. */
export function taskLabel(raw: unknown): string {
  return sanitizeLabel(raw, TASK_MAX);
}

export interface LieutenantReport {
  task: string;
  status: HandoffStatus;
  /** Code-built from the quarantined reader, terminal-derived. */
  summary?: string;
}

interface Watch {
  handoffId: string;
  seq: number;
  task: string;
  tabId: string;
  sessionId: string;
  status: HandoffStatus;
  startedAt: number;
  changedAt: number;
  /** Claude was seen working since the send, or since it last waited. */
  seenWorking: boolean;
  wasVerified: boolean;
  /** 'send' = a prompt into an existing Claude (may finish between two polls), 'spawn' = a new worker. */
  via: 'send' | 'spawn';
  misses: number;
}

export interface LieutenantOptions {
  terminals: TerminalControl;
  summarize: Summarizer;
  store: ThreadStore;
  /** A new or updated handoff card. */
  onItem: (item: ThreadItem) => void;
  /** Speaks one fixed, sanitized line (and puts it in the thread). `info` lets the caller merge and dedupe. */
  speak: (text: string, info?: { sessionId: string; kind: 'needs' | 'done' | 'failed' }) => void;
  pollMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

const LIVE: ReadonlySet<HandoffStatus> = new Set(['sent', 'working', 'waiting']);

export class Lieutenants {
  private o: LieutenantOptions;
  private now: () => number;
  /** Live watches only. Done and failed ones are dropped at once, their cards stay in the thread. */
  private watches = new Map<string, Watch>();
  private reports: LieutenantReport[] = [];
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;

  constructor(o: LieutenantOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.adopt();
  }

  get liveCount(): number { return this.watches.size; }

  /** Room for one more. At the cap, finished ones were already dropped, so only 8 live ones refuse. */
  canStart(): boolean { return this.watches.size < MAX_LIEUTENANTS; }

  start(info: { task: string; tabId: string; sessionId: string; via?: 'send' | 'spawn' }): ThreadItem | null {
    const task = taskLabel(info.task);
    if (!task || !this.canStart() || this.stopped) return null;
    const t = this.now();
    const item = this.o.store.append({
      kind: 'handoff', handoffId: randomUUID(), task, tabId: info.tabId, sessionId: info.sessionId, status: 'sent', updatedAt: t,
    });
    this.o.onItem(item);
    if (item.kind !== 'handoff') return item;
    this.watches.set(item.handoffId, {
      handoffId: item.handoffId, seq: item.seq, task, tabId: info.tabId, sessionId: info.sessionId,
      status: 'sent', startedAt: t, changedAt: t, seenWorking: false, wasVerified: false, via: info.via ?? 'send', misses: 0,
    });
    this.arm();
    return item;
  }

  /** Reports since the last user turn. The caller marks that turn influenced. */
  takeReports(): LieutenantReport[] {
    return this.reports.splice(0);
  }

  /** New thread: forget every watch and report (the old cards stay in the archive). */
  reset(): void {
    this.watches.clear();
    this.reports = [];
    this.disarm();
  }

  stop(): void {
    this.stopped = true;
    this.reset();
  }

  /** Test hook and timer body. */
  async tick(): Promise<void> {
    if (this.ticking || !this.watches.size) return;
    this.ticking = true;
    try {
      let tree;
      try { tree = await this.o.terminals.listTree(); } catch (err) {
        this.o.log?.(`lieutenants: tree failed: ${(err as Error).message}`);
        return;
      }
      // iTerm2 not connected yet (empty tree right after a restart): nothing to judge.
      if (!tree.tabs.length) return;
      for (const w of [...this.watches.values()]) {
        const tab = tree.tabs.find((x) => x.id === w.tabId);
        const s = tab?.sessions.find((x) => x.id === w.sessionId);
        const t = this.now();
        const verified = s?.claudeVerified === true;
        const status = verified ? String(s?.claude?.status ?? '') : '';
        const bad = !s || (!verified && w.wasVerified) || status === 'error';
        if (bad) {
          if (++w.misses >= MISSES_TO_FAIL) await this.set(w, 'failed');
          continue;
        }
        w.misses = 0;
        if (verified) w.wasVerified = true;
        if (status === 'working') { w.seenWorking = true; await this.set(w, 'working'); }
        else if (status === 'waiting') { w.seenWorking = false; await this.set(w, 'waiting'); }
        else if (status === 'idle' || status === 'done') {
          // Idle right after waiting with no work in between: the request was declined or cancelled.
          if (w.status === 'waiting' && !w.seenWorking) await this.set(w, 'failed');
          else if (w.seenWorking || (w.via === 'send' && t - w.startedAt > QUICK_DONE_MS)) await this.set(w, 'done');
        }
        else if (w.status === 'sent' && !w.wasVerified && t - w.startedAt > START_TIMEOUT_MS) await this.set(w, 'failed');
      }
    } finally {
      this.ticking = false;
      if (!this.watches.size) this.disarm();
    }
  }

  private async set(w: Watch, status: HandoffStatus): Promise<void> {
    if (w.status === status || !this.watches.has(w.handoffId)) return;
    w.status = status;
    w.changedAt = this.now();
    let summary: string | undefined;
    if (status === 'waiting' || status === 'done') summary = await this.summary(w);
    if (!this.watches.has(w.handoffId)) return; // reset while the reader ran
    if (!LIVE.has(status)) this.watches.delete(w.handoffId);
    const item = this.o.store.update(w.seq, {
      status, updatedAt: w.changedAt, ...(summary ? { summary, terminalDerived: true as const } : {}),
    });
    if (item) this.o.onItem(item);
    if (status === 'waiting' || status === 'done' || status === 'failed') {
      this.reports.push({ task: w.task, status, ...(summary ? { summary } : {}) });
      this.o.speak(
        status === 'done' ? `${w.task}: done.` : status === 'waiting' ? `${w.task} needs you.` : `${w.task} stopped.`,
        { sessionId: w.sessionId, kind: status === 'done' ? 'done' : status === 'waiting' ? 'needs' : 'failed' },
      );
    }
  }

  /** The reader's code-built summary (enum state and reason, checked subject), or undefined. */
  private async summary(w: Watch): Promise<string | undefined> {
    try {
      const screen = await this.o.terminals.readScreenText(w.sessionId, SCREEN_LINES);
      const st = await this.o.summarize(screen, {});
      return st.state === 'unknown' ? undefined : sanitizeLabel(st.summary, 200);
    } catch (err) {
      this.o.log?.(`lieutenants: summary failed: ${(err as Error).message}`);
      return undefined;
    }
  }

  /** After a restart: watch the live cards of the thread again (newest 8). */
  private adopt(): void {
    const live = this.o.store.history(undefined, 200).items
      .filter((i): i is Extract<ThreadItem, { kind: 'handoff' }> => i.kind === 'handoff' && LIVE.has(i.status))
      .slice(-MAX_LIEUTENANTS);
    for (const i of live) {
      this.watches.set(i.handoffId, {
        // The file is data: the label is cleaned again before it can be spoken.
        handoffId: i.handoffId, seq: i.seq, task: taskLabel(i.task) || 'task', tabId: i.tabId, sessionId: i.sessionId, status: i.status,
        startedAt: i.at, changedAt: i.updatedAt, seenWorking: i.status === 'working', wasVerified: i.status !== 'sent', via: 'spawn', misses: 0,
      });
    }
    this.arm();
  }

  private arm(): void {
    if (this.timer || !this.watches.size || this.stopped) return;
    this.timer = setInterval(() => { void this.tick(); }, this.o.pollMs ?? POLL_MS);
    this.timer.unref();
  }

  private disarm(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
