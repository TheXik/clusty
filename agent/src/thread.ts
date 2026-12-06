// The one persistent Yap Lord thread (PLAN.md "Yap Lord thread and lieutenants"). Lives in
// <dir>/thread.json (state) and <dir>/thread.jsonl (items, one per line, a handoff update appends
// a newer copy with the same seq). Directory 0700, files 0600, archives keep 0600.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const MAX_ITEMS = 2000;
export const ARCHIVE_DAYS = 30;
export const HISTORY_MAX = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type HandoffStatus = 'sent' | 'working' | 'waiting' | 'done' | 'failed';

export type ThreadItemBody =
  | { kind: 'user'; text: string; source: 'phone' | 'watch' | 'phone-talk' }
  | { kind: 'agent'; text: string }
  | {
      kind: 'handoff';
      handoffId: string;
      task: string;
      tabId: string;
      sessionId: string;
      status: HandoffStatus;
      /** Built by code from the quarantined reader. Derived from terminal output: untrusted. */
      summary?: string;
      terminalDerived?: true;
      updatedAt: number;
    }
  | { kind: 'note'; text: string };

export type ThreadItem = ThreadItemBody & { seq: number; at: number };

interface State {
  threadId: string;
  sdkSessionId: string | null;
  influenced: boolean;
  /** Set by builds where `influenced` is sticky per model context. Older builds cleared it every turn. */
  sticky?: true;
  nextSeq: number;
}

function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export class ThreadStore {
  readonly dir: string;
  private stateFile: string;
  private itemsFile: string;
  private state: State;
  /** seq -> latest item, insertion order = seq order. */
  private items = new Map<number, ThreadItem>();
  private lines = 0;
  private now: () => number;

  constructor(dir: string, now: () => number = Date.now) {
    this.dir = dir;
    this.now = now;
    this.stateFile = path.join(dir, 'thread.json');
    this.itemsFile = path.join(dir, 'thread.jsonl');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const loaded = this.loadState();
    this.state = loaded ?? this.fresh();
    this.loadItems();
    // Items without a readable state: the old context may hold terminal output, stay strict.
    // A state from a build that cleared the flag every turn says nothing about the context either.
    if ((!loaded || !loaded.sticky) && this.items.size) this.markInfluenced();
    if (loaded && !loaded.sticky) {
      this.state.sticky = true;
      this.saveState();
    }
    this.pruneArchives();
  }

  get threadId(): string { return this.state.threadId; }
  get sdkSessionId(): string | null { return this.state.sdkSessionId; }
  get influenced(): boolean { return this.state.influenced; }

  setSdkSession(id: string | null): void {
    if (this.state.sdkSessionId === id) return;
    this.state.sdkSessionId = id;
    this.saveState();
  }

  /** Sticky for the thread: only reset() clears it. */
  markInfluenced(): void {
    if (this.state.influenced) return;
    this.state.influenced = true;
    this.saveState();
  }

  append(body: ThreadItemBody): ThreadItem {
    const item = { ...body, seq: this.state.nextSeq++, at: this.now() } as ThreadItem;
    this.saveState();
    this.write(item);
    return item;
  }

  /** Replaces an item's body in place (same seq and at). Null when the item is gone. */
  update(seq: number, patch: Partial<ThreadItemBody>): ThreadItem | null {
    const cur = this.items.get(seq);
    if (!cur) return null;
    const item = { ...cur, ...patch, seq: cur.seq, at: cur.at, kind: cur.kind } as ThreadItem;
    this.write(item);
    return item;
  }

  get(seq: number): ThreadItem | undefined { return this.items.get(seq); }

  /** Oldest first. `before` = only items with a smaller seq. */
  history(before?: number, limit = 50): { threadId: string; items: ThreadItem[]; more: boolean } {
    const n = Math.max(1, Math.min(HISTORY_MAX, Math.floor(limit) || 50));
    const all = [...this.items.values()].filter((i) => before === undefined || i.seq < before);
    const items = all.slice(-n);
    return { threadId: this.state.threadId, items, more: all.length > items.length };
  }

  /** Archives the thread as thread-<id>.jsonl (0600) and starts a new one. */
  reset(): void {
    try {
      if (fs.existsSync(this.itemsFile)) fs.renameSync(this.itemsFile, path.join(this.dir, `thread-${this.state.threadId}.jsonl`));
    } catch { /* an unarchived thread is only lost history */ }
    this.items.clear();
    this.lines = 0;
    this.state = this.fresh();
    this.pruneArchives();
  }

  private fresh(): State {
    const s: State = { threadId: randomUUID(), sdkSessionId: null, influenced: false, sticky: true, nextSeq: 1 };
    this.state = s;
    this.saveState();
    return s;
  }

  private loadState(): State | null {
    try {
      const j = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      // threadId becomes part of the archive file name: a UUID only.
      if (typeof j.threadId !== 'string' || !UUID.test(j.threadId) || !Number.isInteger(j.nextSeq) || j.nextSeq < 1) return null;
      fs.chmodSync(this.stateFile, 0o600);
      return {
        threadId: j.threadId,
        sdkSessionId: typeof j.sdkSessionId === 'string' && j.sdkSessionId ? j.sdkSessionId : null,
        // Unknown means influenced: a damaged state file must not lower approval tiers.
        influenced: j.influenced !== false,
        ...(j.sticky === true ? { sticky: true as const } : {}),
        nextSeq: j.nextSeq,
      };
    } catch {
      return null;
    }
  }

  private saveState(): void {
    writeAtomic(this.stateFile, JSON.stringify(this.state));
  }

  private loadItems(): void {
    let text = '';
    try {
      text = fs.readFileSync(this.itemsFile, 'utf8');
      fs.chmodSync(this.itemsFile, 0o600);
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      this.lines++;
      try {
        const it = JSON.parse(line) as ThreadItem;
        if (Number.isInteger(it.seq) && typeof it.kind === 'string') {
          this.items.delete(it.seq); // a newer copy moves to the seq's place below
          this.items.set(it.seq, it);
          if (it.seq >= this.state.nextSeq) this.state.nextSeq = it.seq + 1;
        }
      } catch { /* a torn last line after a crash */ }
    }
    this.items = new Map([...this.items.entries()].sort((a, b) => a[0] - b[0]));
    this.trim();
    // A torn last line (crash mid-append) would swallow the next append: rewrite clean.
    if (text && !text.endsWith('\n')) this.compact();
  }

  private write(item: ThreadItem): void {
    const isNew = !this.items.has(item.seq);
    this.items.set(item.seq, item);
    if (isNew) this.trim();
    fs.appendFileSync(this.itemsFile, JSON.stringify(item) + '\n', { mode: 0o600 });
    this.lines++;
    if (this.lines > MAX_ITEMS * 2) this.compact();
  }

  private trim(): void {
    while (this.items.size > MAX_ITEMS) this.items.delete(this.items.keys().next().value as number);
  }

  /** Rewrites the file with the latest copy of the kept items only. */
  private compact(): void {
    const text = [...this.items.values()].map((i) => JSON.stringify(i)).join('\n') + '\n';
    writeAtomic(this.itemsFile, text);
    this.lines = this.items.size;
  }

  private pruneArchives(): void {
    const cutoff = this.now() - ARCHIVE_DAYS * 86_400_000;
    try {
      for (const n of fs.readdirSync(this.dir)) {
        if (!/^thread-[0-9a-f-]{36}\.jsonl$/.test(n)) continue;
        const p = path.join(this.dir, n);
        const st = fs.statSync(p);
        if (st.mtimeMs < cutoff) fs.rmSync(p, { force: true });
        else if ((st.mode & 0o777) !== 0o600) fs.chmodSync(p, 0o600);
      }
    } catch { /* best effort */ }
  }
}
