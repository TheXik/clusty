// RoomDO: one Durable Object per pairing. Holds at most one bridge socket and a few phone sockets, forwards
// opaque binary frames between them, and stores only verifiers (Ed25519 public keys), push tokens and
// counters. It never sees a secret or plaintext. WebSocket Hibernation API, SQLite storage.
import { DurableObject } from "cloudflare:workers";
import { concat, fromB64, fromHex, readU32be, toB64url, toHex, u32be } from "../../client/src/bytes.ts";
import {
  CH_BYTES, CLOSE, COLLAPSE_RE, ERR, MAX_BRIDGE_FRAME, MAX_CONTROL_BYTES, MAX_PHONE_FRAME, PUSH_CT_MAX, PUSH_CT_MIN,
  PUSH_ENVS, PUSH_PLATFORMS, RELAY_VERSION, ROLE_HEADER, ROOM_HEADER, admitMessage, isApnsToken, isFcmToken,
  type ErrCode, type Role,
} from "../../client/src/protocol.ts";
import { limits, type Env, type Limits } from "./env.ts";

/** Per-socket state, kept in the WebSocket attachment so it survives hibernation. */
interface Att {
  role: Role;
  /** 0 pending admission, 1 open, 2 closing (closed by the relay, no further notifications). */
  st: 0 | 1 | 2;
  nonce: string;
  room: string;
  at: number;
  ch: number;
  /** Hex of the verifier this socket was admitted with. */
  vk: string;
  /** Admitted with the one-time pairing verifier. */
  pair: boolean;
}

interface Meta {
  room: string;
  bridge_vk: string;
  pair_vk: string | null;
  pair_exp: number | null;
  created: number;
  last_active: number;
  day: number;
  day_bytes: number;
}

// Any valid Ed25519 public key. Verified against when a room has no verifier for the role, so a denial
// costs the same work whether or not the room exists.
const DUMMY_VK = fromHex("0b6fb49df1715544714279dd1437a08bebc98fc3143f966e306e57bac542a045");

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), room TEXT NOT NULL, bridge_vk TEXT NOT NULL,
    pair_vk TEXT, pair_exp INTEGER, created INTEGER NOT NULL, last_active INTEGER NOT NULL,
    day INTEGER NOT NULL DEFAULT 0, day_bytes INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS phones (vk TEXT PRIMARY KEY, added INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS push_tokens (vk TEXT NOT NULL, platform TEXT NOT NULL, env TEXT NOT NULL, token TEXT NOT NULL,
    updated INTEGER NOT NULL, PRIMARY KEY (vk, platform))`,
  `CREATE TABLE IF NOT EXISTS push_log (ts INTEGER NOT NULL)`,
];

async function ed25519Verify(vk: Uint8Array, msg: Uint8Array, sig: Uint8Array): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey("raw", vk, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "Ed25519" }, key, sig, msg);
  } catch {
    return false;
  }
}

function dayOf(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

export class RoomDO extends DurableObject<Env> {
  private lim: Limits;
  private sql: SqlStorage;
  // In-memory only: a token bucket for frames per second and the not yet persisted byte count.
  private bucket = { tokens: -1, at: 0 };
  private unflushed = 0;
  private q: { day: number; stored: number } | null | undefined = undefined;
  private lastTouch = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.lim = limits(env);
    this.sql = ctx.storage.sql;
  }

  // ---------- storage ----------

  private meta(): Meta | null {
    const t = this.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray();
    if (!t.length) return null;
    const r = this.sql.exec("SELECT room, bridge_vk, pair_vk, pair_exp, created, last_active, day, day_bytes FROM meta WHERE id = 1").toArray();
    return r.length ? (r[0] as unknown as Meta) : null;
  }

  private phones(): string[] {
    return this.sql.exec("SELECT vk FROM phones ORDER BY added").toArray().map((r) => String(r.vk));
  }

  private create(room: string, bridgeVk: string, pairVk: string, pairExp: number, now: number): void {
    for (const s of SCHEMA) this.sql.exec(s);
    this.sql.exec("INSERT INTO meta (id, room, bridge_vk, pair_vk, pair_exp, created, last_active, day, day_bytes) VALUES (1, ?, ?, ?, ?, ?, ?, ?, 0)",
      room, bridgeVk, pairVk, pairExp, now, now, dayOf(now));
    this.q = { day: dayOf(now), stored: 0 };
  }

  private async destroy(code: number, reason: string, except?: WebSocket): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) this.closeWs(ws, code, reason);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.unflushed = 0;
    this.q = null;
  }

  private touch(now: number, force = false): void {
    if (!force && now - this.lastTouch < 3_600_000) return;
    this.lastTouch = now;
    if (this.meta()) this.sql.exec("UPDATE meta SET last_active = ? WHERE id = 1", now);
  }

  // ---------- sockets ----------

  private att(ws: WebSocket): Att {
    return ws.deserializeAttachment() as Att;
  }

  private setAtt(ws: WebSocket, a: Att): void {
    ws.serializeAttachment(a);
  }

  private open(role: Role): WebSocket[] {
    return this.ctx.getWebSockets(role).filter((w) => this.att(w).st === 1);
  }

  private phoneByCh(ch: number): WebSocket | null {
    for (const w of this.ctx.getWebSockets(`ch:${ch}`)) {
      const a = this.att(w);
      if (a.role === "phone" && a.st === 1 && a.ch === ch) return w;
    }
    return null;
  }

  private closeWs(ws: WebSocket, code: number, reason: string): void {
    const a = this.att(ws);
    const wasOpen = a.st === 1;
    if (a.st !== 2) this.setAtt(ws, { ...a, st: 2 });
    try { ws.close(code, reason); } catch { /* already closed */ }
    if (wasOpen) this.notifyGone(a, ws);
  }

  private notifyGone(a: Att, ws: WebSocket): void {
    if (a.role === "phone") {
      for (const b of this.open("bridge")) this.sendJson(b, { t: "peer", ch: a.ch, up: false });
    } else if (!this.open("bridge").some((b) => b !== ws)) {
      for (const p of this.open("phone")) this.sendJson(p, { t: "bridge", up: false });
    }
  }

  private sendJson(ws: WebSocket, m: Record<string, unknown>): void {
    try { ws.send(JSON.stringify(m)); } catch { /* gone */ }
  }

  private newCh(): number {
    const buf = new Uint32Array(1);
    for (;;) {
      crypto.getRandomValues(buf);
      const ch = buf[0];
      if (ch !== 0 && this.ctx.getWebSockets(`ch:${ch}`).length === 0) return ch;
    }
  }

  // ---------- quotas ----------

  /** Token bucket over all frames of the room. false = over the limit. */
  private takeFrame(now: number): boolean {
    const b = this.bucket;
    if (b.tokens < 0) { b.tokens = this.lim.framesBurst; b.at = now; }
    b.tokens = Math.min(this.lim.framesBurst, b.tokens + ((now - b.at) / 1000) * this.lim.framesPerSec);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  /**
   * Today's persisted byte count, cached in memory so the per-frame path reads no rows.
   * undefined = not loaded yet, null = the room does not exist.
   */
  private quota(): { day: number; stored: number } | null {
    if (this.q === undefined) {
      const m = this.meta();
      this.q = m ? { day: m.day, stored: m.day_bytes } : null;
    }
    return this.q;
  }

  /** Adds bytes to today's count. false = the daily byte quota is used up. */
  private addBytes(n: number, now: number): boolean {
    const q = this.quota();
    if (!q) return true;
    const today = dayOf(now);
    if (q.day !== today) {
      this.sql.exec("UPDATE meta SET day = ?, day_bytes = 0 WHERE id = 1", today);
      q.day = today;
      q.stored = 0;
      this.unflushed = 0;
    }
    this.unflushed += n;
    const used = q.stored + this.unflushed;
    if (this.unflushed >= 1024 * 1024 || used > this.lim.bytesPerDay) this.flushBytes();
    return used <= this.lim.bytesPerDay;
  }

  private flushBytes(): void {
    if (!this.unflushed) return;
    const q = this.quota();
    if (q) {
      this.sql.exec("UPDATE meta SET day_bytes = day_bytes + ? WHERE id = 1", this.unflushed);
      q.stored += this.unflushed;
    }
    this.unflushed = 0;
  }

  private quotaSpent(now: number): boolean {
    const q = this.quota();
    return !!q && q.day === dayOf(now) && q.stored + this.unflushed > this.lim.bytesPerDay;
  }

  // ---------- alarm: admission timeouts, pairing expiry, idle reaper ----------

  private async schedule(now = Date.now()): Promise<void> {
    const m = this.meta();
    if (!m) return;
    let next = m.last_active + this.lim.idleMs;
    if (m.pair_exp) next = Math.min(next, m.pair_exp * 1000);
    for (const w of this.ctx.getWebSockets()) {
      const a = this.att(w);
      if (a.st === 0) next = Math.min(next, a.at + this.lim.admitTimeoutMs);
    }
    next = Math.max(next, now + 1);
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > next) await this.ctx.storage.setAlarm(next);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const m = this.meta();
    if (!m) return;
    for (const w of this.ctx.getWebSockets()) {
      const a = this.att(w);
      if (a.st === 0 && a.at + this.lim.admitTimeoutMs <= now) this.closeWs(w, CLOSE.TIMEOUT, "timeout");
    }
    if (m.pair_exp && m.pair_exp * 1000 <= now) {
      this.sql.exec("UPDATE meta SET pair_vk = NULL, pair_exp = NULL WHERE id = 1");
      for (const w of this.ctx.getWebSockets("phone")) if (this.att(w).pair) this.closeWs(w, CLOSE.DENIED, "pairing expired");
      if (this.phones().length === 0) return this.destroy(CLOSE.ROOM_GONE, "pairing expired");
    }
    this.flushBytes();
    if (this.open("bridge").length + this.open("phone").length > 0) this.touch(now, true);
    const m2 = this.meta()!;
    if (m2.last_active + this.lim.idleMs <= now) return this.destroy(CLOSE.ROOM_GONE, "idle");
    await this.ctx.storage.deleteAlarm();
    await this.schedule(now);
  }

  // ---------- connect ----------

  async fetch(req: Request): Promise<Response> {
    const role = req.headers.get(ROLE_HEADER) as Role;
    const room = req.headers.get(ROOM_HEADER) ?? "";
    const now = Date.now();
    const pending = this.ctx.getWebSockets().filter((w) => this.att(w).st === 0).sort((x, y) => this.att(x).at - this.att(y).at);
    for (const w of pending) {
      if (this.att(w).at + this.lim.admitTimeoutMs <= now) this.closeWs(w, CLOSE.TIMEOUT, "timeout");
    }
    const still = pending.filter((w) => this.att(w).st === 0);
    while (still.length >= this.lim.maxPending) this.closeWs(still.shift()!, CLOSE.TIMEOUT, "too many pending");

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const ch = role === "phone" ? this.newCh() : 0;
    this.ctx.acceptWebSocket(server, [role, `ch:${ch}`]);
    const nonce = new Uint8Array(32);
    crypto.getRandomValues(nonce);
    this.setAtt(server, { role, st: 0, nonce: toB64url(nonce), room, at: now, ch, vk: "", pair: false });
    server.send(JSON.stringify({ t: "challenge", v: RELAY_VERSION, nonce: toB64url(nonce) }));
    await this.schedule(now);
    return new Response(null, { status: 101, webSocket: client });
  }

  // ---------- messages ----------

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer): Promise<void> {
    const a = this.att(ws);
    if (a.st === 2) return;
    const now = Date.now();
    const size = typeof msg === "string" ? msg.length : msg.byteLength;
    if (!this.takeFrame(now)) return this.closeWs(ws, CLOSE.QUOTA, "rate");
    if (a.st === 0) {
      if (typeof msg !== "string" || size > MAX_CONTROL_BYTES) return this.closeWs(ws, CLOSE.DENIED, "denied");
      return this.admit(ws, a, msg, now);
    }
    if (!this.addBytes(size, now)) {
      for (const w of this.ctx.getWebSockets()) this.closeWs(w, CLOSE.QUOTA, "daily quota");
      return;
    }
    this.touch(now);
    if (typeof msg === "string") {
      if (size > MAX_CONTROL_BYTES) return this.closeWs(ws, CLOSE.TOO_BIG, "control too big");
      return this.control(ws, a, msg, now);
    }
    return this.route(ws, a, new Uint8Array(msg));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    const a = this.att(ws);
    if (a.st !== 2) {
      this.setAtt(ws, { ...a, st: 2 });
      if (a.st === 1) this.notifyGone(a, ws);
    }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, "bye"); } catch { /* done */ }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const a = this.att(ws);
    if (a.st === 1) { this.setAtt(ws, { ...a, st: 2 }); this.notifyGone(a, ws); }
  }

  // ---------- admission ----------

  private async admit(ws: WebSocket, a: Att, text: string, now: number): Promise<void> {
    const deny = () => this.closeWs(ws, CLOSE.DENIED, "denied");
    let j: Record<string, unknown>;
    try { j = JSON.parse(text); } catch { return deny(); }
    if (!j || j.t !== "auth" || j.v !== RELAY_VERSION || typeof j.sig !== "string") return deny();
    let sig: Uint8Array;
    try { sig = fromB64(j.sig); } catch { return deny(); }
    if (sig.length !== 64) return deny();

    const m = this.meta();
    const nowS = Math.floor(now / 1000);
    let candidates: { vk: string; pair: boolean }[] = [];
    let claim: { bridge: string; pair: string; pairExp: number } | null = null;
    if (a.role === "bridge") {
      if (m) candidates = [{ vk: m.bridge_vk, pair: false }];
      else if (j.claim && typeof j.claim === "object") {
        const c = j.claim as Record<string, unknown>;
        try {
          const b = fromB64(String(c.bridge));
          const p = fromB64(String(c.pair));
          const exp = Number(c.pairExp);
          if (b.length === 32 && p.length === 32 && Number.isInteger(exp) && exp > nowS && exp <= nowS + this.lim.maxPairTtlS) {
            claim = { bridge: toHex(b), pair: toHex(p), pairExp: exp };
            candidates = [{ vk: claim.bridge, pair: false }];
          }
        } catch { /* invalid claim = deny below */ }
      }
    } else if (m) {
      candidates = this.phones().map((vk) => ({ vk, pair: false }));
      if (m.pair_vk && m.pair_exp && m.pair_exp > nowS) candidates.push({ vk: m.pair_vk, pair: true });
    }

    const msg = admitMessage(a.role, fromB64(a.nonce), fromHex(a.room));
    let match: { vk: string; pair: boolean } | null = null;
    if (!candidates.length) await ed25519Verify(DUMMY_VK, msg, sig);
    for (const c of candidates) {
      if (await ed25519Verify(fromHex(c.vk), msg, sig)) { match = c; break; }
    }
    // The socket may have been closed (timeout) while we awaited.
    if (this.att(ws).st !== 0) return;
    if (!match) return deny();
    // A second claim racing for the same room: the first one won.
    if (claim && this.meta()) return deny();
    if (claim) this.create(a.room, claim.bridge, claim.pair, claim.pairExp, now);
    if (this.quotaSpent(now)) return this.closeWs(ws, CLOSE.QUOTA, "daily quota");

    const na: Att = { ...a, st: 1, vk: match.vk, pair: match.pair };
    this.setAtt(ws, na);
    this.touch(now, true);
    if (a.role === "bridge") {
      for (const old of this.open("bridge")) if (old !== ws) this.closeWs(old, CLOSE.REPLACED, "replaced");
      const phones = this.open("phone").map((p) => ({ ch: this.att(p).ch, pairing: this.att(p).pair }));
      this.sendJson(ws, { t: "ready", v: RELAY_VERSION, role: "bridge", phones });
      for (const p of this.open("phone")) this.sendJson(p, { t: "bridge", up: true });
    } else {
      const others = this.open("phone").filter((p) => p !== ws).sort((x, y) => this.att(x).at - this.att(y).at);
      while (others.length >= this.lim.maxPhoneSockets) this.closeWs(others.shift()!, CLOSE.REPLACED, "replaced");
      const bridgeUp = this.open("bridge").length > 0;
      this.sendJson(ws, { t: "ready", v: RELAY_VERSION, role: "phone", ch: a.ch, bridge: bridgeUp });
      for (const b of this.open("bridge")) this.sendJson(b, { t: "peer", ch: a.ch, up: true, pairing: match.pair });
    }
    await this.schedule(now);
  }

  // ---------- routing ----------

  private route(ws: WebSocket, a: Att, b: Uint8Array): void {
    if (a.role === "phone") {
      if (b.length > MAX_PHONE_FRAME || b.length === 0) return this.closeWs(ws, CLOSE.TOO_BIG, "frame size");
      const bridge = this.open("bridge")[0];
      if (bridge) bridge.send(concat(u32be(a.ch), b));
      return;
    }
    if (b.length > MAX_BRIDGE_FRAME || b.length <= CH_BYTES) return this.closeWs(ws, CLOSE.TOO_BIG, "frame size");
    const ch = readU32be(b, 0);
    const phone = this.phoneByCh(ch);
    if (phone) phone.send(b.slice(CH_BYTES));
    else this.sendJson(ws, { t: "peer", ch, up: false });
  }

  // ---------- control ops ----------

  private async control(ws: WebSocket, a: Att, text: string, now: number): Promise<void> {
    let j: Record<string, unknown>;
    try { j = JSON.parse(text); } catch { return this.closeWs(ws, CLOSE.PROTOCOL, "bad control"); }
    if (!j || typeof j.t !== "string") return this.closeWs(ws, CLOSE.PROTOCOL, "bad control");
    const id = typeof j.id === "string" && j.id.length <= 64 ? j.id : undefined;
    const ok = (extra: Record<string, unknown> = {}) => this.sendJson(ws, { t: "ok", id, ...extra });
    const err = (code: ErrCode) => this.sendJson(ws, { t: "err", id, code });
    if (j.t === "ping") return this.sendJson(ws, { t: "pong", id });

    const bridgeOps = ["pairDone", "phoneAdd", "phoneRemove", "kick", "push", "deleteRoom"];
    const phoneOps = ["pushToken", "pushTokenClear"];
    if (!bridgeOps.includes(j.t) && !phoneOps.includes(j.t)) return err(ERR.UNKNOWN_OP);
    if ((a.role === "bridge") !== bridgeOps.includes(j.t)) return err(ERR.ROLE);
    const vkArg = (): string | null => {
      try {
        const v = fromB64(String(j.verifier));
        return v.length === 32 ? toHex(v) : null;
      } catch { return null; }
    };

    switch (j.t) {
      case "pairDone": {
        const m = this.meta();
        const vk = vkArg();
        const target = typeof j.ch === "number" ? this.phoneByCh(j.ch) : null;
        if (!vk) return err(ERR.BAD_REQUEST);
        if (!m?.pair_vk || !target || !this.att(target).pair) return err(ERR.STATE);
        if (!this.addPhone(vk, now)) return err(ERR.LIMIT);
        this.sql.exec("UPDATE meta SET pair_vk = NULL, pair_exp = NULL WHERE id = 1");
        this.setAtt(target, { ...this.att(target), vk, pair: false });
        for (const w of this.open("phone")) if (w !== target && this.att(w).pair) this.closeWs(w, CLOSE.DENIED, "pairing closed");
        return ok();
      }
      case "phoneAdd": {
        const vk = vkArg();
        if (!vk) return err(ERR.BAD_REQUEST);
        return this.addPhone(vk, now) ? ok() : err(ERR.LIMIT);
      }
      case "phoneRemove": {
        const vk = vkArg();
        if (!vk) return err(ERR.BAD_REQUEST);
        this.sql.exec("DELETE FROM phones WHERE vk = ?", vk);
        this.sql.exec("DELETE FROM push_tokens WHERE vk = ?", vk);
        for (const w of this.ctx.getWebSockets("phone")) if (this.att(w).vk === vk) this.closeWs(w, CLOSE.REVOKED, "revoked");
        return ok();
      }
      case "kick": {
        const target = typeof j.ch === "number" ? this.phoneByCh(j.ch) : null;
        if (target) this.closeWs(target, CLOSE.PROTOCOL, "kicked");
        return ok();
      }
      case "deleteRoom": {
        ok();
        await this.destroy(CLOSE.ROOM_GONE, "room deleted", ws);
        return this.closeWs(ws, CLOSE.ROOM_GONE, "room deleted");
      }
      case "pushToken": {
        if (a.pair) return err(ERR.STATE);
        const platform = j.platform;
        const env = j.env;
        const token = j.token;
        if (!PUSH_PLATFORMS.includes(platform as never) || !PUSH_ENVS.includes(env as never)) return err(ERR.BAD_REQUEST);
        if (platform === "apns" ? !isApnsToken(token) : !isFcmToken(token)) return err(ERR.BAD_REQUEST);
        const tok = platform === "apns" ? String(token).toLowerCase() : String(token);
        this.sql.exec("INSERT OR REPLACE INTO push_tokens (vk, platform, env, token, updated) VALUES (?, ?, ?, ?, ?)", a.vk, platform as string, env as string, tok, now);
        return ok();
      }
      case "pushTokenClear": {
        if (a.pair) return err(ERR.STATE);
        this.sql.exec("DELETE FROM push_tokens WHERE vk = ?", a.vk);
        return ok();
      }
      case "push":
        return this.push(ws, j, id, now);
    }
  }

  private addPhone(vk: string, now: number): boolean {
    const have = this.phones();
    if (have.includes(vk)) return true;
    if (have.length >= this.lim.maxPhoneVerifiers) return false;
    this.sql.exec("INSERT INTO phones (vk, added) VALUES (?, ?)", vk, now);
    return true;
  }

  private async push(ws: WebSocket, j: Record<string, unknown>, id: string | undefined, now: number): Promise<void> {
    const err = (code: ErrCode) => this.sendJson(ws, { t: "err", id, code });
    const ct = j.ct;
    const cid = j.collapseId;
    if (typeof ct !== "string" || ct.length < PUSH_CT_MIN || ct.length > PUSH_CT_MAX || !/^[A-Za-z0-9_-]+$/.test(ct)) return err(ERR.BAD_REQUEST);
    if (cid !== undefined && (typeof cid !== "string" || !COLLAPSE_RE.test(cid))) return err(ERR.BAD_REQUEST);
    if (!this.env.PUSH) return err(ERR.PUSH_OFF);
    const tokens = this.sql.exec("SELECT vk, platform, env, token FROM push_tokens").toArray();
    if (!tokens.length) return err(ERR.NO_TOKENS);
    this.sql.exec("DELETE FROM push_log WHERE ts <= ?", now - 86_400_000);
    const lastMin = Number(this.sql.exec("SELECT COUNT(*) AS n FROM push_log WHERE ts > ?", now - 60_000).one().n);
    const lastDay = Number(this.sql.exec("SELECT COUNT(*) AS n FROM push_log").one().n);
    if (lastMin >= this.lim.pushPerMin || lastDay >= this.lim.pushPerDay) return err(ERR.RATE);
    this.sql.exec("INSERT INTO push_log (ts) VALUES (?)", now);

    let sent = 0;
    let failed = 0;
    let pruned = 0;
    for (const t of tokens) {
      let r: { status?: number; dead?: boolean } = {};
      try {
        const res = await this.env.PUSH.fetch("https://push.internal/v2/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ platform: t.platform, env: t.env, token: t.token, ct, ...(cid ? { collapseId: cid } : {}) }),
        });
        r = await res.json();
      } catch {
        r = {};
      }
      if (r.status === 200) sent++;
      else failed++;
      if (r.dead) {
        this.sql.exec("DELETE FROM push_tokens WHERE vk = ? AND platform = ? AND token = ?", t.vk, t.platform, t.token);
        pruned++;
      }
    }
    this.sendJson(ws, { t: "pushResult", id, sent, failed, pruned });
  }
}
