// Full-desktop fallback (docs/ROUND7.md Part B item 1): the phone opens screens://<host> or
// vnc://<host> only when macOS Screen Sharing really listens on 5900. Checked with lsof like
// ports.ts. Screen Sharing is socket-activated by launchd (root), whose sockets a user's lsof
// cannot see, so `netstat -an` (all sockets, no pids) is the fallback. Cached for 60 s.
import { execFile } from "node:child_process";
import { listenerPids } from "../server/ports.ts";

export const SCREEN_SHARING_PORT = 5900;
export const DESKTOP_RECHECK_MS = 60_000;

/** True if `netstat -anp tcp` shows a LISTEN socket on `port` (any address). */
export function netstatListens(out: string, port: number): boolean {
  const re = new RegExp(`^tcp[46]*\\s+\\d+\\s+\\d+\\s+\\S*[.:]${port}\\s+\\S+\\s+LISTEN\\b`);
  return out.split("\n").some((l) => re.test(l.trim()));
}

function netstat(): Promise<string> {
  return new Promise((resolve) => {
    execFile("/usr/sbin/netstat", ["-anp", "tcp"], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (_e, out) => resolve(String(out ?? "")));
  });
}

export async function screenSharingListens(port = SCREEN_SHARING_PORT): Promise<boolean> {
  if ((await listenerPids(port).catch(() => [])).length) return true;
  return netstatListens(await netstat(), port);
}

/** A cached yes/no that re-checks at most every `ttlMs`, in the background, never blocking a reader. */
export class DesktopProbe {
  private value = false;
  private checkedAt = -Infinity;
  private running: Promise<boolean> | null = null;
  private check: () => Promise<boolean>;
  private ttlMs: number;
  private now: () => number;

  constructor(check: () => Promise<boolean> = () => screenSharingListens(), ttlMs = DESKTOP_RECHECK_MS, now: () => number = Date.now) {
    this.check = check;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** The last answer. Starts a re-check when it is older than the TTL. */
  available(): boolean {
    if (this.now() - this.checkedAt >= this.ttlMs) void this.refresh();
    return this.value;
  }

  refresh(): Promise<boolean> {
    if (this.running) return this.running;
    this.checkedAt = this.now();
    this.running = this.check().catch(() => false).then((v) => { this.value = v; this.running = null; return v; });
    return this.running;
  }
}
