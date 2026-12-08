// The Clusty PTY holder (`clusty run <agent> [args]`): owns the agent's PTY so any terminal can be
// read from the phone. It sits between the outer terminal (Ghostty, Terminal.app, Warp, ...) and
// the agent, passing every byte through unchanged both ways, and serves the same stream to the
// bridge and to `clusty attach` clients over its own endpoint (protocol.ts). The bridge is only a
// client, so a bridge restart never touches the agent.
//
// Size: every client with a terminal (the outer one, attach clients) has a size, and the most
// recently active one (input or resize) sets the PTY's size, like dtach. The bridge has no size.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { cleanLabel } from "../terminal/types.ts";
import { cleanSize, encode, encodeChunks, endpointFor, FrameDecoder, type HolderInfo, metaFor, parseJson, PROTOCOL_VERSION, ptyDir, T, TTY_RE } from "./protocol.ts";

/** What the holder needs from a PTY implementation (node-pty now, ConPTY on Windows later). */
export interface PtyChild {
  readonly pid: number;
  /** The tty path, "" when the implementation cannot tell. */
  readonly ttyPath: string;
  onData(cb: (data: Buffer) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
  write(data: Buffer): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause?(): void;
  resume?(): void;
}

export type Spawner = (file: string, args: string[], o: { cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv; name: string }) => PtyChild;

/**
 * The PTY of this runtime: node-pty under node (a checkout), Bun's built-in PTY in the compiled
 * clusty binary. node-pty does not work under Bun 1.4 (the child gets SIGHUP at once and no data
 * arrives), so the binary does not ship it at all.
 */
export async function ptySpawner(): Promise<Spawner> {
  return bunPtyAvailable() ? bunPtySpawner() : nodePtySpawner();
}

interface BunTerminal { write(d: Buffer | string): number; resize(cols: number, rows: number): void; close(): void }
interface BunSubprocess { pid: number; exited: Promise<number>; exitCode: number | null; signalCode: string | null; terminal?: BunTerminal; kill(sig?: string | number): void }
type BunSpawn = (cmd: string[], o: { cwd: string; env: Record<string, string>; terminal: { cols: number; rows: number; data(t: unknown, d: Uint8Array): void } }) => BunSubprocess;

/** True under Bun with its PTY API (Bun.spawn's `terminal` option, Bun 1.3.5 and newer). */
export function bunPtyAvailable(): boolean {
  const b = (globalThis as { Bun?: { Terminal?: unknown; spawn?: unknown } }).Bun;
  return !!b && typeof b.Terminal === "function" && typeof b.spawn === "function";
}

/** The tty of a pid from the kernel (ps), "/dev/ttys004" or "/dev/pts/3", "" when unknown. */
export function ttyOfPid(pid: number): string {
  try {
    const t = execFileSync("/bin/ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    return /^(ttys\d+|pts\/\d+)$/.test(t) ? `/dev/${t}` : "";
  } catch {
    return "";
  }
}

/**
 * Bun's built-in PTY as a Spawner, the same contract as node-pty: TERM is the terminal name, kill
 * defaults to SIGHUP, exit reports exitCode 0 plus the signal number when a signal ended the child.
 * No pause or resume (Bun's terminal has no flow control): output is never dropped, it queues.
 */
export function bunPtySpawner(): Spawner {
  const spawn = (globalThis as unknown as { Bun: { spawn: BunSpawn } }).Bun.spawn;
  return (file, args, o) => {
    let onData: ((d: Buffer) => void) | null = null;
    const early: Buffer[] = [];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(o.env)) if (typeof v === "string") env[k] = v;
    env.TERM = o.name;
    const proc = spawn([file, ...args], {
      cwd: o.cwd,
      env,
      terminal: { cols: o.cols, rows: o.rows, data(_t, d) { const b = Buffer.from(d); if (onData) onData(b); else early.push(b); } },
    });
    let tty: string | null = null;
    return {
      pid: proc.pid,
      get ttyPath() { return tty ??= ttyOfPid(proc.pid); },
      onData: (cb) => { onData = cb; for (const b of early.splice(0)) cb(b); },
      onExit: (cb) => {
        void proc.exited.then(() => {
          // Let the last output arrive first, like node-pty's exit after the read side closed.
          setTimeout(() => {
            try { proc.terminal?.close(); } catch { /* closed */ }
            const sig = proc.signalCode ? (os.constants.signals as Record<string, number>)[proc.signalCode] ?? 0 : 0;
            cb(sig ? { exitCode: 0, signal: sig } : { exitCode: proc.exitCode ?? 0 });
          }, 20);
        });
      },
      write: (d) => { try { proc.terminal?.write(d); } catch { /* exited */ } },
      resize: (c, r) => { try { proc.terminal?.resize(c, r); } catch { /* exited */ } },
      kill: (s) => { try { proc.kill(s ?? "SIGHUP"); } catch { /* gone */ } },
    };
  };
}

/** node-pty as a Spawner. Bytes in and out, never decoded (encoding null). */
export async function nodePtySpawner(): Promise<Spawner> {
  const pty = await import("node-pty");
  return (file, args, o) => {
    const p = pty.spawn(file, args, { name: o.name, cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env as Record<string, string>, encoding: null });
    return {
      pid: p.pid,
      get ttyPath() { return String((p as unknown as { ptsName?: string }).ptsName ?? ""); },
      onData: (cb) => { p.onData((d: string | Buffer) => cb(typeof d === "string" ? Buffer.from(d, "utf8") : d)); },
      onExit: (cb) => { p.onExit((e) => cb({ exitCode: e.exitCode, signal: e.signal })); },
      write: (d) => p.write(d),
      resize: (c, r) => { try { p.resize(c, r); } catch { /* exited */ } },
      kill: (s) => { try { p.kill(s); } catch { /* gone */ } },
      pause: () => p.pause(),
      resume: () => p.resume(),
    };
  };
}

/** The outer terminal of an attached `clusty run`. */
export interface LocalTerminal {
  input: Readable;
  output: Writable;
  /** Its size now, null when unknown (not a tty). */
  size(): { cols: number; rows: number } | null;
}

export interface HolderOptions {
  id?: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawn: Spawner;
  /** PAJAMA_HOME (the endpoint and metadata live in <home>/pty). */
  home: string;
  detached: boolean;
  local?: LocalTerminal;
  /** Size until a client with a terminal says otherwise. */
  cols?: number;
  rows?: number;
  /** Output kept for a client that connects later (the bridge after a restart, an attach). */
  ringBytes?: number;
  now?: () => number;
  /** The group to join (`clusty run --group`, CLUSTY_GROUP). The bridge places the session. */
  group?: string;
  /**
   * The outer terminal's tty (where `clusty run` was typed), for "show on computer". May be a
   * promise: it is awaited after the agent is spawned, so finding it never delays the agent.
   */
  outerTty?: string | Promise<string>;
}

interface Client { sock: net.Socket; role: "bridge" | "attach" | null; size: { cols: number; rows: number } | null; activeAt: number }

const MAX_CLIENT_BACKLOG = 8 * 1024 * 1024;
const KILL_GRACE_MS = 3000;

/**
 * The outer terminal's TERM_PROGRAM, or for the Linux terminals that set none (GNOME Terminal,
 * Konsole, Windows Terminal around WSL2, and kitty or Alacritty with a plain TERM) a name from the markers they do set.
 * The bridge turns it into the terminal's name in tab details and error sentences.
 */
export function termProgramOf(env: NodeJS.ProcessEnv): string {
  if (env.TERM_PROGRAM) return String(env.TERM_PROGRAM);
  if (env.KONSOLE_VERSION) return "konsole";
  if (env.GNOME_TERMINAL_SCREEN || env.GNOME_TERMINAL_SERVICE) return "gnome-terminal";
  if (env.KITTY_WINDOW_ID) return "kitty";
  if (env.ALACRITTY_WINDOW_ID || env.ALACRITTY_SOCKET) return "Alacritty";
  if (env.WEZTERM_PANE) return "WezTerm";
  if (env.WT_SESSION) return "windows-terminal";
  return "";
}

export function newHolderId(): string {
  return crypto.randomBytes(8).toString("hex");
}

/** The exit code a shell would report: the code, or 128 + the signal number. */
export function exitCodeOf(e: { exitCode: number; signal?: number }): number {
  return e.signal ? 128 + e.signal : e.exitCode;
}

/** <home>/pty as a 0700 folder of this user, never a symlink or someone else's. */
export function preparePtyDir(home: string): string {
  const dir = ptyDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) throw new Error(`${dir} is not a plain folder of this user`);
  fs.chmodSync(dir, 0o700);
  return dir;
}

export class Holder {
  readonly id: string;
  readonly opts: HolderOptions;
  private child: PtyChild | null = null;
  private server: net.Server | null = null;
  private clients = new Set<Client>();
  private ring: Buffer[] = [];
  private ringSize = 0;
  private size: { cols: number; rows: number };
  private localSize: { cols: number; rows: number } | null = null;
  private localActiveAt = 0;
  private killTimer: NodeJS.Timeout | null = null;
  private info: HolderInfo | null = null;
  private exited = false;
  private resolveDone!: (r: { code: number; signal: number | null }) => void;
  /** Resolves with the agent's exit once the holder has cleaned up. */
  readonly done: Promise<{ code: number; signal: number | null }>;
  private readonly now: () => number;

  constructor(o: HolderOptions) {
    this.opts = o;
    this.id = o.id ?? newHolderId();
    this.now = o.now ?? Date.now;
    this.localSize = o.local?.size() ?? null;
    if (this.localSize) this.localActiveAt = this.now();
    this.size = this.localSize ?? { cols: o.cols ?? 120, rows: o.rows ?? 40 };
    this.done = new Promise((r) => { this.resolveDone = r; });
  }

  get endpoint(): string { return endpointFor(this.id, this.opts.home); }
  get childPid(): number { return this.child?.pid ?? 0; }
  get currentSize(): { cols: number; rows: number } { return { ...this.size }; }

  /** Spawns the agent, then listens. A spawn failure throws before anything is listening. */
  async start(): Promise<void> {
    const o = this.opts;
    const env: NodeJS.ProcessEnv = { ...o.env, CLUSTY_SESSION_ID: this.id };
    const child = o.spawn(o.argv[0], o.argv.slice(1), { cols: this.size.cols, rows: this.size.rows, cwd: o.cwd, env, name: o.env.TERM || "xterm-256color" });
    this.child = child;
    child.onData((d) => this.onOutput(d));
    child.onExit((e) => this.onExit(e));
    if (o.local) {
      o.local.input.on("data", (d: Buffer | string) => {
        this.localActiveAt = this.now();
        this.applySize();
        this.child?.write(typeof d === "string" ? Buffer.from(d, "utf8") : d);
      });
      o.local.output.on("drain", () => this.child?.resume?.());
    }
    const startedAt = this.now();
    // The outer terminal's identity, so the bridge can raise its window. A detached holder has none.
    const outerTty = o.detached ? "" : String(await Promise.resolve(o.outerTty ?? "").catch(() => ""));
    const envStr = (k: string, max: number) => (o.detached ? "" : String(o.env[k] ?? "").replace(/[^A-Za-z0-9._+-]/g, "").slice(0, max));
    this.info = {
      v: PROTOCOL_VERSION, id: this.id, holderPid: process.pid, childPid: child.pid, agent: o.argv[0], argv: o.argv.slice(0, 64).map((a) => a.slice(0, 512)),
      cwd: o.cwd, cols: this.size.cols, rows: this.size.rows, detached: o.detached, startedAt, tty: child.ttyPath, termProgram: termProgramOf(o.env).slice(0, 64),
      bundleId: envStr("__CFBundleIdentifier", 128), term: envStr("TERM", 64), outerTty: TTY_RE.test(outerTty) ? outerTty : "",
      group: o.group ? cleanLabel(o.group, 100) : "", caps: ["title"],
    };
    if (this.exited) return; // gone while the tty was looked up: nothing to serve
    try {
      await this.listen();
    } catch (e) {
      // No endpoint (folder not ours, path too long): the agent still runs, only the phone cannot see it.
      process.stderr.write(`clusty: the phone cannot see this session (${String((e as Error).message).slice(0, 160)})\n`);
    }
  }

  /** The outer terminal changed size (SIGWINCH). */
  localResized(): void {
    const s = this.opts.local?.size();
    if (!s) return;
    this.localSize = s;
    this.localActiveAt = this.now();
    this.applySize();
  }

  /** A signal sent to the holder goes to the agent (SIGTERM, SIGHUP, SIGINT, SIGQUIT). */
  signal(sig: NodeJS.Signals): void {
    this.child?.kill(sig);
  }

  /** Ends the agent like closing a tab: SIGHUP, SIGKILL after a grace period. */
  kill(): void {
    if (!this.child || this.exited) return;
    this.child.kill("SIGHUP");
    if (!this.killTimer) {
      this.killTimer = setTimeout(() => { if (!this.exited) this.child?.kill("SIGKILL"); }, KILL_GRACE_MS);
      this.killTimer.unref();
    }
  }

  private async listen(): Promise<void> {
    const dir = preparePtyDir(this.opts.home);
    const ep = this.endpoint;
    if (process.platform !== "win32" && Buffer.byteLength(ep) > 103) throw new Error("socket path too long, set PAJAMA_HOME to a shorter folder");
    try { fs.unlinkSync(ep); } catch { /* none */ }
    const server = net.createServer((sock) => this.onClient(sock));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // umask for the bind, so the socket is never briefly reachable by others.
      const old = process.umask(0o077);
      try { server.listen(ep, () => { server.off("error", reject); resolve(); }); } finally { process.umask(old); }
    });
    if (process.platform !== "win32") fs.chmodSync(ep, 0o600);
    this.server = server;
    const meta = metaFor(this.id, this.opts.home);
    const tmp = path.join(dir, `.${this.id}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(this.info) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, meta);
  }

  private onClient(sock: net.Socket): void {
    const c: Client = { sock, role: null, size: null, activeAt: 0 };
    this.clients.add(c);
    const dec = new FrameDecoder((type, payload) => this.onFrame(c, type, payload));
    sock.on("data", (d: Buffer) => {
      try { dec.push(d); } catch { sock.destroy(); }
    });
    const drop = () => {
      if (!this.clients.delete(c)) return;
      if (c.size) this.applySize();
    };
    sock.on("close", drop);
    sock.on("error", drop);
    // A client that says nothing in 5 s is dropped.
    const t = setTimeout(() => { if (!c.role) sock.destroy(); }, 5000);
    t.unref();
  }

  private onFrame(c: Client, type: T, payload: Buffer): void {
    if (type === T.HELLO) {
      const h = parseJson<{ v?: unknown; role?: unknown; cols?: unknown; rows?: unknown }>(payload);
      if (!h || h.v !== PROTOCOL_VERSION || (h.role !== "bridge" && h.role !== "attach")) { c.sock.destroy(); return; }
      c.role = h.role;
      c.size = h.role === "attach" ? cleanSize(h) : null;
      if (c.size) c.activeAt = this.now();
      this.send(c, encode(T.INFO, { ...this.info!, cols: this.size.cols, rows: this.size.rows }));
      for (const b of this.ring) for (const f of encodeChunks(T.OUTPUT, b)) this.send(c, f);
      this.applySize();
      if (this.exited) c.sock.end();
      return;
    }
    if (!c.role) { c.sock.destroy(); return; }
    if (type === T.INPUT) {
      if (c.size) { c.activeAt = this.now(); this.applySize(); }
      this.child?.write(payload);
    } else if (type === T.RESIZE) {
      const s = cleanSize(parseJson(payload));
      if (s && c.role === "attach") { c.size = s; c.activeAt = this.now(); this.applySize(); }
    } else if (type === T.KILL) {
      this.kill();
    } else if (type === T.TITLE) {
      this.setOuterTitle(parseJson<{ title?: unknown }>(payload)?.title);
    }
  }

  /**
   * Sets the outer terminal's title (OSC 2) from a client (the phone renamed the tab). Written to
   * the outer terminal only, never to the agent. A detached holder has no outer terminal.
   */
  private setOuterTitle(v: unknown): void {
    const out = this.opts.local?.output;
    if (!out || this.exited || typeof v !== "string") return;
    const title = cleanLabel(v, 200);
    out.write(`\x1b]2;${title}\x07`);
  }

  /** The most recently active sized client (the outer terminal counts as one) sets the PTY size. */
  private applySize(): void {
    let best: { cols: number; rows: number } | null = this.localSize;
    let at = this.localSize ? this.localActiveAt : -1;
    for (const c of this.clients) if (c.size && c.activeAt > at) { best = c.size; at = c.activeAt; }
    if (!best || (best.cols === this.size.cols && best.rows === this.size.rows)) return;
    this.size = { ...best };
    this.child?.resize(best.cols, best.rows);
    this.broadcast(encode(T.SIZE, this.size));
  }

  private onOutput(d: Buffer): void {
    const local = this.opts.local;
    if (local && !local.output.write(d)) this.child?.pause?.();
    this.ring.push(d);
    this.ringSize += d.length;
    const max = this.opts.ringBytes ?? 512 * 1024;
    while (this.ringSize > max && this.ring.length > 1) this.ringSize -= this.ring.shift()!.length;
    if (this.clients.size) for (const f of encodeChunks(T.OUTPUT, d)) this.broadcast(f);
  }

  private send(c: Client, frame: Buffer): void {
    if (c.sock.destroyed) return;
    // A client that stopped reading is dropped (it reconnects and gets the ring), never waited for.
    if (c.sock.writableLength > MAX_CLIENT_BACKLOG) { c.sock.destroy(); return; }
    c.sock.write(frame);
  }

  private broadcast(frame: Buffer): void {
    for (const c of this.clients) if (c.role) this.send(c, frame);
  }

  private onExit(e: { exitCode: number; signal?: number }): void {
    if (this.exited) return;
    this.exited = true;
    if (this.killTimer) clearTimeout(this.killTimer);
    const code = exitCodeOf(e);
    if (this.opts.detached && !this.server) {
      // Died before anyone could attach: the bridge only sees "did not start", so say why on stderr (<id>.err).
      const tail = Buffer.concat(this.ring).toString("utf8").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim().slice(-300);
      process.stderr.write(`clusty: ${this.opts.argv[0]} exited before the session was ready (code ${code}, signal ${e.signal || "none"})${tail ? `: ${tail}` : ""}\n`);
    }
    this.broadcast(encode(T.EXIT, { code, signal: e.signal || null }));
    for (const c of this.clients) c.sock.end();
    this.cleanup();
    this.resolveDone({ code, signal: e.signal || null });
  }

  /** Removes the endpoint and metadata (only our own). */
  cleanup(): void {
    this.server?.close();
    this.server = null;
    for (const f of [this.endpoint, metaFor(this.id, this.opts.home)]) {
      try { fs.unlinkSync(f); } catch { /* gone */ }
    }
  }
}
