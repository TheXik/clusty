// Test helpers: open sockets to the relay running in the test pool, and wait for messages.
import { exports } from "cloudflare:workers";
import { env } from "cloudflare:test";
import {
  bridgeAdmitKey, generateKeyPair, pairAdmitKey, randomBytes, roomId, signAdmission, toB64url, toHex,
  type AdmitKey, type KeyPair, type Role,
} from "../client/src/index.ts";

export const BASE = "https://relay.test";

export function connectReq(room: string, role: string, extra: Record<string, string> = {}): Request {
  return new Request(`${BASE}/v2/connect`, { headers: { upgrade: "websocket", "x-clusty-room": room, "x-clusty-role": role, ...extra } });
}

export async function relayFetch(req: Request): Promise<Response> {
  return (exports as unknown as { default: Fetcher }).default.fetch(req);
}

export function toU8(d: unknown): Uint8Array {
  if (d instanceof ArrayBuffer) return new Uint8Array(d.slice(0));
  if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
  throw new Error(`unexpected binary message type ${Object.prototype.toString.call(d)}`);
}

type Item ={ kind: "text"; v: Record<string, unknown> } | { kind: "bin"; v: Uint8Array };

/** A raw client socket with a message log and waiters. */
export class Sock {
  ws: WebSocket;
  items: Item[] = [];
  cursor = { text: 0, bin: 0 };
  closeInfo: { code: number; reason: string } | null = null;
  sentBins: Uint8Array[] = [];
  private waiters: (() => void)[] = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.accept();
    // Recent compatibility dates default binaryType to "blob" (WHATWG). Clients want ArrayBuffer.
    (ws as unknown as { binaryType: string }).binaryType = "arraybuffer";
    ws.addEventListener("message", (e) => {
      if (typeof e.data === "string") this.items.push({ kind: "text", v: JSON.parse(e.data) });
      else this.items.push({ kind: "bin", v: toU8(e.data) });
      this.wake();
    });
    ws.addEventListener("close", (e) => {
      this.closeInfo = { code: e.code, reason: e.reason };
      this.wake();
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async until<T>(check: () => T | undefined, what: string, ms = 5000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const v = check();
      if (v !== undefined) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await new Promise<void>((res) => {
        this.waiters.push(res);
        setTimeout(res, 50);
      });
    }
  }

  /** Next text (control) message, optionally the next one with this `t`. */
  text(t?: string, ms?: number): Promise<Record<string, unknown>> {
    return this.until(() => {
      const texts = this.items.filter((i) => i.kind === "text") as { kind: "text"; v: Record<string, unknown> }[];
      while (this.cursor.text < texts.length) {
        const v = texts[this.cursor.text++].v;
        if (!t || v.t === t) return v;
      }
      return undefined;
    }, `text ${t ?? ""}`, ms);
  }

  bin(ms?: number): Promise<Uint8Array> {
    return this.until(() => {
      const bins = this.items.filter((i) => i.kind === "bin") as { kind: "bin"; v: Uint8Array }[];
      if (this.cursor.bin < bins.length) return bins[this.cursor.bin++].v;
      return undefined;
    }, "binary", ms);
  }

  closed(ms?: number): Promise<{ code: number; reason: string }> {
    return this.until(() => this.closeInfo ?? undefined, "close", ms);
  }

  send(d: string | Uint8Array | Record<string, unknown>): void {
    if (d instanceof Uint8Array) { this.sentBins.push(d); this.ws.send(d); }
    else this.ws.send(typeof d === "string" ? d : JSON.stringify(d));
  }
}

export async function open(room: string, role: string, extra: Record<string, string> = {}): Promise<Sock> {
  const res = await relayFetch(connectReq(room, role, extra));
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status}`);
  return new Sock(res.webSocket);
}

/** Answers the challenge with a signature from `key`. Returns the socket (admitted or about to be closed). */
export async function admit(room: Uint8Array, role: Role, key: AdmitKey, claim?: Record<string, unknown>, extra: Record<string, string> = {}): Promise<Sock> {
  const s = await open(toHex(room), role, extra);
  const ch = await s.text("challenge");
  const nonce = Uint8Array.from(atob(String(ch.nonce).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  s.send({ t: "auth", v: 2, sig: toB64url(signAdmission(key, role, nonce, room)), ...(claim ? { claim } : {}) });
  return s;
}

export interface Fixture {
  bridgeStatic: KeyPair;
  pid: Uint8Array;
  s: Uint8Array;
  room: Uint8Array;
  roomHex: string;
  bridgeKey: AdmitKey;
  pairKey: AdmitKey;
  exp: number;
}

export function fixture(): Fixture {
  const bridgeStatic = generateKeyPair();
  const pid = randomBytes(16);
  const s = randomBytes(32);
  const room = roomId(bridgeStatic.publicKey, pid);
  return {
    bridgeStatic, pid, s, room, roomHex: toHex(room),
    bridgeKey: bridgeAdmitKey(bridgeStatic.secretKey, room),
    pairKey: pairAdmitKey(s, room),
    exp: Math.floor(Date.now() / 1000) + 300,
  };
}

export function claimOf(f: Fixture): Record<string, unknown> {
  return { bridge: toB64url(f.bridgeKey.publicKey), pair: toB64url(f.pairKey.publicKey), pairExp: f.exp };
}

/** Claims a fresh room and returns the admitted bridge socket. */
export async function claimedRoom(f = fixture()): Promise<{ f: Fixture; bridge: Sock }> {
  const bridge = await admit(f.room, "bridge", f.bridgeKey, claimOf(f));
  const ready = await bridge.text("ready");
  if (ready.role !== "bridge") throw new Error("bridge not ready");
  return { f, bridge };
}

export async function pushCalls(): Promise<{ platform: string; env: string; token: string; ct: string; collapseId?: string }[]> {
  const r = await (env as unknown as { PUSH: Fetcher }).PUSH.fetch("https://push.internal/__calls");
  return r.json();
}

export async function resetPushCalls(): Promise<void> {
  await (env as unknown as { PUSH: Fetcher }).PUSH.fetch("https://push.internal/__reset");
}

export function roomStub(roomHex: string): DurableObjectStub {
  const ns = (env as unknown as { ROOMS: DurableObjectNamespace }).ROOMS;
  return ns.get(ns.idFromName(roomHex));
}
