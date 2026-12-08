// Which Claude account a running Claude tab uses (ROUND3 decision 6), for tabs Pajama did not start
// too. The verified claude pid of the tab (Provenance), its CLAUDE_CONFIG_DIR (ps eww on macOS,
// /proc/<pid>/environ on Linux, own user only), and that folder's .claude.json `oauthAccount`
// (non-secret metadata). Never reads the Keychain, .credentials.json or any token.
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AccountOpts, listAccounts } from "../accounts.ts";

/** What the tree carries on a Claude session. No email: that comes only from `tab.account`. */
export interface TabAccount {
  /** Registry id, `main` for the default ~/.claude, null for a folder not in the registry. */
  id: string | null;
  label: string;
  /** "Max 5x", "Pro", … or null when unknown or not logged in. */
  plan: string | null;
  /** Stable per Claude account, the island's color (see hueOf), sRGB #rrggbb. Null only on the
   * start hint, before detection ran. */
  color: string | null;
}

export interface AccountDetails extends TabAccount {
  email: string | null;
  organizationName: string | null;
}

/**
 * The Mac island's hue for an account (mac/.../Accounts.swift `hue`): FNV-1a 64 over the UTF-8 seed,
 * mod 360. Seed: accountUuid, else email, else the config folder, else "main". Island and phone
 * must show the same color, so keep both in step.
 */
export function hueOf(seed: string): number {
  let h = 0xcbf29ce484222325n;
  for (const b of Buffer.from(seed, "utf8")) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  return Number(h % 360n) / 360;
}

/** HSB to sRGB `#rrggbb`, the island's Color(hue:, saturation: 0.62, brightness: 0.92). */
export function hsbHex(h: number, s = 0.62, v = 0.92): string {
  const i = Math.floor(h * 6) % 6;
  const f = h * 6 - Math.floor(h * 6);
  const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  const [r, g, b] = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i];
  return "#" + [r, g, b].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
}

export function colorOf(seed: string): string {
  return hsbHex(hueOf(seed));
}

/** Plain short text from a config file: printable ASCII and common letters, clipped. */
function plain(v: unknown, max = 80): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(/[^\p{L}\p{N} @._+()'&,-]/gu, "").trim().slice(0, max);
  return s || null;
}

/** "Max 5x" from a rate limit tier like default_claude_max_5x, else from organizationType. */
export function planOf(o: Record<string, unknown>): string | null {
  for (const t of [o.userRateLimitTier, o.organizationRateLimitTier]) {
    const m = typeof t === "string" ? /claude_max_(\d{1,3})x/.exec(t) : null;
    if (m) return `Max ${m[1]}x`;
  }
  const byType: Record<string, string> = { claude_max: "Max", claude_pro: "Pro", claude_team: "Team", claude_enterprise: "Enterprise" };
  return typeof o.organizationType === "string" ? byType[o.organizationType] ?? null : null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export type ExecFn = (file: string, args: string[]) => Promise<string>;
const run: ExecFn = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 3000, maxBuffer: 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out)));
});

/**
 * CLAUDE_CONFIG_DIR of a process of this user: the value, "" when unset, null when the process is
 * gone, another user's, or unreadable. macOS `ps eww` appends the environment to the command line,
 * so the last ` CLAUDE_CONFIG_DIR=` wins (a label only, never a security decision).
 */
export async function configDirOf(pid: number, o: { exec?: ExecFn; platform?: NodeJS.Platform; uid?: number; name?: string } = {}): Promise<string | null> {
  const uid = o.uid ?? process.getuid?.() ?? -1;
  // ROUND8 B: the same read for CODEX_HOME. Only an env var name from the bridge, never a client.
  const name = o.name && /^[A-Z_]{1,32}$/.test(o.name) ? o.name : "CLAUDE_CONFIG_DIR";
  if ((o.platform ?? process.platform) === "linux") {
    // init is never an agent. In a container it runs as the user (macOS: launchd is root's anyway).
    if (!Number.isInteger(pid) || pid <= 1) return null;
    try {
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      if (Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) !== uid) return null;
      const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      const hit = env.findLast((e) => e.startsWith(`${name}=`));
      return hit ? hit.slice(name.length + 1) : "";
    } catch { return null; }
  }
  try {
    const exec = o.exec ?? run;
    const owner = Number((await exec("/bin/ps", ["-o", "uid=", "-p", String(pid)])).trim());
    if (owner !== uid) return null;
    const line = (await exec("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)])).replace(/\n$/, "");
    const all = [...line.matchAll(new RegExp(` ${name}=(\\S*)`, "g"))];
    return all.length ? all[all.length - 1][1] : "";
  } catch { return null; }
}

interface CacheEntry { mtimeMs: number; size: number; at: number; oauth: Record<string, unknown> | null }

/** Detects and caches the account per session. `get` is synchronous for the tree. */
export class AccountDetector {
  private bySession = new Map<string, { pid: number; at: number; details: AccountDetails | null }>();
  private inFlight = new Set<string>();
  private files = new Map<string, CacheEntry>();
  private pidOf: (sessionId: string) => number | null;
  private onChange: () => void;
  private o: AccountOpts & { exec?: ExecFn; platform?: NodeJS.Platform; uid?: number; userHome?: string; now?: () => number; maxAgeMs?: number };

  constructor(pidOf: (sessionId: string) => number | null, onChange: () => void, o: AccountDetector["o"] = {}) {
    this.pidOf = pidOf;
    this.onChange = onChange;
    this.o = o;
  }

  private now(): number { return (this.o.now ?? Date.now)(); }

  /** The tree's view (no email), from the cache. */
  get(sessionId: string): TabAccount | null {
    const d = this.bySession.get(sessionId)?.details;
    return d ? { id: d.id, label: d.label, plan: d.plan, color: d.color } : null;
  }

  /** Starts detection for Claude sessions whose pid changed or whose result is old; forgets the rest. */
  refresh(claudeSessions: string[]): void {
    const live = new Set(claudeSessions);
    for (const sid of this.bySession.keys()) if (!live.has(sid)) this.bySession.delete(sid);
    for (const sid of claudeSessions) {
      const pid = this.pidOf(sid);
      if (!pid) continue;
      const cur = this.bySession.get(sid);
      // Re-checked every 30 s: /login in a running Claude switches the account.
      if (cur && cur.pid === pid && this.now() - cur.at < (this.o.maxAgeMs ?? 30_000)) continue;
      if (this.inFlight.has(sid)) continue;
      this.inFlight.add(sid);
      void this.detect(pid).then((details) => {
        this.inFlight.delete(sid);
        if (this.pidOf(sid) !== pid) return;
        const before = JSON.stringify(this.get(sid));
        this.bySession.set(sid, { pid, at: this.now(), details });
        if (JSON.stringify(this.get(sid)) !== before) this.onChange();
      }, () => { this.inFlight.delete(sid); });
    }
  }

  /** Fresh detection for one session, with the email (phone's tab details). */
  async details(sessionId: string): Promise<AccountDetails | null> {
    const pid = this.pidOf(sessionId);
    if (!pid) return null;
    const d = await this.detect(pid);
    this.bySession.set(sessionId, { pid, at: this.now(), details: d });
    return d;
  }

  async detect(pid: number): Promise<AccountDetails | null> {
    const raw = await configDirOf(pid, this.o);
    if (raw === null) return null;
    const home = this.o.userHome ?? os.homedir();
    let dir: string | null = null;
    if (raw) {
      if (!path.isAbsolute(raw)) return null; // relative to a cwd we do not know
      dir = path.resolve(raw);
      try { dir = fs.realpathSync.native(dir); } catch { /* compare as given */ }
    }
    const accounts = listAccounts(this.o);
    const defaultDir = path.join(home, ".claude");
    const reg = accounts.find((a) => a.dir !== null && a.dir === dir)
      ?? (dir === null || dir === defaultDir ? accounts[0] : undefined);
    const file = dir === null ? path.join(home, ".claude.json") : path.join(dir, ".claude.json");
    const oauth = this.oauthOf(file);
    const email = plain(oauth?.emailAddress, 120);
    return {
      id: reg?.id ?? null,
      label: reg ? reg.label : "Other account",
      plan: oauth ? planOf(oauth) : null,
      color: colorOf(str(oauth?.accountUuid) ?? str(oauth?.emailAddress) ?? (dir !== null && dir !== defaultDir ? dir : null) ?? "main"),
      email,
      organizationName: plain(oauth?.organizationName),
    };
  }

  /** `oauthAccount` of a .claude.json, re-parsed only when the file changed (it can be MBs). */
  private oauthOf(file: string): Record<string, unknown> | null {
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { this.files.delete(file); return null; }
    if (!st.isFile()) return null; // a FIFO or device would block the event loop
    const hit = this.files.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.oauth;
    let oauth: Record<string, unknown> | null = null;
    try {
      if (st.size <= 64 * 1024 * 1024) {
        const o = (JSON.parse(fs.readFileSync(file, "utf8")) as { oauthAccount?: unknown })?.oauthAccount;
        oauth = o && typeof o === "object" && !Array.isArray(o) ? o as Record<string, unknown> : null;
      }
    } catch { oauth = null; }
    this.files.set(file, { mtimeMs: st.mtimeMs, size: st.size, at: this.now(), oauth });
    return oauth;
  }
}

