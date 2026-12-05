// The bridge end of ~/.pajama/takeover.sock (0600 socket in a 0700 dir). Two kinds of peers:
// the Clusty extension through native-host.mjs (which passes Chrome's bytes through unchanged) and
// `pajama takeover offer`. Every message is native messaging framing: uint32 little-endian length,
// then UTF-8 JSON. Host-to-extension messages stay under Chrome's 1 MB limit. Nothing here logs
// message bodies: frames and typed text pass through without a trace.
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { ensureDir } from "../config.ts";
import { log } from "../log.ts";

export const MAX_IN = 32 * 1024 * 1024;
export const MAX_OUT = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

export function encodeMsg(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
}

/** Splits a byte stream into native messaging JSON messages. Throws on an oversized or broken one. */
export class MsgDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private max: number;
  constructor(max = MAX_IN) { this.max = max; }

  push(chunk: Buffer): unknown[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: unknown[] = [];
    while (this.buf.length >= 4) {
      const n = this.buf.readUInt32LE(0);
      if (n > this.max) throw new Error("message too large");
      if (this.buf.length < 4 + n) break;
      const body = this.buf.subarray(4, 4 + n);
      this.buf = this.buf.subarray(4 + n);
      out.push(JSON.parse(body.toString("utf8")));
    }
    return out;
  }
}

type Msg = Record<string, unknown> & { t?: unknown };

/** One peer on the socket. `request` sends {rid, ...} and waits for {t:"reply", rid}. */
export class Peer extends EventEmitter {
  role: "extension" | "cli" | null = null;
  origin = "";
  readonly sock: net.Socket;
  private rid = 0;
  private waiting = new Map<number, { resolve: (m: Msg) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  closed = false;

  constructor(sock: net.Socket) {
    super();
    this.sock = sock;
    const dec = new MsgDecoder();
    sock.on("data", (chunk: Buffer) => {
      let msgs: unknown[];
      try { msgs = dec.push(chunk); } catch { sock.destroy(); return; }
      for (const m of msgs) this.onMsg(m as Msg);
    });
    sock.on("close", () => {
      this.closed = true;
      for (const w of this.waiting.values()) { clearTimeout(w.timer); w.reject(new Error("extension disconnected")); }
      this.waiting.clear();
      this.emit("close");
    });
    sock.on("error", () => {});
  }

  private onMsg(m: Msg): void {
    if (!m || typeof m !== "object") return;
    // PAJAMA_DEBUG only, and only the message type: never a body.
    if (m.t !== "frame") log.debug("takeover link message", { role: this.role, t: typeof m.t === "string" ? m.t.slice(0, 24) : null });
    if (m.t === "reply" && typeof m.rid === "number") {
      const w = this.waiting.get(m.rid);
      if (!w) return;
      this.waiting.delete(m.rid);
      clearTimeout(w.timer);
      if (m.ok === true) w.resolve(m);
      else w.reject(new Error(String(m.error ?? "failed").slice(0, 200)));
      return;
    }
    this.emit("message", m);
  }

  send(obj: Record<string, unknown>): boolean {
    if (this.closed) return false;
    const b = encodeMsg(obj);
    if (b.length > MAX_OUT) return false;
    this.sock.write(b);
    return true;
  }

  request(obj: Record<string, unknown>, ms = REQUEST_TIMEOUT_MS): Promise<Msg> {
    return new Promise((resolve, reject) => {
      if (this.closed) { reject(new Error("extension disconnected")); return; }
      const rid = ++this.rid;
      const timer = setTimeout(() => { this.waiting.delete(rid); reject(new Error("extension did not answer")); }, ms);
      this.waiting.set(rid, { resolve, reject, timer });
      if (!this.send({ ...obj, rid })) { clearTimeout(timer); this.waiting.delete(rid); reject(new Error("message too large")); }
    });
  }

  close(): void { this.sock.destroy(); }
}

/**
 * Listens on `sockPath` (0600) inside a plain 0700 folder of this user. A live socket of another
 * bridge is never stolen: listen() fails and the caller keeps takeover off. A stale one (nobody
 * answers) is removed first. Returns the server and the socket's inode for the periodic re-check.
 */
export async function listenLink(sockPath: string, onPeer: (p: Peer) => void): Promise<{ server: net.Server; ino: number }> {
  const dir = path.dirname(sockPath);
  ensureDir(dir);
  const d = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!d.isDirectory() || d.isSymbolicLink() || (uid !== undefined && d.uid !== uid)) throw new Error("the takeover socket folder is not a plain folder of this user");
  if (fs.existsSync(sockPath) || isLink(sockPath)) {
    const st = fs.lstatSync(sockPath);
    if (!st.isSocket()) throw new Error(`${sockPath} exists and is not a socket`);
    const alive = await new Promise<boolean>((resolve) => {
      const c = net.connect(sockPath);
      c.once("connect", () => { c.destroy(); resolve(true); });
      c.once("error", () => resolve(false));
    });
    if (alive) throw new Error("another bridge owns the takeover socket");
    fs.rmSync(sockPath, { force: true });
  }
  const server = net.createServer((sock) => onPeer(new Peer(sock)));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => { server.off("error", reject); resolve(); });
  });
  fs.chmodSync(sockPath, 0o600);
  return { server, ino: fs.lstatSync(sockPath).ino };
}

function isLink(p: string): boolean {
  try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/**
 * The socket must still be ours: same inode, a socket, mode 0600 in a 0700 folder (fixed if loosened).
 * False when it was replaced or removed (the caller turns takeover off), like hooks.sock.
 */
export function socketStillOurs(sockPath: string, ino: number): boolean {
  try {
    const st = fs.lstatSync(sockPath);
    if (st.ino !== ino || !st.isSocket()) return false;
    if ((st.mode & 0o077) !== 0) fs.chmodSync(sockPath, 0o600);
    const dir = path.dirname(sockPath);
    if ((fs.lstatSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** Client side for the CLI: one request, one reply. */
export async function cliRequest(sockPath: string, msg: Record<string, unknown>, ms = 20_000): Promise<Msg> {
  const sock = net.connect(sockPath);
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("error", (e) => reject(new Error(`the bridge is not running (${(e as NodeJS.ErrnoException).code ?? "error"})`)));
  });
  const peer = new Peer(sock);
  try {
    peer.send({ t: "hello", role: "cli" });
    return await peer.request(msg, ms);
  } finally {
    peer.close();
  }
}
