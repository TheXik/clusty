// Relay link (admission + control ops) and the Noise sessions on top of it, for both roles.
// Transport-agnostic: hand it anything with send() and close(), then feed it incoming messages with
// feed() and the close with closed(). Works with the `ws` package on Node and with workerd WebSockets.
import { concat, fromB64, readU32be, toB64url, u32be } from "./bytes.ts";
import { signAdmission, type AdmitKey } from "./keys.ts";
import { XKHandshake, clustyPrologue, type KeyPair } from "./noise.ts";
import { CH_BYTES, CLOSE, MAX_CONTROL_BYTES, type Role } from "./protocol.ts";
import { NoiseTransport } from "./transport.ts";

export interface WsLike {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type Incoming = string | ArrayBuffer | Uint8Array;

export interface ControlMsg { t: string; id?: string; [k: string]: unknown }

export interface ClaimInfo {
  /** Bridge admission verifier (Ed25519 public key). */
  bridge: Uint8Array;
  /** One-time pairing verifier and its expiry (unix seconds). */
  pair: Uint8Array;
  pairExp: number;
}

export interface LinkOptions {
  role: Role;
  room: Uint8Array;
  key: AdmitKey;
  /** Bridge only, first connect of a new pairing: create the room. */
  claim?: ClaimInfo;
}

function toBytes(d: ArrayBuffer | Uint8Array): Uint8Array {
  return d instanceof Uint8Array ? d : new Uint8Array(d);
}

/** Admission and control channel to the relay. Binary frames go to onData. */
export class RelayLink {
  readonly role: Role;
  readonly ready: Promise<ControlMsg>;
  /** Phone: one Noise message. Bridge: channel id + one Noise message. */
  onData: (ch: number, data: Uint8Array) => void = () => {};
  /** Relay control messages other than replies: peer, bridge, ... */
  onControl: (m: ControlMsg) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};
  isReady = false;
  private ws: WsLike;
  private o: LinkOptions;
  private resolveReady!: (m: ControlMsg) => void;
  private rejectReady!: (e: Error) => void;
  private pending = new Map<string, { resolve: (m: ControlMsg) => void; reject: (e: Error) => void }>();
  private nextId = 1;

  constructor(ws: WsLike, o: LinkOptions) {
    this.ws = ws;
    this.o = o;
    this.role = o.role;
    this.ready = new Promise((res, rej) => { this.resolveReady = res; this.rejectReady = rej; });
    this.ready.catch(() => {});
  }

  feed(data: Incoming): void {
    if (typeof data !== "string") {
      if (!this.isReady) return this.fail(CLOSE.PROTOCOL, "binary before ready");
      const b = toBytes(data);
      if (this.role === "bridge") {
        if (b.length < CH_BYTES) return;
        this.onData(readU32be(b, 0), b.subarray(CH_BYTES));
      } else {
        this.onData(0, b);
      }
      return;
    }
    if (data.length > MAX_CONTROL_BYTES) return;
    let m: ControlMsg;
    try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m.t !== "string") return;
    if (m.t === "challenge" && !this.isReady) {
      const nonce = fromB64(String(m.nonce));
      const sig = signAdmission(this.o.key, this.o.role, nonce, this.o.room);
      const auth: Record<string, unknown> = { t: "auth", v: 2, sig: toB64url(sig) };
      if (this.o.claim) {
        auth.claim = { bridge: toB64url(this.o.claim.bridge), pair: toB64url(this.o.claim.pair), pairExp: this.o.claim.pairExp };
      }
      this.ws.send(JSON.stringify(auth));
      return;
    }
    if (m.t === "ready") {
      this.isReady = true;
      this.resolveReady(m);
      return;
    }
    if ((m.t === "ok" || m.t === "err" || m.t === "pushResult") && typeof m.id === "string" && this.pending.has(m.id)) {
      const p = this.pending.get(m.id)!;
      this.pending.delete(m.id);
      if (m.t === "err") p.reject(Object.assign(new Error(String(m.code)), { code: m.code }));
      else p.resolve(m);
      return;
    }
    this.onControl(m);
  }

  closed(code: number, reason = ""): void {
    this.isReady = false;
    this.rejectReady(Object.assign(new Error(`closed ${code}`), { code }));
    for (const p of this.pending.values()) p.reject(Object.assign(new Error(`closed ${code}`), { code }));
    this.pending.clear();
    this.onClose(code, reason);
  }

  private fail(code: number, reason: string): void {
    try { this.ws.close(code, reason); } catch { /* already closed */ }
  }

  /** Sends a control op and waits for its ok / err / pushResult. */
  op(m: Omit<ControlMsg, "id">): Promise<ControlMsg> {
    const id = `c${this.nextId++}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ ...m, id }));
    });
  }

  /** Raw control message without waiting (ping). */
  sendControl(m: ControlMsg): void {
    this.ws.send(JSON.stringify(m));
  }

  sendData(ch: number, data: Uint8Array): void {
    this.ws.send(this.role === "bridge" ? concat(u32be(ch), data) : data);
  }

  close(code = 1000, reason = "bye"): void {
    this.fail(code, reason);
  }
}

/** Phone side of one Noise session through the relay. Restarts the handshake whenever the bridge comes back. */
export class PhoneSession {
  onMessage: (m: unknown) => void = () => {};
  /** Handshake done: the transport carries the handshake hash for auth and the SAS. */
  onSecure: (t: NoiseTransport) => void = () => {};
  onError: (e: Error) => void = () => {};
  transport: NoiseTransport | null = null;
  private hs: XKHandshake | null = null;
  private link: RelayLink;
  private o: { rs: Uint8Array; pid: Uint8Array; s: KeyPair; payload3?: () => Uint8Array };

  constructor(link: RelayLink, o: { rs: Uint8Array; pid: Uint8Array; s: KeyPair; payload3?: () => Uint8Array }) {
    this.link = link;
    this.o = o;
    link.onData = (_ch, d) => this.onFrame(d);
    const prev = link.onControl;
    link.onControl = (m) => {
      if (m.t === "bridge") {
        if (m.up) this.start();
        else { this.transport = null; this.hs = null; }
      }
      prev(m);
    };
  }

  /** Call after link.ready. Sends message 1 if the bridge is online. */
  async begin(): Promise<void> {
    const r = await this.link.ready;
    if (r.bridge) this.start();
  }

  start(): void {
    this.transport = null;
    this.hs = new XKHandshake({ initiator: true, prologue: clustyPrologue(this.o.pid), s: this.o.s, rs: this.o.rs });
    this.link.sendData(0, this.hs.writeMessage());
  }

  private onFrame(d: Uint8Array): void {
    try {
      if (this.transport) {
        const m = this.transport.decodeJson(d);
        if (m !== null) this.onMessage(m);
        return;
      }
      if (!this.hs) return;
      this.hs.readMessage(d);
      const m3 = this.hs.writeMessage(this.o.payload3 ? this.o.payload3() : new Uint8Array(0));
      this.link.sendData(0, m3);
      this.transport = new NoiseTransport(this.hs.finish());
      this.hs = null;
      this.onSecure(this.transport);
    } catch (e) {
      this.transport = null;
      this.hs = null;
      this.onError(e as Error);
      this.link.close(CLOSE.PROTOCOL, "noise failure");
    }
  }

  sendJson(m: unknown): void {
    if (!this.transport) throw new Error("not secure yet");
    for (const c of this.transport.encodeJson(JSON.stringify(m))) this.link.sendData(0, c);
  }
}

export interface BridgePeer {
  ch: number;
  transport: NoiseTransport;
  /** Message 3 payload: empty for a normal connect, the pairing JSON for a pairing connect. */
  payload3: Uint8Array;
}

/** Bridge side: one responder handshake per phone channel. */
export class BridgeSessions {
  onPeer: (p: BridgePeer) => void = () => {};
  onMessage: (ch: number, m: unknown) => void = () => {};
  onPeerGone: (ch: number) => void = () => {};
  private link: RelayLink;
  private s: KeyPair;
  private pid: Uint8Array;
  private hs = new Map<number, XKHandshake>();
  private peers = new Map<number, NoiseTransport>();

  constructor(link: RelayLink, o: { s: KeyPair; pid: Uint8Array }) {
    this.link = link;
    this.s = o.s;
    this.pid = o.pid;
    link.onData = (ch, d) => this.onFrame(ch, d);
    const prev = link.onControl;
    link.onControl = (m) => {
      if (m.t === "peer" && typeof m.ch === "number" && !m.up) this.drop(m.ch);
      prev(m);
    };
  }

  transport(ch: number): NoiseTransport | undefined {
    return this.peers.get(ch);
  }

  private drop(ch: number): void {
    const had = this.peers.delete(ch) || this.hs.delete(ch);
    if (had) this.onPeerGone(ch);
  }

  private onFrame(ch: number, d: Uint8Array): void {
    try {
      const t = this.peers.get(ch);
      if (t) {
        const m = t.decodeJson(d);
        if (m !== null) this.onMessage(ch, m);
        return;
      }
      let hs = this.hs.get(ch);
      if (!hs) {
        hs = new XKHandshake({ initiator: false, prologue: clustyPrologue(this.pid), s: this.s });
        hs.readMessage(d);
        this.link.sendData(ch, hs.writeMessage());
        this.hs.set(ch, hs);
        return;
      }
      const payload3 = hs.readMessage(d);
      this.hs.delete(ch);
      const tr = new NoiseTransport(hs.finish());
      this.peers.set(ch, tr);
      this.onPeer({ ch, transport: tr, payload3 });
    } catch {
      // Bad handshake or a broken transport (bad tag, unknown type, oversize): the session is cut at the
      // relay, the phone reconnects and starts over.
      this.hs.delete(ch);
      this.peers.delete(ch);
      void this.link.op({ t: "kick", ch }).catch(() => {});
    }
  }

  sendJson(ch: number, m: unknown): void {
    const t = this.peers.get(ch);
    if (!t) throw new Error(`no secure session on channel ${ch}`);
    for (const c of t.encodeJson(JSON.stringify(m))) this.link.sendData(ch, c);
  }
}
