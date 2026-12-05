// Server health (the "Server" tab in the app), an optional feature. A separate checker (for example
// server-monitor/check.py on a systemd timer) writes state.json and appends events.jsonl in one
// folder. The bridge only reads them: it never runs checks and never lets the phone run anything.
// Folder: $PAJAMA_MONITOR_DIR, else config.json `monitorDir`. No folder configured, or no state.json
// in it = no `health` feature.
import fs from "node:fs";
import path from "node:path";

export interface HealthCheck { service: string; check: string; ok: boolean; detail: string }
export type HealthKind = "down" | "up" | "update" | "signin" | "signin_new";
export interface HealthEvent { time: string; service: string; check: string; level: "ok" | "problem" | "info"; text: string; kind?: HealthKind }
export interface HealthReport { time: string | null; ok: boolean; checks: HealthCheck[]; events: HealthEvent[] }

export const MAX_EVENTS = 300;
const MAX_TEXT = 200;
const POLL_MS = 15_000;


const str = (v: unknown, max = MAX_TEXT): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, max) : "");
const LEVELS = new Set(["ok", "problem", "info"]);
const KINDS = new Set(["down", "up", "update", "signin", "signin_new"]);
/** Service and check names go into push titles: plain tokens only, else a fixed word. */
const token = (v: string, fallback: string): string => (/^[A-Za-z0-9_.-]{1,40}$/.test(v) ? v : fallback);

/** state.json -> checks. Anything malformed is dropped, never thrown. */
export function parseState(text: string): { time: string | null; checks: HealthCheck[] } {
  try {
    const j = JSON.parse(text);
    const raw = j && typeof j.checks === "object" && j.checks ? j.checks : {};
    const checks: HealthCheck[] = [];
    for (const [key, v] of Object.entries(raw as Record<string, Record<string, unknown>>)) {
      if (!v || typeof v !== "object") continue;
      const service = str(v.service, 40) || key.split(".")[0] || "server";
      const check = str(v.check, 60) || key.split(".").slice(1).join(".") || key;
      checks.push({ service, check, ok: v.ok === true, detail: str(v.detail) });
    }
    return { time: str(j?.time, 40) || null, checks };
  } catch {
    return { time: null, checks: [] };
  }
}

/** events.jsonl -> the newest `max` events, oldest first. Bad lines are skipped. */
export function parseEvents(text: string, max = MAX_EVENTS): HealthEvent[] {
  const out: HealthEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (!e || !LEVELS.has(e.level)) continue;
      out.push({ time: str(e.time, 40), service: str(e.service, 40), check: str(e.check, 60), level: e.level, text: str(e.text),
        ...(KINDS.has(e.kind) ? { kind: e.kind } : {}) });
    } catch { /* skip */ }
  }
  return out.slice(-max);
}

/** Reads at most the last `bytes` of a file (events.jsonl only grows). */
function tail(file: string, bytes = 256 * 1024): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const s = buf.toString("utf8");
    return start > 0 ? s.slice(s.indexOf("\n") + 1) : s;
  } finally {
    fs.closeSync(fd);
  }
}

export class HealthWatcher {
  private dir: string | null;
  private report: HealthReport = { time: null, ok: true, checks: [], events: [] };
  private sig = "";
  private timer: NodeJS.Timeout | null = null;
  private onChange: (r: HealthReport, fresh: HealthEvent[]) => void;
  private primed = false;

  /** `dir` null (no monitor configured) = the feature stays off and nothing is ever read. */
  constructor(onChange: (r: HealthReport, fresh: HealthEvent[]) => void, dir: string | null) {
    this.onChange = onChange;
    this.dir = dir;
  }

  /** True when a checker writes into the folder, the `health` feature in hello. */
  get available(): boolean { return this.dir !== null && fs.existsSync(path.join(this.dir, "state.json")); }

  current(): HealthReport { return this.report; }

  start(): void {
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Re-reads when either file changed. The first read only records, it never reports fresh events. */
  poll(): void {
    if (this.dir === null) return;
    const sf = path.join(this.dir, "state.json");
    const ef = path.join(this.dir, "events.jsonl");
    let sig = "";
    try {
      const a = fs.statSync(sf);
      const b = fs.existsSync(ef) ? fs.statSync(ef) : null;
      sig = `${a.mtimeMs}:${a.size}:${b?.mtimeMs ?? 0}:${b?.size ?? 0}`;
    } catch {
      return;
    }
    if (sig === this.sig) return;
    this.sig = sig;
    let state = { time: null as string | null, checks: [] as HealthCheck[] };
    let events: HealthEvent[] = [];
    try { state = parseState(fs.readFileSync(sf, "utf8")); } catch { /* keep empty */ }
    try { if (fs.existsSync(ef)) events = parseEvents(tail(ef)); } catch { /* keep empty */ }
    const before = this.report.events;
    const lastBefore = before.length ? JSON.stringify(before[before.length - 1]) : null;
    let fresh: HealthEvent[] = [];
    if (this.primed) {
      const at = lastBefore ? events.map((e) => JSON.stringify(e)).lastIndexOf(lastBefore) : -1;
      fresh = at >= 0 ? events.slice(at + 1) : events.slice(-20);
    }
    this.primed = true;
    this.report = { time: state.time, ok: state.checks.every((c) => c.ok), checks: state.checks, events };
    this.onChange(this.report, fresh);
  }
}

/**
 * Hours (in the configured `quietHoursTimeZone`, default this machine's zone) when server alerts
 * arrive silently: no sound, no breaking through Focus.
 */
export const QUIET_FROM = 23;
export const QUIET_TO = 7;

/** This machine's IANA time zone. */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function isQuietHour(now: Date, tz = systemTimeZone()): boolean {
  const h = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz }).format(now));
  return h >= QUIET_FROM || h < QUIET_TO;
}

export interface HealthAlert { key: string; title: string; body: string; collapseId: string; quiet: boolean }

/**
 * The push for one new event, or null. Text is fixed wording plus the service and check names (plain
 * tokens): nothing from a log or a check's detail ever leaves in a push. The detail stays in the app,
 * behind the authenticated connection. Only confirmed changes alert (the checker waits for 2 runs).
 */
export function healthAlert(e: HealthEvent, now = new Date(), tz = systemTimeZone()): HealthAlert | null {
  const service = token(e.service, "server");
  const check = token(e.check, "check").replace(/_/g, " ");
  const quiet = isQuietHour(now, tz);
  const kind = e.kind ?? (e.level === "problem" ? "down" : undefined);
  const id = `health-${service}-${token(e.check, "check")}`.slice(0, 64);
  if (kind === "down") return { key: `health:${service}:${e.check}`, title: `${service} needs care`, body: `The ${check} check is failing.`, collapseId: id, quiet };
  if (kind === "up") return { key: `health-up:${service}:${e.check}`, title: `${service} is back`, body: `The ${check} check works again.`, collapseId: id, quiet };
  if (kind === "signin_new") return { key: `health-signin:${Date.now()}`, title: `${service.charAt(0).toUpperCase()}${service.slice(1)}: new device signed in`, body: "Open Clusty to see which account and device.", collapseId: "health-signin", quiet };
  return null;
}
