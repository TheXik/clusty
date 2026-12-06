import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import protobuf from "protobufjs";
import WebSocket from "ws";
import { pajamaHome } from "../config.ts";
import { log } from "../log.ts";
import { repoFile } from "../runtime.ts";

/** bridge/vendor/api.proto (fetched, gitignored), embedded in the binary when the build had it. */
const PROTO = (() => { try { return repoFile("bridge/vendor/api.proto"); } catch { return ""; } })();

let root: protobuf.Root | null = null;

/** Parses vendor/api.proto with keepCase, so field names match the .proto (snake_case). */
function loadKeepCase(): protobuf.Root {
  if (root) return root;
  if (!PROTO || !fs.existsSync(PROTO)) throw new Error("vendor/api.proto missing, run `npm run fetch-proto` (and rebuild the binary)");
  root = protobuf.parse(fs.readFileSync(PROTO, "utf8"), { keepCase: true }).root;
  return root;
}

/** Loosely typed: the shapes follow vendor/api.proto field names exactly. */
export type Msg = any;

/** Asks iTerm2 for a single-use cookie. Never log the result. */
export function requestCookie(appName = "Pajama"): Promise<{ cookie: string; key: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      ["-e", `tell application "iTerm2" to request cookie and key for app named "${appName}"`],
      { timeout: 20_000 },
      (err, stdout, stderr) => {
        if (err) {
          const why = String(stderr || err.message);
          // -1743: not authorized to send Apple events (Automation permission).
          if (why.includes("-1743")) {
            return reject(new Error("macOS Automation permission for iTerm2 is not granted (osascript -1743)"));
          }
          return reject(new Error(`cookie request failed: ${why.trim().slice(0, 200)}`));
        }
        const [cookie, key] = stdout.trim().split(/\s+/);
        if (!cookie || !key) return reject(new Error("cookie request returned nothing"));
        resolve({ cookie, key });
      },
    );
  });
}

/** The compiled binary runs on Bun, whose built-in `ws` ignores `createConnection` (it would dial TCP localhost:80). */
const IS_BUN = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
/** A path Bun's `ws+unix://` URL takes as is. Bun does not percent-decode it, and iTerm2's own path has a space. */
const URL_SAFE_PATH = /^\/[A-Za-z0-9._\/-]+$/;
/** Open or fail within this long, so a socket that accepts and never answers cannot stall the reconnect loop. */
const CONNECT_TIMEOUT_MS = 20_000;

export interface UnixDial {
  url: string;
  createConnection?: () => net.Socket;
  /** Removes the temporary alias, if one was made. */
  cleanup(): void;
}

/**
 * How to reach a WebSocket server on a unix socket. Node (npm `ws`): ws://localhost/ over
 * `createConnection`. Bun: a `ws+unix://` URL, through a symlink in a fresh 0700 folder when the
 * real path has characters a URL would escape (Bun dials the escaped bytes and finds nothing).
 */
export function unixDial(socketPath: string, bun = IS_BUN): UnixDial {
  if (!bun) return { url: "ws://localhost/", createConnection: () => net.connect(socketPath), cleanup: () => {} };
  if (URL_SAFE_PATH.test(socketPath)) return { url: `ws+unix://${socketPath}`, cleanup: () => {} };
  const base = [path.join(pajamaHome(), "run"), os.tmpdir()].find((d) => URL_SAFE_PATH.test(d));
  if (!base) throw new Error("no folder with a plain path for the iTerm2 socket alias");
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(base, "it2-"));
  const alias = path.join(dir, "s");
  fs.symlinkSync(socketPath, alias);
  return { url: `ws+unix://${alias}`, cleanup: () => { fs.rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * One websocket connection to iTerm2's API unix socket.
 * Emits "notification" (decoded Notification) and "close".
 */
export class ITermConnection extends EventEmitter {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (m: Msg) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  protocolVersion = "";
  private C: protobuf.Type;
  private S: protobuf.Type;

  private socketPath: string;

  constructor(socketPath: string) {
    super();
    this.socketPath = socketPath;
    const r = loadKeepCase();
    this.C = r.lookupType("iterm2.ClientOriginatedMessage");
    this.S = r.lookupType("iterm2.ServerOriginatedMessage");
  }

  async connect(): Promise<void> {
    // Tests only (the compiled-binary smoke test): no AppleScript cookie, the fake server needs none.
    const { cookie, key } = process.env.PAJAMA_ITERM2_NO_COOKIE === "1" ? { cookie: "", key: "" } : await requestCookie();
    const dial = unixDial(this.socketPath);
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (e: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          try { ws.terminate(); } catch { /* already gone */ }
          reject(e);
        };
        const ws = new WebSocket(dial.url, ["api.iterm2.com"], {
          ...(dial.createConnection ? { createConnection: dial.createConnection } : {}),
          headers: {
            Origin: "ws://localhost/",
            "x-iterm2-library-version": "node 1.0",
            "x-iterm2-advisory-name": "Pajama",
            "x-iterm2-disable-auth-ui": "true",
            ...(cookie ? { "x-iterm2-cookie": cookie, "x-iterm2-key": key } : {}),
          },
          perMessageDeflate: false,
          maxPayload: 256 * 1024 * 1024,
        });
        const timer = setTimeout(() => fail(new Error("iTerm2 API socket did not answer")), CONNECT_TIMEOUT_MS);
        ws.binaryType = "nodebuffer";
        ws.once("upgrade", (res) => {
          this.protocolVersion = String(res.headers["x-iterm2-protocol-version"] || "");
        });
        ws.once("open", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.ws = ws;
          resolve();
        });
        ws.once("unexpected-response", (_req, res) => {
          fail(new Error(`iTerm2 rejected the API connection (HTTP ${res.statusCode})`));
        });
        // Every error, not just the first: an "error" without a listener would kill the process.
        // Before open it fails the attempt, after it the "close" that follows reconnects.
        ws.on("error", (e) => {
          if (!settled) fail(e instanceof Error ? e : new Error(String(e)));
          else log.warn("iterm2 socket error", { err: String((e as Error)?.message ?? e) });
        });
        ws.on("message", (data: Buffer) => this.onMessage(data));
        ws.on("close", () => {
          if (!settled) fail(new Error("iTerm2 API socket closed before it opened"));
          if (this.ws !== ws) return;
          this.ws = null;
          for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("iTerm2 connection closed")); }
          this.pending.clear();
          this.emit("close");
        });
      });
    } finally {
      dial.cleanup(); // a connected unix socket no longer needs its path
    }
    log.info("iterm2 connected", { protocol: this.protocolVersion });
  }

  get connected(): boolean { return !!this.ws && this.ws.readyState === WebSocket.OPEN; }

  close(): void { this.ws?.close(); }

  private onMessage(data: Buffer): void {
    let msg: Msg;
    try {
      msg = this.S.toObject(this.S.decode(data), { longs: Number, enums: String, oneofs: true, defaults: false });
    } catch (e) {
      log.warn("iterm2 decode failed", { err: String(e) });
      return;
    }
    if (msg.submessage === "notification") {
      this.emit("notification", msg.notification);
      return;
    }
    const id = Number(msg.id);
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    if (msg.submessage === "error") p.reject(new Error(`iTerm2 error: ${msg.error}`));
    else p.resolve(msg[msg.submessage]);
  }

  /** Sends one request. `field` is the ClientOriginatedMessage oneof field name. */
  call(field: string, body: Msg, timeoutMs = Number(process.env.PAJAMA_ITERM_TIMEOUT_MS) || 15_000): Promise<Msg> {
    if (!this.connected) return Promise.reject(new Error("iTerm2 not connected"));
    const id = this.nextId++;
    const payload: Msg = { id, [field]: body };
    // fromObject converts enum names to numbers (verify() would reject names).
    let buf: Uint8Array;
    try { buf = this.C.encode(this.C.fromObject(payload)).finish(); } catch (e) {
      return Promise.reject(new Error(`bad iTerm2 request ${field}: ${(e as Error).message}`));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`iTerm2 request ${field} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(buf);
    });
  }
}
