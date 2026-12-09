// APNs push straight from the bridge (no server in between): HTTP/2 to api.push.apple.com with a
// .p8 provider token (JWT ES256). Config ~/.pajama/apns.json. Missing config = push disabled (one log line).
// What Apple or Google can read is fixed text and tab numbers, never tab titles. Sealed alerts (relay
// phones, and direct phones that registered a seal key) carry more, end to end encrypted: the label
// (task, project, branch, docs/attention.md) and for "needs you" the prompt's tool and the first 100
// characters of its command.
import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import { paths, writeSecretFile } from "../config.ts";
import type { Tree } from "../terminal/types.ts";
import { type PromptInfo, promptInfo } from "./dialog.ts";
import { type AttentionBoard } from "./attention.ts";
import { Labeler, labelLines } from "./label.ts";
import { audit, log } from "../log.ts";
import { fromB64, PUSH_PT_MAX, sealPush } from "../../../relay/client/src/index.ts";

export type PushKind = "alert" | "liveactivity";

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  p8Path: string;
  bundleId: string;
  env: "development" | "production";
  /** Tests only: e.g. "http://127.0.0.1:1234" (h2c mock). */
  origin?: string;
}

export function loadApnsConfig(file = paths.apns): ApnsConfig | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const ok = typeof j.keyId === "string" && /^[A-Z0-9]{10}$/.test(j.keyId) &&
      typeof j.teamId === "string" && /^[A-Z0-9]{10}$/.test(j.teamId) &&
      typeof j.p8Path === "string" && typeof j.bundleId === "string" && /^[A-Za-z0-9.-]+$/.test(j.bundleId) &&
      (j.env === "development" || j.env === "production");
    if (!ok) { log.warn("apns.json is invalid, push disabled"); return null; }
    if (!fs.existsSync(j.p8Path)) { log.info("APNs .p8 key not found, push disabled", { p8Path: j.p8Path }); return null; }
    return { keyId: j.keyId, teamId: j.teamId, p8Path: j.p8Path, bundleId: j.bundleId, env: j.env };
  } catch {
    log.info("no ~/.pajama/apns.json, push disabled");
    return null;
  }
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** APNs provider token: ES256 JWT {alg, kid} . {iss: teamId, iat}. Apple wants a refresh every 20 to 60 min. */
export function apnsJwt(keyId: string, teamId: string, key: crypto.KeyObject, nowS = Math.floor(Date.now() / 1000)): string {
  const head = b64u(JSON.stringify({ alg: "ES256", kid: keyId }));
  const body = b64u(JSON.stringify({ iss: teamId, iat: nowS }));
  const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${body}.${b64u(sig)}`;
}

export interface SendOpts { kind: PushKind; payload: unknown; priority?: 5 | 10; collapseId?: string; expirationS?: number }
export interface SendResult { status: number; reason?: string }

export class ApnsClient {
  private cfg: ApnsConfig;
  private key: crypto.KeyObject;
  private jwt: { token: string; at: number } | null = null;
  private session: http2.ClientHttp2Session | null = null;

  constructor(cfg: ApnsConfig) {
    this.cfg = cfg;
    this.key = crypto.createPrivateKey(fs.readFileSync(cfg.p8Path));
  }

  private origin(): string {
    return this.cfg.origin ?? (this.cfg.env === "production" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com");
  }

  private bearer(): string {
    const now = Math.floor(Date.now() / 1000);
    if (!this.jwt || now - this.jwt.at > 40 * 60) this.jwt = { token: apnsJwt(this.cfg.keyId, this.cfg.teamId, this.key, now), at: now };
    return this.jwt.token;
  }

  private connect(): http2.ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;
    const s = http2.connect(this.origin());
    s.on("error", () => {});
    s.on("goaway", () => s.close());
    s.on("close", () => { if (this.session === s) this.session = null; });
    s.setTimeout(10 * 60_000, () => s.close());
    this.session = s;
    return s;
  }

  send(token: string, o: SendOpts): Promise<SendResult> {
    return new Promise((resolve) => {
      let req: http2.ClientHttp2Stream;
      try {
        req = this.connect().request({
          ":method": "POST",
          ":path": `/3/device/${token}`,
          authorization: `bearer ${this.bearer()}`,
          "apns-push-type": o.kind,
          "apns-topic": o.kind === "liveactivity" ? `${this.cfg.bundleId}.push-type.liveactivity` : this.cfg.bundleId,
          "apns-priority": String(o.priority ?? 10),
          "apns-expiration": String(o.expirationS ?? Math.floor(Date.now() / 1000) + 3600),
          ...(o.collapseId ? { "apns-collapse-id": o.collapseId.slice(0, 64) } : {}),
          "content-type": "application/json",
        });
      } catch (e) {
        return resolve({ status: 0, reason: String((e as Error).message).slice(0, 100) });
      }
      let status = 0;
      let body = "";
      req.setTimeout(15_000, () => req.close(http2.constants.NGHTTP2_CANCEL));
      req.on("response", (h) => { status = Number(h[":status"]) || 0; });
      req.on("data", (d) => { if (body.length < 4096) body += d; });
      req.on("close", () => {
        let reason: string | undefined;
        try { reason = body ? JSON.parse(body).reason : undefined; } catch { /* not json */ }
        resolve({ status, reason });
      });
      req.on("error", () => {});
      req.end(JSON.stringify(o.payload));
    });
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }
}

// ---------- tokens per device ----------

/** A direct phone's push seal (docs/attention.md section 3): b64url key (32 bytes) and room (16 bytes). */
export interface PushSeal { key: string; room: string }
type TokenFile = Record<string, Partial<Record<PushKind, string>> & { seal?: PushSeal }>;

export function isPushToken(t: unknown): t is string {
  return typeof t === "string" && /^[0-9a-fA-F]{64,200}$/.test(t);
}

/** A seal the phone sent with push.register, or null when it is malformed. */
export function parseSeal(v: unknown): PushSeal | null {
  if (!v || typeof v !== "object") return null;
  const { key, room } = v as Record<string, unknown>;
  if (typeof key !== "string" || typeof room !== "string" || !/^[A-Za-z0-9_-]+$/.test(key + room)) return null;
  try {
    if (fromB64(key).length !== 32 || fromB64(room).length !== 16) return null;
  } catch {
    return null;
  }
  return { key, room };
}

/** Clusty.app has this long to show the bubble before the phone hears about it. */
export const MAC_FIRST_MS = 60_000;

const ALERTS_PER_MIN = 6;
const DEDUPE_MS = 60_000;
const LIVE_MIN_INTERVAL_MS = 10_000;

export interface Counts { working: number; waiting: number; done: number }

/** "background" (turn ended, background tasks still running) is done for alerts and counts. */
export const doneish = (st: string | null): string | null => (st === "background" ? "done" : st);

export function countStatuses(tree: Tree): Counts {
  const c: Counts = { working: 0, waiting: 0, done: 0 };
  for (const t of tree.tabs) for (const s of t.sessions) {
    const st = doneish(s.claude?.status ?? null);
    if (st === "working" || st === "waiting" || st === "done") c[st]++;
  }
  return c;
}

/** What a relay push carries (docs/relay-protocol.md section 11), sealed by the sink. */
export interface RelayPushContent {
  title: string;
  /** The label's second line (project and branch), docs/attention.md section 2. */
  subtitle?: string;
  body: string;
  ids?: Record<string, string>;
  category?: string;
  thread?: string;
  quiet?: boolean;
  /** "A terminal needs you": what Claude asks, sealed for the phone (never in a direct APNs payload). */
  prompt?: { tool: string | null; command: string; hash: string; readOnly: boolean };
}

/** The alert category with Yes and No on the phone and watch: only for a read-only prompt. */
export const PROMPT_CATEGORY = "CLAUDE_PROMPT";
/** Any other prompt, or one the bridge could not read: no Yes (an older app shows no buttons at all). */
export const PROMPT_OPEN_CATEGORY = "CLAUDE_PROMPT_OPEN";
/** A pushed prompt counts for a notification answer this long at most. */
const PROMPT_TTL_MS = 30 * 60_000;

/** Relay devices get their alerts through their room (encrypted), never through the bridge's own APNs key. */
export interface RelayPushSink {
  /** Ids of paired relay devices. */
  devices(): string[];
  send(deviceId: string, content: RelayPushContent, collapseKey: string | undefined, event: string): void;
}

/** A direct phone's sealed alert (relay framing, the phone's own room id). Null when it cannot be sealed. */
export function sealFor(seal: PushSeal, content: RelayPushContent): string | null {
  try {
    let c = content;
    if (Buffer.byteLength(JSON.stringify(c)) > PUSH_PT_MAX) {
      c = { ...c, subtitle: undefined, prompt: c.prompt ? { ...c.prompt, command: [...c.prompt.command].slice(0, 40).join("") } : undefined };
    }
    return sealPush(fromB64(seal.key), fromB64(seal.room), c as never);
  } catch {
    return null;
  }
}

export class PushManager {
  private client: ApnsClient | null;
  private relay: RelayPushSink | null = null;
  private file: string;
  private now: () => number;
  private last = new Map<string, string | null>(); // sessionId -> last claude status
  private sent = new Map<string, number[]>(); // deviceId -> alert timestamps
  private dedupe = new Map<string, number>(); // deviceId|key -> ts
  private live = new Map<string, { at: number; timer: NodeJS.Timeout | null; counts: Counts | null }>();
  private lastCounts: Counts | null = null;
  private primed = false;
  /** Reads a session's visible screen for the prompt details. Null = alerts carry no prompt. */
  private reader: ((sessionId: string) => Promise<string>) | null = null;
  /** sessionId -> the prompt last alerted while it waits (cleared when it stops waiting). */
  private prompts = new Map<string, { info: PromptInfo; at: number }>();
  private labeler: Labeler;
  /** The Mac bubble (Clusty.app). Null = no bubble, phone alerts go out at once. */
  private board: AttentionBoard | null = null;
  private deferred = new Set<NodeJS.Timeout>();
  /** How long the Mac bubble has before the phone hears (tests shorten it). */
  macFirstMs = MAC_FIRST_MS;

  constructor(client: ApnsClient | null, file = paths.pushTokens, now: () => number = Date.now) {
    this.client = client;
    this.file = file;
    this.now = now;
    this.labeler = new Labeler(now);
  }

  setBoard(board: AttentionBoard | null): void { this.board = board; }

  get enabled(): boolean { return !!this.client; }

  setRelay(sink: RelayPushSink | null): void { this.relay = sink; }

  setPromptReader(fn: ((sessionId: string) => Promise<string>) | null): void { this.reader = fn; }

  /** The prompt alerted for a session that still waits, for binding a notification answer. */
  pushedPrompt(sessionId: string): PromptInfo | null {
    const p = this.prompts.get(sessionId);
    if (!p || this.now() - p.at > PROMPT_TTL_MS) return null;
    return p.info;
  }

  private load(): TokenFile {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return j && typeof j === "object" && !Array.isArray(j) ? j : {};
    } catch {
      return {};
    }
  }

  private save(t: TokenFile): void {
    writeSecretFile(this.file, JSON.stringify(t) + "\n");
  }

  /** `seal` (alert only): from now on this device's alerts are sealed (docs/attention.md section 3). */
  register(deviceId: string, kind: PushKind, token: string, seal?: PushSeal | null): void {
    const t = this.load();
    t[deviceId] = { ...(t[deviceId] ?? {}), [kind]: token.toLowerCase(), ...(kind === "alert" && seal ? { seal } : {}) };
    this.save(t);
  }

  sealedFor(deviceId: string): boolean { return !!this.load()[deviceId]?.seal; }

  unregister(deviceId: string, kind?: PushKind): void {
    const t = this.load();
    if (!t[deviceId]) return;
    if (kind) delete t[deviceId][kind]; else delete t[deviceId];
    if (kind === "alert" && t[deviceId]) delete t[deviceId].seal;
    if (t[deviceId] && !Object.keys(t[deviceId]).length) delete t[deviceId];
    this.save(t);
  }

  /** Revocation: tokens, rate-limit state and pending Live Activity updates of the device are gone. */
  revokeDevice(deviceId: string): void {
    this.unregister(deviceId);
    this.sent.delete(deviceId);
    for (const k of this.dedupe.keys()) if (k.startsWith(`${deviceId}|`)) this.dedupe.delete(k);
    const l = this.live.get(deviceId);
    if (l?.timer) clearTimeout(l.timer);
    this.live.delete(deviceId);
  }

  /** Keeps only tokens of devices in `live` (paired, unexpired). */
  prune(live: Set<string>): void {
    const t = this.load();
    let changed = false;
    for (const id of Object.keys(t)) if (!live.has(id)) { delete t[id]; changed = true; this.revokeDevice(id); }
    if (changed) this.save(t);
  }

  private allowAlert(deviceId: string, key: string): boolean {
    const now = this.now();
    const dk = `${deviceId}|${key}`;
    if (now - (this.dedupe.get(dk) ?? -Infinity) < DEDUPE_MS) return false;
    const arr = (this.sent.get(deviceId) ?? []).filter((x) => now - x < 60_000);
    if (arr.length >= ALERTS_PER_MIN) { this.sent.set(deviceId, arr); return false; }
    arr.push(now);
    this.sent.set(deviceId, arr);
    this.dedupe.set(dk, now);
    return true;
  }

  private async deliver(deviceId: string, kind: PushKind, o: Omit<SendOpts, "kind">, event: string): Promise<void> {
    if (!this.client) return;
    const token = this.load()[deviceId]?.[kind];
    if (!token) return;
    let r = await this.client.send(token, { kind, ...o });
    if (r.status === 0) {
      // No answer at all (a dropped HTTP/2 connection): one retry on a fresh connection.
      this.client.close();
      await new Promise((res) => setTimeout(res, 1000));
      r = await this.client.send(token, { kind, ...o });
    }
    audit("push", { deviceId, kind, event, status: r.status, reason: r.reason });
    // A dead token is removed, so it never gets retried (BadDeviceToken / Unregistered / 410).
    if (r.status === 410 || r.reason === "BadDeviceToken" || r.reason === "Unregistered" || r.reason === "DeviceTokenNotForTopic") {
      this.unregister(deviceId, kind);
    }
  }

  /** Sends an alert to every registered device, rate limited and de-duplicated per device. */
  /** This bridge's own machine (config, never program text), appended to every alert. */
  private machine: { id: string; name: string } | null = null;
  setMachine(m: { id: string; name: string }): void { this.machine = m; }
  private on(): string { return this.machine ? ` on ${this.machine.name}` : ""; }
  private ids(): Record<string, string> { return this.machine ? { machineId: this.machine.id, machineName: this.machine.name } : {}; }

  /** `category`: the iOS notification category, "CLAUDE_PROMPT" adds Yes and No buttons on the phone and watch. */
  /** `quiet`: delivered silently (no sound, passive, stays in the list). `thread`: groups them on the lock screen. */
  /** `rich`: the labeled text for sealed alerts only (docs/attention.md section 2), Apple-readable ones keep title and body. */
  alert(key: string, title: string, body: string, collapseId?: string, ref?: { sessionId: string; tabId: string }, category?: string,
    opts: { quiet?: boolean; thread?: string; prompt?: PromptInfo; rich?: { title: string; subtitle: string; body: string } } = {}): void {
    const pr = opts.prompt;
    const relayIds = new Set(this.relay?.devices() ?? []);
    const ids: Record<string, string> = { ...(ref ?? {}), ...this.ids(), ...(opts.thread === "server" ? { open: "server" } : {}) };
    const sealed: RelayPushContent = {
      title: opts.rich?.title ?? title, ...(opts.rich?.subtitle ? { subtitle: opts.rich.subtitle } : {}), body: opts.rich?.body ?? body,
      ...(Object.keys(ids).length ? { ids } : {}), ...(category ? { category } : {}),
      thread: opts.thread ?? "pajama", ...(opts.quiet ? { quiet: true } : {}),
      ...(pr ? { prompt: { tool: pr.tool, command: pr.command, hash: pr.hash, readOnly: pr.readOnly } } : {}),
    };
    if (this.relay) {
      // Sealed for the phone: the relay, Apple and Google see ciphertext.
      for (const deviceId of relayIds) {
        if (!this.allowAlert(deviceId, key)) continue;
        this.relay.send(deviceId, sealed, collapseId, key.split(":")[0]);
      }
    }
    const tokens = this.load();
    for (const deviceId of Object.keys(tokens)) {
      if (relayIds.has(deviceId)) continue; // never twice: a relay device's alerts go through its room
      if (!tokens[deviceId].alert) continue;
      if (!this.allowAlert(deviceId, key)) continue;
      const sound = opts.quiet ? { "interruption-level": "passive" } : { sound: "default" };
      const seal = tokens[deviceId].seal;
      const ct = seal ? sealFor(seal, sealed) : null;
      if (ct) {
        // Apple sees "Clusty / New activity" and ciphertext, the app's extension opens it.
        void this.deliver(deviceId, "alert", {
          payload: { aps: { alert: { title: "Clusty", body: "New activity" }, "mutable-content": 1, ...sound, "thread-id": opts.thread ?? "pajama" }, c: ct, v: 2 },
          priority: 10, collapseId,
        }, key.split(":")[0]);
        continue;
      }
      void this.deliver(deviceId, "alert", {
        // Apple sees this payload: the prompt's hash only (it binds the answer), never its tool or command.
        payload: { aps: { alert: { title, body }, ...sound, "thread-id": opts.thread ?? "pajama", ...(category ? { category } : {}) }, ...(ref || this.machine ? { pajama: { ...(ref ?? {}), ...this.ids(), ...(opts.thread === "server" ? { open: "server" } : {}), ...(pr ? { promptHash: pr.hash } : {}) } } : {}) },
        priority: 10, collapseId,
      }, key.split(":")[0]);
    }
  }

  /** Call on every tree push: alerts on working->waiting and working->done, Live Activity on count changes. */
  onTree(tree: Tree): void {
    const seen = new Set<string>();
    const status = new Map<string, string | null>();
    for (const tab of tree.tabs) for (const s of tab.sessions) {
      seen.add(s.id);
      // iTerm2's Claude Code integration says "background" when a turn ended while subagents or background
      // shells still run. For the user that turn is finished, so it counts as done (alert, bubble, item).
      const now = doneish(s.claude?.status ?? null);
      status.set(s.id, now);
      const prev = this.last.get(s.id);
      this.last.set(s.id, now);
      if (now !== "waiting") this.prompts.delete(s.id); // its prompt is answered or gone
      if (!this.primed || prev !== "working" || (now !== "waiting" && now !== "done")) continue;
      // Apple-readable text stays fixed: tab titles are set by programs (OSC 0/2). The label (task,
      // project, branch) goes only sealed and into the local attention file (docs/attention.md).
      const where = `Tab ${tab.index + 1}${this.on()}`;
      const ref = { sessionId: s.id, tabId: tab.id };
      const lines = labelLines(this.labeler.label(s as { title?: string; cwd?: string | null; name?: string }, tab.title));
      const verb = now === "waiting" ? "Needs you" : "Finished";
      const rich = lines ? { title: lines.title, subtitle: lines.subtitle, body: `${verb} · ${where}` } : undefined;
      const since = this.now();
      const itemId = `${s.id}:${now}:${since}`;
      this.board?.add({
        id: itemId, sessionId: s.id, tabId: tab.id, kind: now,
        title: lines?.title ?? (now === "waiting" ? "A terminal needs you" : "A task finished"), subtitle: lines?.subtitle ?? "",
        detail: null, where: `Tab ${tab.index + 1}${tab.terminal ? ` · ${tab.terminal}` : ""}`, since, canFocus: tab.canFocus !== false,
      });
      if (now === "waiting") this.promptAlert(s.id, where, ref, rich, itemId);
      else this.macFirst(itemId, s.id, "done", () => this.alert(`done:${s.id}`, "A task finished", where, "pajama-done", ref, undefined, rich ? { rich } : {}));
    }
    for (const id of this.last.keys()) if (!seen.has(id)) { this.last.delete(id); this.prompts.delete(id); }
    this.board?.sync(status);
    this.primed = true; // the first tree after start only records state, it never alerts

    const c = countStatuses(tree);
    const l = this.lastCounts;
    if (!l || l.working !== c.working || l.waiting !== c.waiting || l.done !== c.done) {
      this.lastCounts = c;
      // Relay devices never get direct APNs, Live Activities included (not supported through the relay in v2.0).
      const relayIds = new Set(this.relay?.devices() ?? []);
      for (const deviceId of Object.keys(this.load())) if (!relayIds.has(deviceId) && this.load()[deviceId]?.liveactivity) this.liveUpdate(deviceId, c);
    }
  }

  /**
   * Mac first (docs/attention.md section 4): while the user is at the Mac, the bubble shows at once and
   * the phone alert waits 60 s. It goes only if the session still has that status and the user has not
   * seen the item or looked at the tab. Away, or without Clusty.app, it goes at once.
   */
  private macFirst(itemId: string, sessionId: string, status: string, send: () => void): void {
    if (!this.board?.atMac()) { send(); return; }
    const t = setTimeout(() => {
      this.deferred.delete(t);
      if (this.last.get(sessionId) !== status) return;
      if (!this.board || this.board.stillWanted(itemId)) send();
    }, this.macFirstMs);
    t.unref?.();
    this.deferred.add(t);
  }

  /**
   * "A terminal needs you" with the prompt read from the screen now: tool, first 100 characters of
   * the command and the dialog hash go sealed to relay phones, the hash alone to direct APNs. Yes
   * and No buttons only for a read-only prompt. A screen that cannot be read still alerts, without them.
   */
  private promptAlert(sessionId: string, where: string, ref: { sessionId: string; tabId: string },
    rich: { title: string; subtitle: string; body: string } | undefined, itemId: string): void {
    const send = (info: PromptInfo | null) => {
      // Answered or gone while the screen was read: nothing to bind an answer to.
      if (info && this.last.get(sessionId) === "waiting") this.prompts.set(sessionId, { info, at: this.now() });
      else this.prompts.delete(sessionId);
      this.board?.setDetail(itemId, info ? (info.tool ? `${info.tool}: ${info.command}` : info.command) || null : null);
      this.macFirst(itemId, sessionId, "waiting", () => {
        const now = this.prompts.get(sessionId)?.info ?? info; // the newest read, a re-read after 60 s is not needed
        this.alert(`waiting:${sessionId}`, "A terminal needs you", where, undefined, ref,
          now?.readOnly ? PROMPT_CATEGORY : PROMPT_OPEN_CATEGORY, { ...(now ? { prompt: now } : {}), ...(rich ? { rich } : {}) });
      });
    };
    if (!this.reader) { send(null); return; }
    this.reader(sessionId).then((screen) => send(promptInfo(screen)), () => send(null));
  }

  /** At most one Live Activity update per device every 10 s, the newest counts win. */
  private liveUpdate(deviceId: string, counts: Counts): void {
    const st = this.live.get(deviceId) ?? { at: -Infinity, timer: null, counts: null };
    st.counts = counts;
    this.live.set(deviceId, st);
    if (st.timer) return;
    const wait = Math.max(0, st.at + LIVE_MIN_INTERVAL_MS - this.now());
    const fire = () => {
      st.timer = null;
      st.at = this.now();
      const c = st.counts!;
      void this.deliver(deviceId, "liveactivity", {
        payload: { aps: { timestamp: Math.floor(this.now() / 1000), event: "update", "content-state": c } },
        priority: 5,
      }, "live");
    };
    if (wait === 0) fire();
    else { st.timer = setTimeout(fire, wait); st.timer.unref?.(); }
  }

  /** A Yap Lord approval is pending and no phone is connected. */
  onApprovalPending(approvalId: string, connectedClients: number): void {
    if (connectedClients > 0) return;
    this.alert(`approval:${approvalId}`, `Yap Lord${this.on()} needs your OK`, "Open Pajama to approve or deny");
  }

  stop(): void {
    for (const t of this.deferred) clearTimeout(t);
    this.deferred.clear();
    for (const l of this.live.values()) if (l.timer) clearTimeout(l.timer);
    this.live.clear();
    this.client?.close();
  }
}
