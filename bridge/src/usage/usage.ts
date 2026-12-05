// Usage per account (ROUND3), from the files the status-line script writes. Only as fresh as the
// last status update of a Claude session on that account, so every entry carries `updatedAt`.
// Never calls an API and never reads a token.
import fs from "node:fs";
import path from "node:path";
import { pajamaHome } from "../config.ts";
import { type Account, type AccountOpts, listAccounts } from "../accounts.ts";

export interface UsageWindow {
  /** Percent of the limit used, 0 to 100 (can exceed 100 when over). */
  pct: number;
  /** ms since epoch. Absent when Claude Code did not send one. */
  resetsAt?: number;
}

export interface AccountUsage {
  id: string;
  label: string;
  fiveHour?: UsageWindow;
  sevenDay?: UsageWindow;
  /** ms since epoch of the status update the numbers come from. Absent: no data yet. */
  updatedAt?: number;
}

export const usageDir = (home = pajamaHome()) => path.join(home, "usage");

function win(v: unknown): UsageWindow | undefined {
  if (!v || typeof v !== "object") return undefined;
  const { used_percentage: p, resets_at: r } = v as Record<string, unknown>;
  const pct = Number(p);
  if (typeof p !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 1000) return undefined;
  const resetsAt = typeof r === "number" && Number.isFinite(r) && r > 0 && r < 1e11 ? Math.floor(r) * 1000 : undefined;
  return { pct: Math.round(pct * 10) / 10, ...(resetsAt ? { resetsAt } : {}) };
}

/** One entry per account, in registry order. A missing or malformed file gives an entry without numbers. */
export function readUsage(accounts: Account[], home = pajamaHome()): AccountUsage[] {
  return accounts.map((a) => {
    const base: AccountUsage = { id: a.id, label: a.label };
    let raw: unknown;
    try {
      const file = path.join(usageDir(home), `${a.id}.json`);
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 64 * 1024) return base; // a FIFO would block the event loop
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch { return base; }
    if (!raw || typeof raw !== "object") return base;
    const { rate_limits: rl, ts } = raw as Record<string, unknown>;
    const r = rl && typeof rl === "object" ? rl as Record<string, unknown> : {};
    const fiveHour = win(r.five_hour);
    const sevenDay = win(r.seven_day);
    const updatedAt = typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : undefined;
    if (!fiveHour && !sevenDay) return base;
    return { ...base, ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}), ...(updatedAt ? { updatedAt } : {}) };
  });
}

/**
 * Calls `onChange(accounts)` when the usage of any account (or the account list) changed. Watches the
 * usage folder (debounced) and re-reads on `poll()` too, since fs.watch can miss events.
 */
export class UsageWatcher {
  private watcher: fs.FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private last = "";
  private o: AccountOpts & { debounceMs?: number };
  private onChange: (u: AccountUsage[]) => void;

  constructor(onChange: (u: AccountUsage[]) => void, o: AccountOpts & { debounceMs?: number } = {}) {
    this.onChange = onChange;
    this.o = o;
  }

  current(): AccountUsage[] {
    return readUsage(listAccounts(this.o), this.o.home);
  }

  start(): void {
    const dir = usageDir(this.o.home);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.last = JSON.stringify(this.current());
    try {
      this.watcher = fs.watch(dir, () => this.schedule());
      this.watcher.on("error", () => { this.watcher?.close(); this.watcher = null; });
    } catch { /* poll() still works */ }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Re-read now, push if changed. */
  poll(): void {
    const u = this.current();
    const j = JSON.stringify(u);
    if (j === this.last) return;
    this.last = j;
    this.onChange(u);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.poll(); }, this.o.debounceMs ?? 300);
  }
}
