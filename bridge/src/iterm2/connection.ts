import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import protobuf from "protobufjs";
import WebSocket from "ws";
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
    const { cookie, key } = await requestCookie();
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket("ws://localhost/", ["api.iterm2.com"], {
        createConnection: () => net.connect(this.socketPath),
        headers: {
          Origin: "ws://localhost/",
          "x-iterm2-library-version": "node 1.0",
          "x-iterm2-advisory-name": "Pajama",
          "x-iterm2-disable-auth-ui": "true",
          "x-iterm2-cookie": cookie,
          "x-iterm2-key": key,
        },
        perMessageDeflate: false,
        maxPayload: 256 * 1024 * 1024,
      });
      ws.binaryType = "nodebuffer";
      ws.once("upgrade", (res) => {
        this.protocolVersion = String(res.headers["x-iterm2-protocol-version"] || "");
      });
      ws.once("open", () => { this.ws = ws; resolve(); });
      ws.once("unexpected-response", (_req, res) => {
        reject(new Error(`iTerm2 rejected the API connection (HTTP ${res.statusCode})`));
      });
      ws.once("error", (e) => reject(e));
      ws.on("message", (data: Buffer) => this.onMessage(data));
      ws.on("close", () => {
        this.ws = null;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error("iTerm2 connection closed")); }
        this.pending.clear();
        this.emit("close");
      });
    });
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
