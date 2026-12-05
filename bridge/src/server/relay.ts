// Relay mode (docs/relay-protocol.md): the bridge dials out to the hosted relay, one WebSocket per room
// (one room per paired phone, plus one while a pairing is open), passes admission with its derived
// Ed25519 key, and runs one Noise XK responder session per phone channel. The server turns every
// finished handshake into a Conn (server.ts) that runs the unchanged v1 JSON protocol.
// Nothing here logs key material, handshake bytes or message content.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import {
  bridgeAdmitKey, CLOSE, CONNECT_PATH, collapseId, fromUtf8, keyPairFromSecret, NoiseTransport, PUSH_PT_MAX, RelayLink,
  ROLE_HEADER, ROOM_HEADER, sealPush, toB64url, toHex, TransportError, TYPE_JSON, utf8, XKHandshake, clustyPrologue,
  type ClaimInfo, type ControlMsg, type KeyPair, type PushContent,
} from "../../../relay/client/src/index.ts";
import { ensureDir, paths } from "../config.ts";
import { log } from "../log.ts";

export type { KeyPair, PushContent };

/** Same cap as the direct WSS path (ws maxPayload): a larger v1 message is fatal for the channel. */
export const RELAY_MAX_MSG = 1024 * 1024;
const PING_MS = 30_000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;
/** Spec section 13: after this many 4401 in a row with the same key the room stops reconnecting. */
const MAX_DENIED = 3;
const OP_TIMEOUT_MS = 10_000;

// ---------- the bridge static key ----------

/**
 * The bridge's Noise static X25519 key: 32 random bytes in <PAJAMA_HOME>/relay-static.key (0600),
 * created once (atomic create-if-absent, so `pair` and `serve` racing on first use agree). A file of the
 * wrong size is never overwritten: that would silently break every relay pairing.
 */
export function loadStaticKey(file = paths.relayKey): KeyPair {
  ensureDir(path.dirname(file));
  if (!fs.existsSync(file)) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, crypto.randomBytes(32), { mode: 0o600 });
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  const st = fs.statSync(file);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  const b = fs.readFileSync(file);
  if (b.length !== 32) throw new Error(`${file} is not a 32-byte key, refusing to use or replace it`);
  return keyPairFromSecret(new Uint8Array(b));
}

/**
 * hello.machine.id, stable across restarts and transports: read from <PAJAMA_HOME>/machine-id, else fixed
 * now from `derive()` (the TLS cert fingerprint's first 16 hex where a cert exists, so direct phones keep
 * their id, else hex(rs)[0..16], which a relay phone also falls back to) and written 0600.
 */
export function ensureMachineId(derive: () => string, file = paths.machineId): string {
  try {
    const v = fs.readFileSync(file, "utf8").trim();
    if (/^[0-9a-f]{16}$/.test(v)) return v;
  } catch { /* first run */ }
  const id = derive().slice(0, 16).toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error("machine id source is not hex");
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${id}\n`, { mode: 0o600 });
  return id;
}

/** Room id as the relay sees it in X-Clusty-Room. */
export const roomHex = (room: Uint8Array): string => toHex(room);

/** b64url of 32 bytes or throws (device records). */
export function b64u32(s: string | undefined, n = 32): Uint8Array {
  const b = Buffer.from(String(s ?? ""), "base64url");
  if (b.length !== n) throw new Error("bad key length");
  return new Uint8Array(b);
}

// ---------- one phone channel ----------

/** One phone socket on a room, after its Noise XK handshake finished. */
export class RelayChannel {
  readonly ch: number;
  readonly room: RelayRoom;
  readonly transport: NoiseTransport;
  /** Message 3 payload: empty on a normal connect, the pairing JSON on a pairing connect. */
  readonly payload3: Uint8Array;
  open = true;
  /** One complete, size-checked, valid UTF-8 v1 message. */
  onText: (text: string) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};

  constructor(room: RelayRoom, ch: number, transport: NoiseTransport, payload3: Uint8Array) {
    this.room = room;
    this.ch = ch;
    this.transport = transport;
    this.payload3 = payload3;
  }

  get handshakeHash(): Uint8Array { return this.transport.handshakeHash; }
  get remoteStatic(): Uint8Array { return this.transport.remoteStatic; }
  get buffered(): number { return this.room.buffered; }

  sendText(text: string): void {
    if (!this.open) return;
    for (const c of this.transport.encode(TYPE_JSON, utf8(text))) this.room.sendData(this.ch, c);
  }

  /** Cuts this channel at the relay (`kick`) and ends it here. */
  kick(code: number = CLOSE.PROTOCOL, reason = "kicked"): void {
    if (!this.open) return;
    void this.room.op({ t: "kick", ch: this.ch }).catch(() => {});
    this.end(code, reason);
  }

  /** Revoked device: the relay forgets the phone verifier (and its push tokens) and closes its sockets. */
  remove(code: number = CLOSE.REVOKED, reason = "revoked"): void {
    if (!this.open) return;
    const v = this.room.spec.phoneVerifier;
    if (v) void this.room.op({ t: "phoneRemove", verifier: toB64url(v) }).catch(() => {});
    else void this.room.op({ t: "kick", ch: this.ch }).catch(() => {});
    this.end(code, reason);
  }

  /** Local end only (the socket is already gone at the relay). */
  end(code: number, reason: string): void {
    if (!this.open) return;
    this.open = false;
    this.room.forget(this.ch, this);
    try { this.onClose(code, reason); } catch { /* the server logs its own errors */ }
  }

  /** One incoming Noise transport message. Throws TransportError on anything fatal. */
  feed(ct: Uint8Array): void {
    const m = this.transport.decode(ct);
    if (!m) return;
    if (m.data.length > RELAY_MAX_MSG) throw new TransportError("message too large");
    let text: string;
    try { text = fromUtf8(m.data); } catch { throw new TransportError("invalid utf-8"); }
    try { JSON.parse(text); } catch { throw new TransportError("invalid json"); }
    this.onText(text);
  }
}

// ---------- one room ----------

export interface RoomSpec {
  /** Relay WebSocket base URL (wss://, ws:// for localhost). */
  url: string;
  room: Uint8Array;
  pid: Uint8Array;
  /** Set for a paired phone's room. A pairing room gets it at pairDone. */
  deviceId?: string;
  /** The phone verifier of that device (phoneRemove). */
  phoneVerifier?: Uint8Array;
  /** First connect of a new pairing only. */
  claim?: ClaimInfo;
}

export interface RelayHooks {
  /** A phone finished its handshake on a room. The server decides what it may do. */
  onChannel(c: RelayChannel): void;
  /** The room passed admission (a pairing room: the QR may be shown now). */
  onReady?(r: RelayRoom): void;
  /** The room will not reconnect again: deleted (4410), revoked (4403), denied too often, or a pairing link that dropped. */
  onGone?(r: RelayRoom, code: number): void;
}

export class RelayRoom {
  readonly key: string;
  spec: RoomSpec;
  ready = false;
  stopped = false;
  private hub: RelayHub;
  private ws: WebSocket | null = null;
  private link: RelayLink | null = null;
  private hs = new Map<number, XKHandshake>();
  private channels = new Map<number, RelayChannel>();
  private attempt = 0;
  private denied = 0;
  private timer: NodeJS.Timeout | null = null;
  private alive = true;

  constructor(hub: RelayHub, spec: RoomSpec) {
    this.hub = hub;
    this.spec = spec;
    this.key = roomHex(spec.room);
  }

  get kind(): "pairing" | "device" { return this.spec.deviceId ? "device" : "pairing"; }
  get buffered(): number { return this.ws?.bufferedAmount ?? 0; }
  get openChannels(): RelayChannel[] { return [...this.channels.values()]; }

  connect(): void {
    if (this.stopped) return;
    this.ready = false;
    const ws = new this.hub.WebSocketImpl(`${this.spec.url}${CONNECT_PATH}`, {
      headers: { [ROOM_HEADER]: this.key, [ROLE_HEADER]: "bridge" },
      perMessageDeflate: false,
      maxPayload: 70 * 1024,
      handshakeTimeout: 15_000,
    });
    ws.binaryType = "nodebuffer";
    const link = new RelayLink({
      send: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); },
      close: (code, reason) => { try { ws.close(code, reason); } catch { ws.terminate(); } },
    }, { role: "bridge", room: this.spec.room, key: bridgeAdmitKey(this.hub.staticKey.secretKey, this.spec.room), claim: this.spec.claim });
    this.ws = ws;
    this.link = link;
    this.alive = true;
    link.onData = (ch, d) => this.onFrame(ch, d);
    link.onControl = (m) => this.onControl(m);
    ws.on("message", (data, isBinary) => {
      if (this.ws !== ws) return;
      if (isBinary) link.feed(new Uint8Array(data as Buffer));
      else link.feed(String(data));
    });
    ws.on("pong", () => { this.alive = true; });
    ws.on("error", () => {});
    ws.on("close", (code) => {
      if (this.ws !== ws) return;
      link.closed(code);
      this.onLinkClose(code);
    });
    link.ready.then(() => {
      if (this.ws !== ws) return;
      this.ready = true;
      this.attempt = 0;
      this.denied = 0;
      this.spec.claim = undefined; // the room exists now, a reconnect must not claim again
      this.hub.hooks.onReady?.(this);
    }, () => {});
  }

  /** Keepalive: a WebSocket ping every 30 s, a dead socket is terminated (and reconnects). */
  heartbeat(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (!this.alive) { ws.terminate(); return; }
    this.alive = false;
    try { ws.ping(); } catch { /* closing */ }
  }

  sendData(ch: number, data: Uint8Array): void {
    if (this.link && this.ws?.readyState === WebSocket.OPEN) this.link.sendData(ch, data);
  }

  /** A control op with a reply, or a rejection when the link is down or the relay does not answer. */
  op(m: Omit<ControlMsg, "id">): Promise<ControlMsg> {
    const link = this.link;
    if (!link || !this.ready) return Promise.reject(new Error("relay link down"));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("relay op timeout")), OP_TIMEOUT_MS);
      t.unref?.();
      link.op(m).then((r) => { clearTimeout(t); resolve(r); }, (e) => { clearTimeout(t); reject(e); });
    });
  }

  /** Drops a channel from the table (RelayChannel.end calls it). */
  forget(ch: number, c: RelayChannel): void {
    if (this.channels.get(ch) === c) this.channels.delete(ch);
  }

  private onControl(m: ControlMsg): void {
    if (m.t === "peer" && typeof m.ch === "number" && m.up === false) {
      this.hs.delete(m.ch);
      this.channels.get(m.ch)?.end(1001, "phone left the relay");
    }
  }

  private onFrame(ch: number, d: Uint8Array): void {
    const c = this.channels.get(ch);
    try {
      if (c) { c.feed(d); return; }
      let hs = this.hs.get(ch);
      if (!hs) {
        if (this.hs.size >= 16) throw new Error("too many handshakes in flight");
        hs = new XKHandshake({ initiator: false, prologue: clustyPrologue(this.spec.pid), s: this.hub.staticKey });
        hs.readMessage(d); // message 1, payload ignored
        this.sendData(ch, hs.writeMessage());
        this.hs.set(ch, hs);
        return;
      }
      this.hs.delete(ch);
      const payload3 = hs.readMessage(d);
      const nc = new RelayChannel(this, ch, new NoiseTransport(hs.finish()), payload3);
      this.channels.set(ch, nc);
      this.hub.hooks.onChannel(nc);
    } catch {
      // A failed handshake or transport (bad tag, unknown type, oversize, bad UTF-8 or JSON) is fatal for
      // this channel only: kick it, the phone reconnects and starts over.
      this.hs.delete(ch);
      if (c) c.kick(CLOSE.PROTOCOL, "noise failure");
      else void this.op({ t: "kick", ch }).catch(() => {});
    }
  }

  private onLinkClose(code: number): void {
    this.ready = false;
    this.link = null;
    this.ws = null;
    this.hs.clear();
    for (const c of [...this.channels.values()]) c.end(1001, "relay link closed");
    if (this.stopped) return;
    if (code === CLOSE.DENIED) this.denied++;
    // Pairing rooms never come back: the claim works once and the pairing secret is single use.
    const gone = code === CLOSE.ROOM_GONE || code === CLOSE.REVOKED || this.denied >= MAX_DENIED || this.kind === "pairing";
    if (gone) {
      this.stopped = true;
      this.hub.dropRoom(this);
      log.warn("relay room closed for good", { room: this.key.slice(0, 12), code, kind: this.kind });
      this.hub.hooks.onGone?.(this, code);
      return;
    }
    const base = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(this.attempt, 16));
    this.attempt++;
    const wait = Math.round(base / 2 + Math.random() * base / 2);
    log.info("relay link down, reconnecting", { room: this.key.slice(0, 12), code, inMs: wait });
    this.timer = setTimeout(() => { this.timer = null; this.connect(); }, wait);
    this.timer.unref?.();
  }

  /** Stops for good: no reconnect, every channel ends. */
  close(): void {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const ws = this.ws;
    this.ws = null;
    this.link = null;
    this.ready = false;
    for (const c of [...this.channels.values()]) c.end(1001, "relay room closed");
    this.hs.clear();
    if (ws) { try { ws.close(1000, "bye"); } catch { ws.terminate(); } }
    this.hub.dropRoom(this);
  }

  /** `deleteRoom` (revoke, refused pairing), best effort, then close. */
  async destroy(): Promise<void> {
    try { if (this.ready) await this.op({ t: "deleteRoom" }); } catch { /* the room idles out at the relay */ }
    this.close();
  }
}

// ---------- all rooms ----------

export class RelayHub {
  readonly staticKey: KeyPair;
  readonly hooks: RelayHooks;
  readonly WebSocketImpl: typeof WebSocket;
  private rooms = new Map<string, RelayRoom>();
  private pingTimer: NodeJS.Timeout | null = null;

  constructor(staticKey: KeyPair, hooks: RelayHooks, o: { WebSocketImpl?: typeof WebSocket } = {}) {
    this.staticKey = staticKey;
    this.hooks = hooks;
    this.WebSocketImpl = o.WebSocketImpl ?? WebSocket;
    this.pingTimer = setInterval(() => { for (const r of this.rooms.values()) r.heartbeat(); }, PING_MS);
    this.pingTimer.unref?.();
  }

  get publicKey(): Uint8Array { return this.staticKey.publicKey; }

  room(key: string): RelayRoom | undefined { return this.rooms.get(key); }
  all(): RelayRoom[] { return [...this.rooms.values()]; }
  byDevice(deviceId: string): RelayRoom | undefined { return this.all().find((r) => r.spec.deviceId === deviceId); }

  /** Opens (or returns) the room. An existing room keeps its link. */
  open(spec: RoomSpec): RelayRoom {
    const key = roomHex(spec.room);
    const have = this.rooms.get(key);
    if (have) return have;
    const r = new RelayRoom(this, spec);
    this.rooms.set(key, r);
    r.connect();
    return r;
  }

  dropRoom(r: RelayRoom): void {
    if (this.rooms.get(r.key) === r) this.rooms.delete(r.key);
  }

  stop(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const r of this.all()) r.close();
  }
}

// ---------- push ----------

/**
 * The push request for one relay device (spec section 11): sealed content, collapse id from the
 * device's collapse key. Throws when the content does not fit the 3072-character cap.
 */
export function relayPushRequest(room: Uint8Array, pushEncKey: Uint8Array, collapseKey: Uint8Array, content: PushContent, collapseName?: string): { ct: string; collapseId?: string } {
  if (Buffer.byteLength(JSON.stringify(content)) > PUSH_PT_MAX) throw new Error("push content too large");
  return { ct: sealPush(pushEncKey, room, content), ...(collapseName ? { collapseId: collapseId(collapseKey, collapseName) } : {}) };
}

/**
 * Best effort `deleteRoom` for rooms the bridge cannot reach through a running server (`devices rm`,
 * `kill`): admits as the bridge (replacing a running bridge's socket for that room) and deletes it.
 */
export async function deleteRooms(staticKey: KeyPair, rooms: { url: string; room: Uint8Array; pid: Uint8Array }[], timeoutMs = 5000): Promise<number> {
  let done = 0;
  const hub = new RelayHub(staticKey, { onChannel: (c) => c.kick() });
  try {
    await Promise.all(rooms.map(async (spec) => {
      const r = hub.open(spec);
      const end = Date.now() + timeoutMs;
      while (!r.ready && !r.stopped && Date.now() < end) await new Promise((res) => setTimeout(res, 50));
      if (!r.ready) return;
      try { await r.op({ t: "deleteRoom" }); done++; } catch { /* idles out at the relay */ }
    }));
  } finally {
    hub.stop();
  }
  return done;
}
