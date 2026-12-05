// The hand-off ledger (ROUND5): one line per hand-off Yap Lord made (a spawned worker, or a prompt
// submitted into a verified Claude pane), so a briefing can say what each Claude was asked to do.
// <PAJAMA_HOME>/yaplord/handoffs.jsonl, 0600, append-only: a state change appends a newer copy
// with the same id, the last copy wins. Over the size cap the file rotates to handoffs.jsonl.1
// (0600, one generation) and a fresh file starts with the entries that still matter.
// Every text field is sanitized and secret-redacted before it is written, and again when read back
// (the file is data). Never terminal output: the request is Lukáš's words, the brief is what was sent.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets, sanitizeLabel, stripControl } from './sanitize.ts';
import { cleanSpec, type BriefSpec } from './template.ts';

export type HandoffState = 'active' | 'done' | 'dropped';
export const HANDOFF_STATES: readonly HandoffState[] = ['active', 'done', 'dropped'];

export interface HandoffEntry {
  id: string;
  /** ms epoch of the hand-off. */
  at: number;
  machineId: string;
  tabId: string;
  sessionId: string;
  /** Home-relative folder of the pane, or "". */
  folder: string;
  /** What Lukáš said, sanitized and redacted, max 500 chars. */
  request: string;
  /** What was sent to the Claude, sanitized and redacted, max 2000 chars. */
  brief: string;
  /** 1 to 6 words. */
  title: string;
  state: HandoffState;
  /** ms epoch of the last state change. */
  updatedAt: number;
  via: 'send' | 'spawn';
  /** Pane generation at record time (TerminalControl.paneGeneration), "" when unknown. */
  gen: string;
  /** The brief template the hand-off was sent with (ROUND7 item 4). */
  spec?: BriefSpec;
  /** A spawned worker's private folder, where its result file must be. */
  outDir?: string;
  /** The checked `DONE: <path>` result file the Claude handed back. */
  evidence?: string;
}

export const REQUEST_MAX = 500;
/** Finished hand-offs count for a pane (and show in a briefing) this long. */
export const FINISHED_WINDOW_MS = 12 * 3600_000;
const GEN_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/** Both known and different = another pane under a reused session id. Unknown on either side matches. */
export function sameGeneration(a: string | null | undefined, b: string | null | undefined): boolean {
  return !a || !b || a === b;
}
export const BRIEF_MAX = 2000;
export const TITLE_MAX_WORDS = 6;
export const DEFAULT_MAX_BYTES = 512 * 1024;
export const DEFAULT_MAX_ENTRIES = 500;
/** Entries kept in a fresh file after a rotation: every active one plus anything changed this recently. */
const KEEP_AFTER_ROTATE_MS = 24 * 3600_000;
const ID_RE = /^[A-Za-z0-9:_.\-]{1,128}$/;
const MACHINE_RE = /^[A-Za-z0-9_.\-]{0,64}$/;

/** Allowed transitions: only an active hand-off changes, done and dropped are final. */
export function canTransition(from: HandoffState, to: HandoffState): boolean {
  return from === 'active' && (to === 'done' || to === 'dropped');
}

const TITLE_GLYPHS = /^[✳✶✻✽✢·⏺●◐◓◑◒⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏*\s]+/u;
const GENERIC_TITLE = /^(claude( code)?|\d+\.\d+\.\d+|zsh|bash|sh|fish|-?zsh|new tab|)$/i;

/** A program-settable tab title without Claude Code's spinner prefix, or "" when it is generic ("claude", "zsh"). */
export function tabTitle(raw: unknown): string {
  const t = sanitizeLabel(raw, 120).replace(TITLE_GLYPHS, '').trim();
  return GENERIC_TITLE.test(t) ? '' : t;
}

/** The Goal of a brief ("Goal: fix the login bug. Done when: ..."), or "". */
export function briefGoal(brief: string): string {
  const m = /(?:^|\n|\s)(?:Goal|Objective)\s*:\s*([\s\S]+?)(?=[.\s]+(?:Context|Constraints|Output|Boundaries|Done when|When done)\b|\n|$)/i.exec(brief);
  return m ? sanitizeLabel(m[1], 400).replace(/[.\s]+$/, '') : '';
}

/** What a hand-off is about, for task.text: its Goal, else the brief's first sentence, else the title. Never the request (one utterance can hold several tasks). */
export function taskText(e: Pick<HandoffEntry, 'brief' | 'title'> & { spec?: BriefSpec }): string {
  if (e.spec?.objective) return sanitizeLabel(e.spec.objective, 300).replace(/[.\s]+$/, '');
  const goal = briefGoal(e.brief);
  if (goal) return goal.slice(0, 300);
  const first = sanitizeLabel(e.brief, 600).split(/(?<=[.!?])\s/)[0] ?? '';
  return (first.replace(/[.\s]+$/, '') || e.title).slice(0, 300);
}

/** 1 to 6 plain words from a model-written label, else from the request, else "Task". */
export function handoffTitle(label: unknown, request = ''): string {
  const words = (s: string) => redactSecrets(sanitizeLabel(s, 120)).split(' ').filter(Boolean);
  const w = words(String(label ?? ''));
  const pick = w.length ? w : words(request);
  return pick.slice(0, TITLE_MAX_WORDS).join(' ').slice(0, 80) || 'Task';
}

export function cleanRequest(text: unknown): string {
  return redactSecrets(sanitizeLabel(text, REQUEST_MAX * 2)).slice(0, REQUEST_MAX);
}

export function cleanBrief(text: unknown): string {
  // Newlines stay (a brief has sections), every other control, bidi and invisible character goes.
  return redactSecrets(stripControl(String(text ?? ''), { keepNewlines: true, max: BRIEF_MAX * 2 }).replace(/\t/g, ' ').trim()).slice(0, BRIEF_MAX);
}

/** Validates and cleans one entry (new or read back from the file). Null when it is unusable. */
export function cleanEntry(raw: unknown): HandoffEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  const id = String(e.id ?? '');
  const tabId = String(e.tabId ?? '');
  const sessionId = String(e.sessionId ?? '');
  if (!ID_RE.test(id) || !ID_RE.test(tabId) || !ID_RE.test(sessionId)) return null;
  const at = Number(e.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const state = (HANDOFF_STATES as readonly string[]).includes(String(e.state)) ? (e.state as HandoffState) : 'dropped';
  const updatedAt = Number.isFinite(Number(e.updatedAt)) ? Math.max(at, Number(e.updatedAt)) : at;
  const machineId = MACHINE_RE.test(String(e.machineId ?? '')) ? String(e.machineId ?? '') : '';
  const request = cleanRequest(e.request);
  const spec = cleanSpec(e.spec);
  const outDir = cleanPath(e.outDir);
  const evidence = cleanPath(e.evidence);
  return {
    id, at, machineId, tabId, sessionId,
    folder: redactSecrets(sanitizeLabel(e.folder, 200)),
    request,
    brief: cleanBrief(e.brief),
    title: handoffTitle(e.title, request),
    state, updatedAt,
    via: e.via === 'spawn' ? 'spawn' : 'send',
    gen: GEN_RE.test(String(e.gen ?? '')) ? String(e.gen) : '',
    ...(spec ? { spec } : {}),
    ...(outDir ? { outDir } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

/** An absolute path as stored data: one line, no controls, max 400, else undefined. Not checked against the disk. */
export function cleanPath(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const p = sanitizeLabel(v, 400);
  return p.startsWith('/') && p === v.trim() && !p.includes('/../') && !p.endsWith('/..') ? p : undefined;
}

export interface LedgerOptions {
  maxBytes?: number;
  maxEntries?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface NewHandoff {
  machineId?: string;
  tabId: string;
  sessionId: string;
  folder?: string;
  request?: string | null;
  brief: string;
  title?: string;
  via: 'send' | 'spawn';
  gen?: string | null;
  spec?: BriefSpec | null;
  outDir?: string | null;
}

export class HandoffLedger {
  readonly file: string;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** id -> latest copy, insertion order = oldest first. */
  private entries = new Map<string, HandoffEntry>();
  private bytes = 0;
  private failed = false;

  constructor(file: string, o: LedgerOptions = {}) {
    this.file = file;
    this.maxBytes = Math.max(4096, o.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxEntries = Math.max(10, o.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.now = o.now ?? Date.now;
    this.log = o.log ?? (() => {});
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    } catch (err) {
      this.log(`ledger dir failed: ${(err as Error).message}`);
    }
    this.load();
  }

  get size(): number { return this.entries.size; }

  /** Records a hand-off. Null when the ids are unusable (nothing is written then). */
  record(h: NewHandoff): HandoffEntry | null {
    const t = this.now();
    const request = h.request ?? '';
    const entry = cleanEntry({
      id: randomUUID(), at: t, machineId: h.machineId ?? '', tabId: h.tabId, sessionId: h.sessionId,
      folder: h.folder ?? '', request, brief: h.brief, title: h.title, state: 'active', updatedAt: t, via: h.via, gen: h.gen ?? '',
      spec: h.spec ?? undefined, outDir: h.outDir ?? undefined,
    });
    if (!entry) return null;
    this.put(entry);
    return entry;
  }

  /**
   * A follow-up sent into a pane that already has an active hand-off: appended to its brief, same
   * id, task and title. Null when the entry is unknown or not active.
   */
  followUp(id: string, text: string): HandoffEntry | null {
    const cur = this.entries.get(id);
    if (!cur || cur.state !== 'active') return null;
    const more = cleanBrief(text);
    if (!more) return cur;
    const next = { ...cur, brief: cleanBrief(`${cur.brief}\nFollow-up: ${more}`), updatedAt: Math.max(cur.at, this.now()) };
    this.put(next);
    return next;
  }

  /** The newest active hand-off into this pane (session id plus generation). */
  activeForSession(sessionId: string, gen?: string | null): HandoffEntry | undefined {
    let best: HandoffEntry | undefined;
    for (const e of this.entries.values()) {
      if (e.sessionId === sessionId && e.state === 'active' && sameGeneration(e.gen, gen) && (!best || e.at >= best.at)) best = e;
    }
    return best;
  }

  /** active -> done or dropped. Null when the entry is unknown or the change is not allowed. */
  setState(id: string, state: HandoffState, extra: { evidence?: string } = {}): HandoffEntry | null {
    const cur = this.entries.get(id);
    if (!cur || !canTransition(cur.state, state)) return null;
    const evidence = state === 'done' ? cleanPath(extra.evidence) : undefined;
    const next = { ...cur, state, updatedAt: Math.max(cur.at, this.now()), ...(evidence ? { evidence } : {}) };
    this.put(next);
    return next;
  }

  get(id: string): HandoffEntry | undefined { return this.entries.get(id); }

  /** Newest first. */
  list(limit = 20): HandoffEntry[] {
    const all = [...this.entries.values()].sort((a, b) => b.at - a.at);
    return all.slice(0, Math.max(1, Math.min(this.maxEntries, Math.floor(limit) || 20)));
  }

  active(): HandoffEntry[] {
    return [...this.entries.values()].filter((e) => e.state === 'active');
  }

  /**
   * The newest hand-off into this pane: same session id and generation, and active or finished within
   * FINISHED_WINDOW_MS, so an old task never sticks to a reused or long idle pane.
   */
  latestForSession(sessionId: string, gen?: string | null): HandoffEntry | undefined {
    const t = this.now();
    let best: HandoffEntry | undefined;
    for (const e of this.entries.values()) {
      if (e.sessionId !== sessionId || !sameGeneration(e.gen, gen)) continue;
      if (e.state !== 'active' && t - e.updatedAt >= FINISHED_WINDOW_MS) continue;
      if (!best || e.at >= best.at) best = e;
    }
    return best;
  }

  private put(e: HandoffEntry): void {
    this.entries.delete(e.id);
    this.entries.set(e.id, e);
    this.trim();
    this.append(e);
  }

  /**
   * Over the entry cap: drop the oldest finished ones first, active ones only when nothing else is
   * left. An evicted active one is written as dropped first (so a reload never revives it) and logged.
   */
  private trim(): void {
    while (this.entries.size > this.maxEntries) {
      let victim: string | undefined;
      for (const [id, e] of this.entries) if (e.state !== 'active') { victim = id; break; }
      const id = victim ?? (this.entries.keys().next().value as string);
      const e = this.entries.get(id)!;
      this.entries.delete(id);
      if (e.state === 'active') {
        this.log(`ledger: entry cap reached, active hand-off ${id} marked dropped`);
        this.append({ ...e, state: 'dropped', updatedAt: Math.max(e.at, this.now()) });
      }
    }
  }

  private append(e: HandoffEntry): void {
    if (this.failed) return;
    const line = `${JSON.stringify(e)}\n`;
    try {
      if (this.bytes + Buffer.byteLength(line) > this.maxBytes) {
        this.rotate();
        return; // the fresh file already holds e
      }
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      fs.chmodSync(this.file, 0o600);
      this.bytes += Buffer.byteLength(line);
    } catch (err) {
      this.failed = true;
      this.log(`ledger disabled: ${(err as Error).message}`);
    }
  }

  /** handoffs.jsonl -> handoffs.jsonl.1 (replacing the older one), then a fresh file with what still matters. */
  private rotate(): void {
    const cutoff = this.now() - KEEP_AFTER_ROTATE_MS;
    for (const [id, e] of this.entries) if (e.state !== 'active' && e.updatedAt < cutoff) this.entries.delete(id);
    const keep = [...this.entries.values()];
    const size = (e: HandoffEntry) => Buffer.byteLength(JSON.stringify(e)) + 1;
    let total = keep.reduce((n, e) => n + size(e), 0);
    // Still too big for a fresh file (half the cap): drop the oldest finished entries, then the oldest active ones.
    const evicted: HandoffEntry[] = [];
    while (keep.length > 1 && total > this.maxBytes / 2) {
      const i = keep.findIndex((e) => e.state !== 'active');
      const [gone] = keep.splice(i >= 0 ? i : 0, 1);
      total -= size(gone!);
      if (gone!.state === 'active') evicted.push(gone!);
    }
    const text = keep.map((e) => JSON.stringify(e)).join('\n') + (keep.length ? '\n' : '');
    this.entries = new Map(keep.map((e) => [e.id, e]));
    const old = `${this.file}.1`;
    if (fs.existsSync(this.file)) {
      fs.renameSync(this.file, old);
      fs.chmodSync(old, 0o600);
    }
    if (evicted.length) {
      // Never silently: the rotated file records them as dropped, and the log says so.
      const t = this.now();
      fs.appendFileSync(old, evicted.map((e) => JSON.stringify({ ...e, state: 'dropped', updatedAt: Math.max(e.at, t) })).join('\n') + '\n', { mode: 0o600 });
      this.log(`ledger: rotation marked ${evicted.length} active hand-off(s) dropped`);
    }
    const tmp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
    this.bytes = Buffer.byteLength(text);
  }

  private load(): void {
    let text = '';
    try {
      text = fs.readFileSync(this.file, 'utf8');
      fs.chmodSync(this.file, 0o600);
    } catch {
      return;
    }
    this.bytes = Buffer.byteLength(text);
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const e = cleanEntry(JSON.parse(line));
        if (!e) continue;
        this.entries.delete(e.id);
        this.entries.set(e.id, e);
      } catch { /* a torn last line after a crash */ }
    }
    this.trim();
    // A torn last line would swallow the next append: start the next line clean.
    if (text && !text.endsWith('\n')) {
      try {
        fs.appendFileSync(this.file, '\n', { mode: 0o600 });
        this.bytes += 1;
      } catch { /* append will fail and disable the ledger */ }
    }
  }
}
