// Background screen summaries, so terminal_status usually answers from memory instead of a
// ~2 s reader call. Only reader output (the fixed-schema ScreenStatus) is cached, never raw text.
// A cached entry counts only while it is fresh AND the session's Claude status is unchanged.

import type { ScreenStatus, Summarizer } from './summarizer.ts';
import { claudeStatus, sessionKind } from './tools.ts';
import type { ClaudeStatus, TerminalControl } from './types.ts';

/**
 * Background reader calls per rolling 24 h, shared by every background caller (the screen cache
 * and the briefing), so the daily cap is one number for the whole agent.
 */
export class ReadBudget {
  private times: number[] = [];
  readonly perDay: number;
  private readonly now: () => number;
  constructor(perDay = 300, now: () => number = Date.now) {
    this.perDay = perDay;
    this.now = now;
  }
  get used(): number {
    const t = this.now();
    this.times = this.times.filter((x) => x > t - 24 * 3600_000);
    return this.times.length;
  }
  /** Takes one read. False when the cap is reached (nothing taken). */
  take(): boolean {
    if (this.used >= this.perDay) return false;
    this.times.push(this.now());
    return true;
  }
}

export interface ScreenCacheOptions {
  terminals: TerminalControl;
  summarize: Summarizer;
  screenLines?: number;
  pollMs?: number;
  /** A status must hold this long before a background read. */
  settleMs?: number;
  /** Cached summaries older than this are not used. */
  maxAgeMs?: number;
  /** Non-Claude tabs are watched for this long after the agent touched them. */
  touchWindowMs?: number;
  concurrency?: number;
  /** Background reads per rolling 24 h (each one is a model call on the subscription). Ignored when `budget` is given. */
  maxReadsPerDay?: number;
  /** Shared daily read budget (with the briefing). Default: a private one of maxReadsPerDay. */
  budget?: ReadBudget;
  /** Background reads run only this long after markActive() (an utterance, or the Yap Lord screen open). */
  activeWindowMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

interface Entry {
  status: ScreenStatus;
  claude: ClaudeStatus;
  at: number;
}

interface Seen {
  claude: ClaudeStatus;
  since: number;
  /** `${claude}@${since}` of the last read queued for this session. */
  readKey: string | null;
}

export class ScreenCache {
  private readonly o: Required<Omit<ScreenCacheOptions, 'log' | 'budget'>> & Pick<ScreenCacheOptions, 'log'>;
  private readonly budget: ReadBudget;
  private readonly entries = new Map<string, Entry>();
  private readonly seen = new Map<string, Seen>();
  private readonly touched = new Map<string, number>();
  private readonly queue: string[] = [];
  private readonly hints = new Map<string, { title?: string; job?: string; claude: ClaudeStatus }>();
  private activeAt = Number.NEGATIVE_INFINITY;
  private capLogged = false;
  private running = 0;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(opts: ScreenCacheOptions) {
    this.o = {
      screenLines: 60,
      pollMs: 2000,
      settleMs: 2000,
      maxAgeMs: 30_000,
      touchWindowMs: 10 * 60_000,
      concurrency: 2,
      maxReadsPerDay: 300,
      activeWindowMs: 15 * 60_000,
      now: Date.now,
      ...opts,
    };
    this.budget = opts.budget ?? new ReadBudget(this.o.maxReadsPerDay, this.o.now);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.o.pollMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.queue.length = 0;
  }

  /** Yap Lord is in use: allow background reads for the next activeWindowMs. */
  markActive(): void {
    this.activeAt = this.o.now();
  }

  get active(): boolean {
    return this.o.now() - this.activeAt < this.o.activeWindowMs;
  }

  /** The agent acted on this session: watch it for a while even if it is not a Claude tab. */
  touch(sessionId: string): void {
    this.touched.set(sessionId, this.o.now());
  }

  /** Fresh cached status, or null. */
  get(sessionId: string, current: ClaudeStatus): ScreenStatus | null {
    const e = this.entries.get(sessionId);
    if (!e || this.o.now() - e.at > this.o.maxAgeMs || e.claude !== current) return null;
    return e.status;
  }

  put(sessionId: string, current: ClaudeStatus, status: ScreenStatus): void {
    this.entries.set(sessionId, { status, claude: current, at: this.o.now() });
  }

  /** One polling step. Public for tests. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const tree = await this.o.terminals.listTree();
    const now = this.o.now();
    const live = new Set<string>();
    for (const tab of tree.tabs) {
      for (const s of tab.sessions) {
        live.add(s.id);
        const cs = claudeStatus(s);
        const touchedAt = this.touched.get(s.id);
        const watched = sessionKind(s) === 'claude' || (touchedAt !== undefined && now - touchedAt < this.o.touchWindowMs);
        const prev = this.seen.get(s.id);
        if (!prev || prev.claude !== cs) {
          this.seen.set(s.id, { claude: cs, since: now, readKey: prev ? null : `${cs}@${now}` });
          continue; // first sighting is not a change, a change has to settle first
        }
        const key = `${cs}@${prev.since}`;
        if (watched && this.active && prev.readKey !== key && now - prev.since >= this.o.settleMs) {
          prev.readKey = key;
          this.hints.set(s.id, { title: tab.title, job: s.job ?? undefined, claude: cs });
          if (!this.queue.includes(s.id)) this.queue.push(s.id);
        }
      }
    }
    for (const map of [this.entries, this.seen, this.touched, this.hints] as Map<string, unknown>[]) {
      for (const id of map.keys()) if (!live.has(id)) map.delete(id);
    }
    this.drain();
  }

  private drain(): void {
    while (!this.stopped && this.running < this.o.concurrency && this.queue.length) {
      if (this.budget.used >= this.budget.perDay) {
        if (!this.capLogged) this.o.log?.(`background read cap hit (${this.budget.perDay} per day), on-demand reads only`);
        this.capLogged = true;
        this.queue.length = 0;
        return;
      }
      this.capLogged = false;
      const id = this.queue.shift()!;
      const hint = this.hints.get(id);
      if (!hint) continue;
      this.budget.take();
      this.running++;
      void (async () => {
        try {
          const raw = await this.o.terminals.readScreenText(id, this.o.screenLines);
          const status = await this.o.summarize(raw, { title: hint.title, job: hint.job });
          if (!this.stopped && status.state !== 'unknown') this.put(id, hint.claude, status);
        } catch (err) {
          this.o.log?.(`background read failed: ${(err as Error).message}`);
        } finally {
          this.running--;
          this.drain();
        }
      })();
    }
  }
}
