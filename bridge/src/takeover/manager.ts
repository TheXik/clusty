// Taking over one Chrome tab from the phone (docs/ROUND7.md Part B, PLAN.md "Takeover").
// Offers come from `pajama takeover offer` (via "cli") or the bridge itself (via "agent", only for a
// tab another tool such as Claude in Chrome drives). A phone accepts with a Face ID signature
// (approval key) over (id, origin, tabId), which the bridge AND the extension verify. Then it gets
// JPEG frames and sends taps and typing back. Rules enforced here, and again in the extension: one
// viewer, single-use id valid 10 min, 3 min hard limit, 30 s idle timeout, the offered origin (plus
// listed same-site redirects by the Public Suffix List) only, input methods with exact params only.
// The socket peer claiming to be the extension is checked as a process (peer.ts), never trusted.
// Frames and text are never logged or stored: the audit gets type, origin and duration only.
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type net from "node:net";
import { audit, log } from "../log.ts";
import {
  allowedOrigins, bridgeAllowed, composeCommand, encodeFrame, FOCUS_KINDS, type FocusKind, type FrameMeta, isReason, jpegSize,
  keyCommands, originOf, type Reason, sameSite, scrollCommand, siteLabel, tapCommands, textCommand, type Cmd,
} from "./cdp.ts";
import { atomicWrite, loadHostPolicy, privateDir } from "./install.ts";
import { listenLink, Peer, socketStillOurs } from "./link.ts";
import { checkHostProcess, peerPid } from "./peer.ts";
import { takeoverMessage } from "../../../chrome/clusty-takeover/policy.js";

export const TOKEN_TTL_MS = 10 * 60_000;
export const HARD_LIMIT_MS = 3 * 60_000;
export const IDLE_MS = 30_000;
/** Above this many queued bytes on the phone socket, frames wait (the latest one wins). */
export const HIGH_WATER = 512 * 1024;
export const OFFERS_PER_MIN = 3;
export const PUSH_PER_SITE_MS = 2 * 60_000;
export const END_REASONS = ["done", "failed", "timeout", "navigated", "cancelled", "disconnected"] as const;
export type EndReason = (typeof END_REASONS)[number];
export { takeoverMessage };

export class TakeoverError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** A phone connection, structurally the server's Conn. */
export interface Viewer {
  deviceId: string | null;
  authed: boolean;
  ws: { readyState: number; bufferedAmount: number; send(data: Buffer, opts: { binary: boolean }, cb?: (err?: Error) => void): void };
  send(obj: unknown): void;
}

export interface TakeoverHooks {
  /** Approval-key signature over `message` (UTF-8), with the server's per-device limiter. */
  verifyAccept(v: Viewer, message: string, sig: unknown): boolean;
  /** Authenticated and the device holds an approval key. */
  eligible(v: Viewer): boolean;
  viewers(): Iterable<Viewer>;
  /** APNs alert (fixed wording plus the site). */
  push?(key: string, title: string, body: string): void;
}

/** How a native host peer is judged: null = genuine, else the reason. The default checks the process. */
export type PeerCheck = (p: Peer) => Promise<string | null>;

export const defaultPeerCheck: PeerCheck = async (p) => {
  const pid = await peerPid(p.sock);
  if (!pid) return "cannot resolve the peer process";
  return checkHostProcess(pid, loadHostPolicy());
};

export interface TakeoverOptions {
  sockPath?: string;
  /** Where the bridge keeps the token the native host checks (0600, in a 0700 folder). */
  tokenPath?: string;
  /** chrome-extension://<id>/ the native host must report. Empty = not checked. */
  extensionOrigin?: string;
  checkPeer?: PeerCheck;
  tokenTtlMs?: number;
  hardLimitMs?: number;
  idleMs?: number;
  focusDelayMs?: number;
  highWater?: number;
  offersPerMin?: number;
  now?: () => number;
}

/** The stable entry point for the CLI and for Yap Lord's trigger (PLAN.md "Takeover"). */
export interface OfferRequest {
  /** A Chrome tab id. Absent: the active tab of the last focused window. */
  tabId?: number;
  /** sign_in | captcha | two_factor | other. Absent: sign_in. */
  reason?: Reason;
  /** Same-site origins the sign-in may redirect through (max 8). */
  allow?: string[];
  /** "agent" (default) needs a tab another tool drives. "cli" is `pajama takeover offer`. */
  via?: "agent" | "cli";
}

export interface OfferResult {
  id: string; origin: string; site: string; tabId: number; title: string; reason: Reason; allow: string[]; otherDebugger: boolean; expiresAt: number;
}

interface Takeover {
  id: string;
  tabId: number;
  origin: string;
  site: string;
  allowed: string[];
  title: string;
  reason: Reason;
  otherDebugger: boolean;
  expiresAt: number;
  state: "offered" | "starting" | "active" | "ended";
  viewer: Viewer | null;
  deviceId: string | null;
  startedAt: number;
  currentOrigin: string;
  seq: number;
  meta: FrameMeta | null;
  pending: Buffer | null;
  sending: boolean;
  retry: NodeJS.Timeout | null;
  lastFocus: FocusKind | null;
  timers: Set<NodeJS.Timeout>;
  idle: NodeJS.Timeout | null;
}

/** Control, bidi and invisible characters out, clipped. For page titles. */
export function cleanLabel(v: unknown, max = 120): string {
  return String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

const PUSH_BODY: Record<Reason, (site: string) => string> = {
  sign_in: (s) => `Sign in to ${s}`,
  captcha: (s) => `Solve a check on ${s}`,
  two_factor: (s) => `Enter a code for ${s}`,
  other: (s) => `Take over ${s}`,
};

const unref = (t: NodeJS.Timeout): NodeJS.Timeout => { t.unref?.(); return t; };
const hmac = (key: Buffer, msg: string) => crypto.createHmac("sha256", key).update(msg).digest("hex");
const sameHex = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export class TakeoverManager extends EventEmitter {
  private hooks: TakeoverHooks;
  private o: {
    sockPath?: string; tokenPath?: string; extensionOrigin: string; checkPeer: PeerCheck; tokenTtlMs: number; hardLimitMs: number;
    idleMs: number; focusDelayMs: number; highWater: number; offersPerMin: number; now: () => number;
  };
  private all = new Map<string, Takeover>();
  private ext: Peer | null = null;
  /** A native host is being verified: no second one may start meanwhile. */
  private extPending = false;
  private server: net.Server | null = null;
  private ino: number | null = null;
  private watch: NodeJS.Timeout | null = null;
  /** The HMAC key is the token file's exact bytes (64 hex characters), as the native host reads them. */
  private token: Buffer = Buffer.from(crypto.randomBytes(32).toString("hex"), "utf8");
  private offerTimes: number[] = [];
  private pushedAt = new Map<string, number>();

  constructor(hooks: TakeoverHooks, opts: TakeoverOptions = {}) {
    super();
    this.hooks = hooks;
    this.o = {
      sockPath: opts.sockPath, tokenPath: opts.tokenPath, extensionOrigin: opts.extensionOrigin ?? "", checkPeer: opts.checkPeer ?? defaultPeerCheck,
      tokenTtlMs: opts.tokenTtlMs ?? TOKEN_TTL_MS, hardLimitMs: opts.hardLimitMs ?? HARD_LIMIT_MS, idleMs: opts.idleMs ?? IDLE_MS,
      focusDelayMs: opts.focusDelayMs ?? 250, highWater: opts.highWater ?? HIGH_WATER, offersPerMin: opts.offersPerMin ?? OFFERS_PER_MIN, now: opts.now ?? Date.now,
    };
  }

  async start(): Promise<void> {
    if (!this.o.sockPath) return;
    if (process.env.PAJAMA_TAKEOVER_TEST_CHROME) log.warn("takeover: PAJAMA_TAKEOVER_TEST_CHROME accepts an unsigned test browser as the native host parent");
    if (this.o.tokenPath) {
      privateDir(path.dirname(this.o.tokenPath));
      atomicWrite(this.o.tokenPath, this.token, 0o600);
    }
    const { server, ino } = await listenLink(this.o.sockPath, (p) => this.attachPeer(p));
    this.server = server;
    this.ino = ino;
    // Like hooks.sock: the socket must stay ours, mode 0600 in a 0700 folder, re-checked every 30 s.
    this.watch = unref(setInterval(() => this.checkSocket(), 30_000));
  }

  /** False (and takeover off until restart) when the socket was replaced or removed. */
  checkSocket(): boolean {
    if (!this.o.sockPath || this.ino === null) return false;
    if (socketStillOurs(this.o.sockPath, this.ino)) return true;
    log.warn("takeover socket was replaced or removed, takeover off until restart");
    audit("takeover.socket_replaced", {});
    this.stop(false);
    return false;
  }

  stop(unlink = true): void {
    for (const t of [...this.all.values()]) this.end(t, "disconnected");
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    this.ext?.close();
    this.ext = null;
    this.server?.close();
    this.server = null;
    if (unlink && this.o.sockPath && this.ino !== null) {
      try { if (fs.lstatSync(this.o.sockPath).ino === this.ino) fs.unlinkSync(this.o.sockPath); } catch { /* gone */ }
    }
    this.ino = null;
    if (this.o.tokenPath) fs.rmSync(this.o.tokenPath, { force: true });
  }

  get extensionConnected(): boolean { return !!this.ext && !this.ext.closed; }

  /** The tab a phone is driving right now (the agent must leave it alone), else null. */
  activeTab(): number | null {
    for (const t of this.all.values()) if (t.state === "active" || t.state === "starting") return t.tabId;
    return null;
  }

  // ---------- socket peers ----------

  /** The first message names the peer. An extension claim is checked, never believed. */
  attachPeer(p: Peer): void {
    const first = (m: Record<string, unknown>) => {
      p.off("message", first);
      if (m.t === "hello" && m.role === "cli") {
        p.role = "cli";
        p.on("message", (x) => void this.onCli(p, x));
        return;
      }
      if (m.t !== "hello" || m.role !== "extension") { p.close(); return; }
      void this.admitExtension(p, m);
    };
    p.on("message", first);
  }

  private async admitExtension(p: Peer, m: Record<string, unknown>): Promise<void> {
    const refuse = (why: string) => {
      log.warn("takeover: native host refused", { why });
      audit("takeover.peer_refused", { why });
      p.close();
    };
    // A live extension is never replaced by a newcomer (it reconnects only after its own socket closed).
    if (this.extensionConnected || this.extPending) return refuse("an extension is already connected");
    if (this.o.extensionOrigin && m.origin !== this.o.extensionOrigin) return refuse("unknown extension id");
    const nonce = typeof m.nonce === "string" && /^[0-9a-f]{64}$/.test(m.nonce) ? m.nonce : "";
    if (!nonce || !sameHex(String(m.proof ?? ""), hmac(this.token, `host|${nonce}`))) return refuse("bad host proof");
    this.extPending = true;
    let why: string | null;
    try {
      why = await this.o.checkPeer(p);
    } catch {
      why = "peer check failed";
    } finally {
      this.extPending = false;
    }
    if (why) return refuse(why);
    if (p.closed || this.extensionConnected) return refuse("an extension is already connected");
    p.role = "extension";
    p.send({ t: "hello.ok", proof: hmac(this.token, `bridge|${nonce}`) });
    this.setExtension(p);
  }

  private setExtension(p: Peer): void {
    this.ext = p;
    log.info("takeover: Clusty connected");
    p.on("message", (m) => this.onExtension(m));
    p.on("close", () => {
      if (this.ext !== p) return;
      this.ext = null;
      log.info("takeover: Clusty disconnected");
      for (const t of this.all.values()) if (t.state !== "offered") this.end(t, "disconnected", false);
    });
  }

  private async onCli(p: Peer, m: Record<string, unknown>): Promise<void> {
    const rid = m.rid;
    try {
      if (m.t !== "offer") throw new TakeoverError("unknown request", "E_BAD_REQUEST");
      const tabId = m.tabId === undefined || m.tabId === null ? undefined : Number(m.tabId);
      if (m.reason !== undefined && !isReason(m.reason)) throw new TakeoverError("reason must be sign_in, captcha, two_factor or other", "E_BAD_REQUEST");
      const allow = m.allow === undefined ? undefined : Array.isArray(m.allow) ? m.allow.map(String) : null;
      if (allow === null) throw new TakeoverError("allow must be a list of origins", "E_BAD_REQUEST");
      const o = await this.offer({ tabId, reason: m.reason as Reason | undefined, allow, via: "cli" });
      p.send({ t: "reply", rid, ok: true, ...o });
    } catch (e) {
      p.send({ t: "reply", rid, ok: false, error: String((e as Error).message).slice(0, 200) });
    }
  }

  private onExtension(m: Record<string, unknown>): void {
    const t = typeof m.sid === "string" ? this.all.get(m.sid) : undefined;
    switch (m.t) {
      case "frame": if (t && (t.state === "active" || t.state === "starting")) this.onFrame(t, m); return;
      case "origin": {
        if (!t || t.state === "ended") return;
        const o = originOf(m.origin);
        if (!o || !t.allowed.includes(o)) { this.end(t, "navigated"); return; }
        if (o !== t.currentOrigin) {
          t.currentOrigin = o;
          t.viewer?.send({ t: "takeover.origin", id: t.id, origin: o });
        }
        return;
      }
      case "ended": {
        if (!t) return;
        const r = (END_REASONS as readonly string[]).includes(String(m.reason)) ? (m.reason as EndReason) : "cancelled";
        this.end(t, r, false);
        return;
      }
      default: return;
    }
  }

  // ---------- offers ----------

  /** Stable signature, see OfferRequest. Throws TakeoverError with a code. */
  async offer(o: OfferRequest = {}): Promise<OfferResult> {
    const ext = this.ext;
    if (!ext || ext.closed) throw new TakeoverError("Clusty Takeover is not connected (load the extension, run pajama takeover install)", "E_TAKEOVER_NO_EXTENSION");
    if (o.tabId !== undefined && !(Number.isInteger(o.tabId) && o.tabId >= 0)) throw new TakeoverError("tabId is invalid", "E_BAD_REQUEST");
    const reason: Reason = o.reason === undefined ? "sign_in" : isReason(o.reason) ? o.reason : (() => { throw new TakeoverError("reason must be sign_in, captcha, two_factor or other", "E_BAD_REQUEST"); })();
    const via = o.via === "cli" ? "cli" : "agent";
    const now = this.o.now();
    this.offerTimes = this.offerTimes.filter((x) => now - x < 60_000);
    if (this.offerTimes.length >= this.o.offersPerMin) throw new TakeoverError("too many takeover offers, wait a minute", "E_TAKEOVER_RATE");
    this.offerTimes.push(now);
    const extra = o.allow === undefined ? [] : Array.isArray(o.allow) ? o.allow.slice(0, 8) : null;
    if (!extra) throw new TakeoverError("allow must be a list of origins", "E_BAD_REQUEST");
    const r = await ext.request({ t: "tab.info", ...(o.tabId !== undefined ? { tabId: o.tabId } : {}) });
    const tab = (r.tab ?? {}) as Record<string, unknown>;
    const origin = originOf(tab.origin);
    const site = siteLabel(origin);
    if (!origin || !site || !Number.isInteger(tab.tabId)) throw new TakeoverError("that tab is not on an https page", "E_TAKEOVER_ORIGIN");
    const otherDebugger = tab.otherDebugger === true;
    if (via === "agent" && !otherDebugger) throw new TakeoverError("the agent can only offer a tab Claude is driving", "E_TAKEOVER_NOT_DRIVEN");
    for (const a of extra) {
      if (!originOf(a) || !sameSite(a, origin)) throw new TakeoverError("allow lists only same-site https origins", "E_TAKEOVER_ALLOW");
    }
    const t: Takeover = {
      id: crypto.randomBytes(16).toString("base64url"), tabId: tab.tabId as number, origin, site, allowed: allowedOrigins(origin, extra),
      title: cleanLabel(tab.title), reason, otherDebugger, expiresAt: now + this.o.tokenTtlMs,
      state: "offered", viewer: null, deviceId: null, startedAt: 0, currentOrigin: origin, seq: 0, meta: null,
      pending: null, sending: false, retry: null, lastFocus: null, timers: new Set(), idle: null,
    };
    this.all.set(t.id, t);
    this.timer(t, this.o.tokenTtlMs, () => { if (t.state === "offered") this.end(t, "timeout"); });
    const wire = this.offerWire(t);
    for (const v of this.hooks.viewers()) if (this.hooks.eligible(v)) v.send(wire);
    if (now - (this.pushedAt.get(site) ?? -Infinity) >= PUSH_PER_SITE_MS) {
      this.pushedAt.set(site, now);
      this.hooks.push?.(`takeover:${t.id}`, "Claude needs you", PUSH_BODY[reason](site));
    }
    audit("takeover.offer", { origin });
    log.info("takeover offered", { origin });
    return { id: t.id, origin, site, tabId: t.tabId, title: t.title, reason, allow: t.allowed.slice(1), otherDebugger, expiresAt: t.expiresAt };
  }

  private offerWire(t: Takeover): Record<string, unknown> {
    return {
      t: "takeover.offer", id: t.id, origin: t.origin, site: t.site, tabId: t.tabId, title: t.title, reason: t.reason,
      allow: t.allowed.slice(1), otherDebugger: t.otherDebugger, expiresAt: t.expiresAt,
    };
  }

  /** A phone that authenticates after the offer still sees it. */
  onAuthed(v: Viewer): void {
    if (!this.hooks.eligible(v)) return;
    for (const t of this.all.values()) if (t.state === "offered" && t.expiresAt > this.o.now()) v.send(this.offerWire(t));
  }

  // ---------- phone requests ----------

  async handle(v: Viewer, m: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!v.authed || !this.hooks.eligible(v)) throw new TakeoverError("takeover needs a paired device with an approval key", "E_TAKEOVER_DEVICE");
    if (typeof m.id !== "string" || m.id.length > 64) throw new TakeoverError("id is invalid", "E_BAD_REQUEST");
    if (m.t === "takeover.accept") return this.accept(v, m.id, m.sig, m.shared);
    const t = this.mine(v, m.id);
    switch (m.t) {
      case "takeover.tap": await this.input(t, tapCommands(m.nx, m.ny, t.meta), true); return {};
      case "takeover.scroll": await this.input(t, wrap(scrollCommand(m.nx, m.ny, m.dy, t.meta)), false); return {};
      case "takeover.text": await this.input(t, wrap(textCommand(m.s)), false); return {};
      case "takeover.key": await this.input(t, keyCommands(m.name), m.name === "Tab" || m.name === "Enter"); return {};
      case "takeover.compose": await this.input(t, wrap(composeCommand(m.s, m.selStart, m.selEnd)), false); return {};
      case "takeover.done": {
        if (typeof m.ok !== "boolean") throw new TakeoverError("ok must be a boolean", "E_BAD_REQUEST");
        this.end(t, m.ok ? "done" : "failed");
        return {};
      }
      default: throw new TakeoverError(`unknown type ${String(m.t).slice(0, 40)}`, "E_BAD_REQUEST");
    }
  }

  private async accept(v: Viewer, id: string, sig: unknown, sharedRaw: unknown): Promise<Record<string, unknown>> {
    if (sharedRaw !== undefined && typeof sharedRaw !== "boolean") throw new TakeoverError("shared must be a boolean", "E_BAD_REQUEST");
    const shared = sharedRaw === true;
    const t = this.all.get(id);
    if (!t || t.state !== "offered" || t.expiresAt <= this.o.now()) throw new TakeoverError("unknown, used or expired takeover", "E_TAKEOVER_GONE");
    // Claude in Chrome (or DevTools) keeps driving this tab: refused unless the user confirmed sharing it.
    if (t.otherDebugger && !shared) throw new TakeoverError("another tool is controlling this tab, confirm to share control", "E_TAKEOVER_OTHER_DEBUGGER");
    for (const o of this.all.values()) if (o.state === "starting" || o.state === "active") throw new TakeoverError("another takeover is running", "E_TAKEOVER_BUSY");
    const ext = this.ext;
    if (!ext || ext.closed) throw new TakeoverError("Clusty Takeover is not connected", "E_TAKEOVER_NO_EXTENSION");
    // Single use from here on: a bad signature burns the id too.
    t.state = "starting";
    if (!this.hooks.verifyAccept(v, takeoverMessage(id, t.origin, t.tabId, t.expiresAt, shared), sig)) {
      audit("takeover.bad_signature", { origin: t.origin });
      this.end(t, "cancelled", false);
      throw new TakeoverError("takeover.accept needs a fresh approval-key signature", "E_TAKEOVER_SIG");
    }
    t.viewer = v;
    t.deviceId = v.deviceId;
    try {
      // The extension checks the same signature itself against the keys pinned at install.
      await ext.request({ t: "start", sid: t.id, tabId: t.tabId, origin: t.origin, allow: t.allowed.slice(1), expiresAt: t.expiresAt, shared, sig });
    } catch (e) {
      const msg = String((e as Error).message);
      this.end(t, "failed"); // a timed-out start may still have attached: always send stop
      if (msg.includes("E_OTHER_DEBUGGER")) throw new TakeoverError("another tool is controlling this tab, confirm to share control", "E_TAKEOVER_OTHER_DEBUGGER");
      if (msg.includes("E_SIGNATURE")) throw new TakeoverError("the extension refused the signature (run pajama takeover install after pairing)", "E_TAKEOVER_SIG");
      throw new TakeoverError(`could not start: ${msg.slice(0, 120)}`, "E_TAKEOVER_FAILED");
    }
    if (t.state !== "starting") throw new TakeoverError("the takeover ended while starting", "E_TAKEOVER_GONE");
    t.state = "active";
    t.startedAt = this.o.now();
    this.timer(t, this.o.hardLimitMs, () => this.end(t, "timeout"));
    this.touch(t);
    audit("takeover.accept", { origin: t.origin });
    log.info("takeover started", { origin: t.origin });
    this.emit("active", { tabId: t.tabId });
    v.send({ t: "takeover.origin", id: t.id, origin: t.currentOrigin });
    this.probeFocus(t);
    return { id: t.id, origin: t.origin, endsAt: t.startedAt + this.o.hardLimitMs };
  }

  /** The running takeover with this id, only for the phone that accepted it. */
  private mine(v: Viewer, id: string): Takeover {
    const t = this.all.get(id);
    if (!t || t.state !== "active") throw new TakeoverError("no such running takeover", "E_TAKEOVER_GONE");
    if (t.viewer !== v) throw new TakeoverError("another phone is viewing this takeover", "E_TAKEOVER_NOT_VIEWER");
    return t;
  }

  private async input(t: Takeover, cmds: Cmd[] | null, probe: boolean): Promise<void> {
    if (!cmds) throw new TakeoverError("bad input", "E_BAD_REQUEST");
    if (!t.allowed.includes(t.currentOrigin)) {
      this.end(t, "navigated");
      throw new TakeoverError("the tab left the offered origin", "E_TAKEOVER_NAVIGATED");
    }
    this.touch(t);
    for (const c of cmds) {
      if (!bridgeAllowed(c)) throw new TakeoverError("refused", "E_BAD_REQUEST");
      const ext = this.ext;
      if (!ext || t.state !== "active") throw new TakeoverError("the takeover ended", "E_TAKEOVER_GONE");
      try {
        await ext.request({ t: "cdp", sid: t.id, method: c.method, params: c.params });
      } catch {
        // Never echo params: they hold what was typed.
        if (t.state !== "active") throw new TakeoverError("the takeover ended", "E_TAKEOVER_GONE");
        throw new TakeoverError("the browser refused that input", "E_TAKEOVER_INPUT");
      }
    }
    if (probe) this.probeFocus(t);
  }

  private probeFocus(t: Takeover): void {
    this.timer(t, this.o.focusDelayMs, async () => {
      if (t.state !== "active" || !this.ext) return;
      try {
        const r = await this.ext.request({ t: "focus", sid: t.id }, 3000);
        const kind = (FOCUS_KINDS as readonly string[]).includes(String(r.kind)) ? (r.kind as FocusKind) : "none";
        if (t.state === "active" && kind !== t.lastFocus) {
          t.lastFocus = kind;
          t.viewer?.send({ t: "takeover.focus", id: t.id, kind });
        }
      } catch { /* the next tap probes again */ }
    });
  }

  private touch(t: Takeover): void {
    if (t.idle) { clearTimeout(t.idle); t.timers.delete(t.idle); }
    t.idle = this.timer(t, this.o.idleMs, () => this.end(t, "timeout"));
  }

  private timer(t: Takeover, ms: number, f: () => void): NodeJS.Timeout {
    const h = unref(setTimeout(() => { t.timers.delete(h); f(); }, ms));
    t.timers.add(h);
    return h;
  }

  /** Live timers of a takeover (tests check the backpressure path keeps one retry timer). */
  timerCount(id: string): number { return this.all.get(id)?.timers.size ?? 0; }

  // ---------- frames ----------

  private onFrame(t: Takeover, m: Record<string, unknown>): void {
    if (typeof m.data !== "string" || !t.viewer) return;
    const jpeg = Buffer.from(m.data, "base64");
    const size = jpegSize(jpeg);
    const md = (m.meta ?? {}) as Record<string, unknown>;
    const deviceW = Number(md.deviceWidth);
    const deviceH = Number(md.deviceHeight);
    const offsetTop = Number(md.offsetTop) || 0;
    if (!size || !(deviceW > 0) || !(deviceH > 0)) return;
    t.meta = { deviceW, deviceH, offsetTop };
    t.pending = encodeFrame({ t: "frame", id: t.id, seq: ++t.seq, w: size.w, h: size.h, deviceW, deviceH, offsetTop }, jpeg); // the latest frame wins
    this.flush(t);
  }

  private flush(t: Takeover): void {
    const v = t.viewer;
    if (!v || t.sending || !t.pending || t.state === "ended") return;
    if (v.ws.readyState !== 1) { t.pending = null; return; }
    if (v.ws.bufferedAmount > this.o.highWater) {
      // One retry timer per takeover, however many frames arrive meanwhile.
      if (!t.retry) t.retry = this.timer(t, 50, () => { t.retry = null; this.flush(t); });
      return;
    }
    const b = t.pending;
    t.pending = null;
    t.sending = true;
    v.ws.send(b, { binary: true }, () => { t.sending = false; this.flush(t); });
  }

  // ---------- ending ----------

  /** Ends once. Tells the extension (unless it reported the end), every phone, and the audit log. */
  end(t: Takeover, reason: EndReason, tellExtension = true): void {
    if (t.state === "ended") return;
    const was = t.state;
    t.state = "ended";
    for (const h of t.timers) clearTimeout(h);
    t.timers.clear();
    t.retry = null;
    t.idle = null;
    t.pending = null;
    this.all.delete(t.id);
    if (tellExtension && was !== "offered") this.ext?.send({ t: "stop", sid: t.id, reason });
    const msg = { t: "takeover.end", id: t.id, reason };
    const sent = new Set<Viewer>();
    for (const v of this.hooks.viewers()) if (this.hooks.eligible(v)) { v.send(msg); sent.add(v); }
    if (t.viewer && !sent.has(t.viewer)) t.viewer.send(msg);
    const durationMs = t.startedAt ? this.o.now() - t.startedAt : 0;
    audit("takeover.end", { origin: t.origin, reason, durationMs });
    log.info("takeover ended", { origin: t.origin, reason, durationMs });
    if (was !== "offered") this.emit("ended", { tabId: t.tabId });
  }

  /** The phone socket closed: its running takeover ends. */
  onClose(v: Viewer): void {
    for (const t of [...this.all.values()]) if (t.viewer === v && t.state !== "ended") this.end(t, "disconnected");
  }

  revokeDevice(deviceId: string): void {
    for (const t of [...this.all.values()]) if (t.deviceId === deviceId && t.state !== "offered") this.end(t, "cancelled");
  }

  /** Test helper: the takeover ids by state. */
  states(): Record<string, string> {
    return Object.fromEntries([...this.all.values()].map((t) => [t.id, t.state]));
  }
}

function wrap(c: Cmd | null): Cmd[] | null { return c ? [c] : null; }
