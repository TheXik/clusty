// Spoken event announcements (ROUND7 item 5, after Happy's voice architecture and Magentic-UI's
// minimal interruption): only needs-me and done are spoken, merged into one utterance after a quiet
// window, and never while a turn is running or queued. Every piece is a code-built line (a folder
// or task name plus a fixed phrase), never terminal or model text.
import { sanitizeLabel } from './sanitize.ts';

export interface Announcement {
  /** Dedupe key, e.g. `<sessionId>:needs`. The same key is spoken at most once per dedupeMs. */
  key: string;
  kind: 'needs' | 'done';
  /** One short clause, e.g. "phone-agent needs your permission". */
  text: string;
}

export interface AnnouncerOptions {
  speak: (text: string) => void;
  /** True while a turn runs or waits in the queue: nothing is spoken then. */
  busy: () => boolean;
  quietMs?: number;
  dedupeMs?: number;
  /** Clauses per utterance, the rest is "and N more". */
  max?: number;
  now?: () => number;
}

export class Announcer {
  private readonly o: AnnouncerOptions;
  private readonly now: () => number;
  private pending: Announcement[] = [];
  private spokenAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(o: AnnouncerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  get queued(): number { return this.pending.length; }

  add(a: Announcement): void {
    if (this.stopped) return;
    const text = sanitizeLabel(a.text, 120).replace(/[.\s]+$/, '');
    if (!text) return;
    const t = this.now();
    const last = this.spokenAt.get(a.key);
    if (last !== undefined && t - last < (this.o.dedupeMs ?? 60_000)) return;
    // A newer state of the same pane replaces the older one still waiting to be spoken.
    const pane = (k: string) => (k.includes(':') ? k.slice(0, k.lastIndexOf(':')) : k);
    this.pending = this.pending.filter((p) => pane(p.key) !== pane(a.key));
    this.pending.push({ ...a, text });
    for (const [k, at] of this.spokenAt) if (t - at > 10 * 60_000) this.spokenAt.delete(k);
    this.schedule();
  }

  /** A turn ended: speak what waited, after the quiet window. */
  idle(): void {
    if (this.pending.length) this.schedule();
  }

  clear(): void {
    this.pending = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  /** Speaks the merged utterance now unless busy. Public for tests. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.stopped || !this.pending.length || this.o.busy()) return;
    const all = this.pending.splice(0);
    // Marked when actually said, not when queued (ROUND7 review 7): a dropped or replaced one can come again.
    const t = this.now();
    for (const a of all) this.spokenAt.set(a.key, t);
    // Needs-me first: it is what he has to act on.
    all.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'needs' ? -1 : 1));
    const max = this.o.max ?? 3;
    const shown = all.slice(0, max).map((a) => a.text);
    const rest = all.length - shown.length;
    const parts = rest > 0 ? [...shown, `${rest} more`] : shown;
    const line = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')}, and ${parts[parts.length - 1]}`;
    this.o.speak(`${line[0].toUpperCase()}${line.slice(1)}.`);
  }

  private schedule(): void {
    if (this.timer || this.stopped) return;
    this.timer = setTimeout(() => this.flush(), this.o.quietMs ?? 2000);
    this.timer.unref?.();
  }
}

/** The spoken clause for a transition. */
export function announceText(name: string, kind: 'needs' | 'done', reason?: string): string {
  const n = sanitizeLabel(name, 40) || 'a Claude';
  if (kind === 'done') return `${n} is done`;
  if (reason === 'question') return `${n} has a question`;
  if (reason === 'review') return `${n} has a plan to review`;
  if (reason === 'stalled') return `${n} seems stuck`;
  if (reason === 'takeover') return `${n} needs you in the browser`;
  return `${n} needs your permission`;
}
