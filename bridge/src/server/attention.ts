// The Mac side of "which terminal needs you" (docs/attention.md section 4). The bridge writes
// attention.json (what waits or just finished, with labels), Clusty.app writes desktop.json (is the
// user at the Mac, what they saw, which tab the bubble's Show button wants). Both files are 0600 in
// the 0700 Pajama home, so only this user reads or writes them.
import fs from "node:fs";
import path from "node:path";
import { paths, writeSecretFile } from "../config.ts";
import { log } from "../log.ts";
import { isSafeId } from "../terminal/types.ts";

export interface AttentionItem {
  id: string;
  sessionId: string;
  tabId: string;
  kind: "waiting" | "done";
  title: string;
  subtitle: string;
  detail: string | null;
  where: string;
  since: number;
  canFocus: boolean;
}

export interface Desktop {
  at: number;
  idleS: number;
  locked: boolean;
  frontApp: string | null;
  focusedSession: string | null;
  seen: Record<string, number>;
  focus: { tabId: string; nonce: string; at: number } | null;
}

const ITERM = "com.googlecode.iterm2";
/** desktop.json older than this means Clusty.app is not running (it writes every 5 s). */
const FRESH_MS = 15_000;
const IDLE_S = 120;
const DONE_KEEP_MS = 10 * 60_000;
const FOCUS_FRESH_MS = 10_000;

export function parseDesktop(raw: string): Desktop | null {
  try {
    const j = JSON.parse(raw);
    if (!j || j.v !== 1 || typeof j.at !== "number") return null;
    const seen: Record<string, number> = {};
    if (j.seen && typeof j.seen === "object") for (const [k, v] of Object.entries(j.seen)) if (typeof v === "number" && k.length <= 300) seen[k] = v;
    const f = j.focus;
    return {
      at: j.at,
      idleS: typeof j.idleS === "number" ? j.idleS : Infinity,
      locked: j.locked === true,
      frontApp: typeof j.frontApp === "string" ? j.frontApp : null,
      focusedSession: typeof j.focusedSession === "string" ? j.focusedSession : null,
      seen,
      focus: f && isSafeId(f.tabId) && typeof f.nonce === "string" && f.nonce.length <= 100 && typeof f.at === "number"
        ? { tabId: f.tabId, nonce: f.nonce, at: f.at } : null,
    };
  } catch {
    return null;
  }
}

/** iTerm2 session ids are UUIDs, the Mac app reads them uppercase. */
const sameSession = (a: string | null, b: string) => !!a && a.toUpperCase() === b.toUpperCase();

export class AttentionBoard {
  private items = new Map<string, AttentionItem>();
  private file: string;
  private desktopFile: string;
  private now: () => number;
  private machine = "";
  private lastWritten = "";
  private lastNonce: string | null = null;
  private watching = false;
  private dirWatcher: fs.FSWatcher | null = null;
  /** Raises a tab on the computer (the bubble's Show button). */
  onFocus: ((tabId: string) => void) | null = null;

  constructor(file = path.join(paths.home, "attention.json"), desktopFile = path.join(paths.home, "desktop.json"), now: () => number = Date.now) {
    this.file = file;
    this.desktopFile = desktopFile;
    this.now = now;
  }

  setMachine(name: string): void { this.machine = name; }

  /** The newest desktop.json, null when Clusty.app never wrote one or it is unreadable. */
  desktop(): Desktop | null {
    try { return parseDesktop(fs.readFileSync(this.desktopFile, "utf8")); } catch { return null; }
  }

  /** The user is at the Mac: Clusty.app is running (fresh file), the screen is unlocked, input in the last 2 min. */
  atMac(d = this.desktop()): boolean {
    return !!d && this.now() - d.at < FRESH_MS && !d.locked && d.idleS < IDLE_S;
  }

  /** The phone alert for this item may still go: the item is live, unseen, and its session is not on screen in front. */
  stillWanted(id: string, d = this.desktop()): boolean {
    const it = this.items.get(id);
    if (!it) return false;
    if (!d) return true;
    if (d.seen[id] !== undefined) return false;
    return !(this.now() - d.at < FRESH_MS && !d.locked && d.frontApp === ITERM && sameSession(d.focusedSession, it.sessionId));
  }

  add(item: AttentionItem): void {
    for (const [id, it] of this.items) if (it.sessionId === item.sessionId) this.items.delete(id);
    this.items.set(item.id, item);
    this.write();
  }

  /** Detail of a waiting item, filled in once the screen was read. */
  setDetail(id: string, detail: string | null): void {
    const it = this.items.get(id);
    if (!it || it.detail === detail) return;
    it.detail = detail;
    this.write();
  }

  /** Drops items whose session left that status (or is gone), and done items after 10 min. */
  sync(status: Map<string, string | null>): void {
    let changed = false;
    for (const [id, it] of this.items) {
      const st = status.get(it.sessionId);
      if (st !== it.kind || (it.kind === "done" && this.now() - it.since > DONE_KEEP_MS)) { this.items.delete(id); changed = true; }
    }
    if (changed) this.write();
  }

  list(): AttentionItem[] { return [...this.items.values()]; }

  private write(): void {
    const items = this.list().sort((a, b) => b.since - a.since);
    const body = JSON.stringify({ machine: this.machine, items });
    if (body === this.lastWritten) return;
    this.lastWritten = body;
    try {
      writeSecretFile(this.file, JSON.stringify({ v: 1, at: this.now(), machine: this.machine, pid: process.pid, items }) + "\n");
    } catch (e) {
      log.warn("attention.json not written", { err: String((e as Error).message).slice(0, 120) });
    }
  }

  /**
   * Follows desktop.json for Show requests (Clusty.app writes it at least every 5 s). A folder watch
   * reacts at once to Clusty's rename-into-place write. The 500 ms stat poll stays as the fallback for
   * when the folder watch cannot start or misses an event. A nonce runs once, so double triggers are fine.
   */
  watch(): void {
    if (this.watching) return;
    this.watching = true;
    this.write();
    fs.watchFile(this.desktopFile, { interval: 500 }, () => this.checkFocus());
    const name = path.basename(this.desktopFile);
    try {
      this.dirWatcher = fs.watch(path.dirname(this.desktopFile), (_ev, file) => {
        if (!file || String(file) === name) this.checkFocus();
      });
      this.dirWatcher.on("error", () => { this.dirWatcher?.close(); this.dirWatcher = null; });
      this.dirWatcher.unref();
    } catch { this.dirWatcher = null; }
  }

  /** A Show request runs once (new nonce), fresh, and only for a tab an item points at. */
  checkFocus(d = this.desktop()): void {
    const f = d?.focus;
    if (!f || f.nonce === this.lastNonce) return;
    this.lastNonce = f.nonce;
    if (Math.abs(this.now() - f.at) > FOCUS_FRESH_MS) return;
    if (!this.list().some((it) => it.tabId === f.tabId && it.canFocus)) return;
    this.onFocus?.(f.tabId);
  }

  stop(): void {
    if (this.watching) fs.unwatchFile(this.desktopFile);
    this.dirWatcher?.close();
    this.dirWatcher = null;
    this.watching = false;
    this.items.clear();
    try { fs.rmSync(this.file, { force: true }); } catch { /* ignore */ }
  }
}
