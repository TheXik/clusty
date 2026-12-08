// Wire format between a Clusty PTY holder (`clusty run`) and its clients (the bridge, `clusty
// attach`). The holder owns the agent's PTY and listens on its own endpoint, so the bridge is only
// a client: a bridge restart never touches the agent.
//
// Endpoint: a unix socket <PAJAMA_HOME>/pty/<id>.sock, mode 0600 in a 0700 folder of this user (the
// gate, like tmux's socket: only this user and root can connect). Next to it <id>.json, the
// holder's metadata, written 0600. Windows later: a named pipe \\.\pipe\clusty-<user>-<id> with a
// user-only ACL, the same frames (endpointFor is the only place that changes).
//
// Frames: 1 byte type, 4 bytes big-endian payload length, payload. JSON payloads are UTF-8 JSON
// objects, OUTPUT and INPUT are raw bytes (never re-encoded, so every byte passes exactly).
import os from "node:os";
import path from "node:path";
import { pajamaHome } from "../config.ts";

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME = 1024 * 1024;

/** Frame types (a plain object: Node's type stripping has no enums). */
export const T = {
  /** client -> holder, JSON {v, role: "bridge" | "attach", cols?, rows?} */
  HELLO: 1,
  /** holder -> client, JSON HolderInfo */
  INFO: 2,
  /** holder -> client, raw bytes the agent wrote */
  OUTPUT: 3,
  /** client -> holder, raw bytes for the agent's input */
  INPUT: 4,
  /** client -> holder, JSON {cols, rows}: this client's terminal size */
  RESIZE: 5,
  /** holder -> client, JSON {cols, rows}: the PTY's size changed */
  SIZE: 6,
  /** holder -> client, JSON {code, signal}: the agent exited, the holder closes next */
  EXIT: 7,
  /** client -> holder, JSON {}: end the agent (SIGHUP, SIGKILL after 3 s), like closing a tab */
  KILL: 8,
  /**
   * client -> holder, JSON {title}: set the outer terminal's window or tab title (OSC 2). Never
   * reaches the agent. Only sent to holders whose INFO lists the "title" cap: an older holder
   * drops a client that sends a frame type it does not know.
   */
  TITLE: 9,
} as const;
export type T = (typeof T)[keyof typeof T];

export interface HolderInfo {
  v: number;
  id: string;
  /** The holder process. The agent's parent. */
  holderPid: number;
  /** The process the holder spawned (the agent itself, or the login shell of a detached tab). */
  childPid: number;
  /** What was started: argv[0] as typed ("claude", "codex", "/bin/zsh"). */
  agent: string;
  argv: string[];
  cwd: string;
  cols: number;
  rows: number;
  /** Started for a phone tab, no outer terminal. */
  detached: boolean;
  startedAt: number;
  /** The PTY's tty path (/dev/ttys012, /dev/pts/3), "" when unknown. */
  tty: string;
  /** TERM_PROGRAM of the outer terminal (Ghostty, WarpTerminal, vscode...), "" when unknown. */
  termProgram: string;
  /** macOS: the outer terminal app's bundle id (__CFBundleIdentifier), "" when unknown. Newer holders only. */
  bundleId?: string;
  /** TERM of the outer terminal, "" when unknown. Newer holders only. */
  term?: string;
  /** The outer terminal's own tty (where `clusty run` was typed), "" when detached or unknown. Newer holders only. */
  outerTty?: string;
  /** The group `clusty run --group` or CLUSTY_GROUP asked for, "" for none. Newer holders only. */
  group?: string;
  /** Optional frames this holder understands ("title"). Missing on older holders. */
  caps?: string[];
}

/** A tty path both sides accept: /dev/ttys012 (macOS) or /dev/pts/3 (Linux). */
export const TTY_RE = /^\/dev\/(ttys\d+|pts\/\d+)$/;

/** Holder ids: 16 lower-case hex characters. CLUSTY_SESSION_ID carries exactly this. */
export const ID_RE = /^[0-9a-f]{16}$/;
export const isHolderId = (v: unknown): v is string => typeof v === "string" && ID_RE.test(v);

export function ptyDir(home = pajamaHome()): string {
  return path.join(home, "pty");
}

/** Where a holder listens. unix: a socket file, Windows: a named pipe (not built yet). */
export function endpointFor(id: string, home = pajamaHome(), platform: NodeJS.Platform = process.platform): string {
  if (!isHolderId(id)) throw new Error("bad holder id");
  if (platform === "win32") return `\\\\.\\pipe\\clusty-${os.userInfo().username.replace(/[^A-Za-z0-9_-]/g, "_")}-${id}`;
  return path.join(ptyDir(home), `${id}.sock`);
}

export function metaFor(id: string, home = pajamaHome()): string {
  if (!isHolderId(id)) throw new Error("bad holder id");
  return path.join(ptyDir(home), `${id}.json`);
}

export function encode(type: T, payload: Buffer | string | object): Buffer {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8");
  if (body.length > MAX_FRAME) throw new Error("frame too large");
  const head = Buffer.allocUnsafe(5);
  head.writeUInt8(type, 0);
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
}

/** Bytes larger than one frame go out as several OUTPUT or INPUT frames, never truncated. */
export function encodeChunks(type: typeof T.OUTPUT | typeof T.INPUT, data: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < data.length; i += MAX_FRAME) out.push(encode(type, data.subarray(i, i + MAX_FRAME)));
  return out;
}

export function parseJson<X = Record<string, unknown>>(b: Buffer): X | null {
  try {
    const v = JSON.parse(b.toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v as X : null;
  } catch { return null; }
}

/** Incremental frame reader. A frame over MAX_FRAME or an unknown type is a protocol error. */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private readonly onFrame: (type: T, payload: Buffer) => void;
  constructor(onFrame: (type: T, payload: Buffer) => void) { this.onFrame = onFrame; }

  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 5) {
      const type = this.buf.readUInt8(0);
      const len = this.buf.readUInt32BE(1);
      if (len > MAX_FRAME || type < T.HELLO || type > T.TITLE) throw new Error("bad frame");
      if (this.buf.length < 5 + len) return;
      const payload = Buffer.from(this.buf.subarray(5, 5 + len));
      this.buf = this.buf.subarray(5 + len);
      this.onFrame(type as T, payload);
    }
  }
}

/** A terminal size both sides accept: 2..1000 columns, 1..500 rows. */
export function cleanSize(v: unknown): { cols: number; rows: number } | null {
  const o = v as { cols?: unknown; rows?: unknown } | null;
  const cols = Math.floor(Number(o?.cols));
  const rows = Math.floor(Number(o?.rows));
  return cols >= 2 && cols <= 1000 && rows >= 1 && rows <= 500 ? { cols, rows } : null;
}
