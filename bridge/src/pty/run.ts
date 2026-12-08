// `clusty run [--detached] [--id <hex>] [--cwd <dir>] [--cols N --rows N] [--group <name>] [--] <agent> [args...]`
// and `clusty attach <id>`. Kept free of the bridge's heavy imports: the shell shims run this on
// every `claude`, so it must start fast and must never stand between the user and the agent. If the
// PTY layer cannot start (node-pty missing, no prebuilt for this platform), the agent runs directly
// with the terminal's own stdio, exactly as without Clusty.
import { execFile, spawn as cpSpawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pajamaHome } from "../config.ts";
import { Holder, type LocalTerminal, ptySpawner, type Spawner } from "./holder.ts";
import { cleanSize, encode, endpointFor, FrameDecoder, isHolderId, parseJson, PROTOCOL_VERSION, T, TTY_RE } from "./protocol.ts";

export interface RunArgs {
  detached: boolean;
  id?: string;
  cwd: string;
  cols?: number;
  rows?: number;
  /** The tab group to join (created if missing). Else CLUSTY_GROUP. */
  group?: string;
  argv: string[];
}

export function parseRunArgs(args: string[], cwd = process.cwd()): RunArgs {
  const out: RunArgs = { detached: false, cwd, argv: [] };
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { i++; break; }
    if (a === "--detached") out.detached = true;
    else if (a === "--id") { const v = args[++i]; if (!isHolderId(v)) throw new Error("--id needs 16 hex characters"); out.id = v; }
    else if (a === "--cwd") { const v = args[++i]; if (!v || !path.isAbsolute(v)) throw new Error("--cwd needs an absolute folder"); out.cwd = v; }
    else if (a === "--cols") out.cols = Number(args[++i]);
    else if (a === "--rows") out.rows = Number(args[++i]);
    else if (a === "--group") { const v = args[++i]; if (!v || !groupName(v)) throw new Error("--group needs a name"); out.group = groupName(v); }
    else break;
  }
  out.argv = args.slice(i);
  if (!out.argv.length || !out.argv[0]) throw new Error("usage: clusty run [--] <agent> [args...]");
  const s = cleanSize({ cols: out.cols, rows: out.rows });
  if (out.cols !== undefined || out.rows !== undefined) {
    if (!s) throw new Error("--cols and --rows must be a sane terminal size");
    out.cols = s.cols;
    out.rows = s.rows;
  }
  return out;
}

/** A group name as the bridge stores it: control characters out, at most 100 characters, "" for none. */
export function groupName(v: unknown): string {
  return typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 100) : "";
}

/**
 * The tty of the terminal `clusty run` was typed in (this process's controlling tty), for "show on
 * computer". Asynchronous and best effort: Linux reads /proc, macOS asks ps. "" when unknown.
 */
export function outerTtyPath(): Promise<string> {
  if (process.platform === "linux") {
    try { const t = fs.readlinkSync("/proc/self/fd/0"); if (TTY_RE.test(t)) return Promise.resolve(t); } catch { /* not a tty */ }
  }
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "tty=", "-p", String(process.pid)], { timeout: 2000 }, (_e, out) => {
      const t = String(out ?? "").trim();
      resolve(/^(ttys\d+|pts\/\d+)$/.test(t) ? `/dev/${t}` : "");
    });
  });
}

/**
 * Per-agent tweaks, applied by `clusty run` (the agent shims go through it):
 * - aider: `--notifications --notifications-command <hook>` in front of the user's own arguments
 *   (a user's own --notifications-command later on the line still wins, argparse keeps the last).
 *   Aider runs the command when the LLM has finished and waits for input
 *   (https://aider.chat/docs/usage/notifications.html, also AIDER_NOTIFICATIONS_COMMAND). The docs'
 *   examples quote arguments, so it goes through a shell: `exec` makes node aider's direct child and
 *   stdin is /dev/null (it must never read the agent's tty). Only when the hook copy is installed.
 * - amp: AMP_FORCE_BEL=1, so Amp rings the terminal bell when it completes a task or is blocked
 *   waiting for input (https://ampcode.com/docs/cli/settings, amp.notifications.enabled). The
 *   bridge reads that bell from the stream as Amp's status (pty/backend.ts).
 */
export function agentTweaks(argv: string[], env: NodeJS.ProcessEnv, o: { node: string; hookScript: string; hookSock: string; exists?: (p: string) => boolean }): { argv: string[]; env: NodeJS.ProcessEnv } {
  const name = path.basename(argv[0]);
  const exists = o.exists ?? ((p: string) => fs.existsSync(p));
  if (name === "aider" && !argv.some((a) => a === "--notifications-command" || a.startsWith("--notifications-command=")) && exists(o.hookScript)) {
    const safe = [o.node, o.hookScript, o.hookSock].every((p) => path.isAbsolute(p) && !/[\s'"`$\\\u0000-\u001f\u007f]/.test(p));
    if (safe) return { argv: [argv[0], "--notifications", "--notifications-command", `exec '${o.node}' '${o.hookScript}' '${o.hookSock}' aider </dev/null`, ...argv.slice(1)], env };
  }
  if (name === "amp" && env.AMP_FORCE_BEL === undefined) return { argv, env: { ...env, AMP_FORCE_BEL: "1" } };
  return { argv, env };
}

/** Runs the agent with the terminal's own stdio (no PTY layer). Exit code like a shell. */
function runDirect(argv: string[], cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = cpSpawn(argv[0], argv.slice(1), { stdio: "inherit", cwd });
    for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
    // The tty sends SIGINT and SIGQUIT to the whole foreground group: the agent gets them itself.
    process.on("SIGINT", () => {});
    process.on("SIGQUIT", () => {});
    child.on("error", (e) => {
      process.stderr.write(`clusty: ${argv[0]}: ${(e as NodeJS.ErrnoException).code === "ENOENT" ? "command not found" : e.message}\n`);
      resolve((e as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 126);
    });
    child.on("exit", (code, signal) => resolve(signal ? 128 + (os.constants.signals[signal] ?? 0) : code ?? 0));
  });
}

/** True when `name` resolves to an executable on PATH (or is a path to one). */
export function onPath(name: string, pathEnv = process.env.PATH ?? ""): boolean {
  const ok = (p: string) => { try { fs.accessSync(p, fs.constants.X_OK); return fs.statSync(p).isFile(); } catch { return false; } };
  if (name.includes("/")) return ok(name);
  return pathEnv.split(path.delimiter).some((d) => d && ok(path.join(d, name)));
}

export async function runCommand(args: string[], deps: { spawner?: Spawner; home?: string } = {}): Promise<number> {
  let a: RunArgs;
  try { a = parseRunArgs(args); } catch (e) { process.stderr.write(`clusty: ${(e as Error).message}\n`); return 2; }
  const home = deps.home ?? pajamaHome();
  const tw = agentTweaks(a.argv, process.env, { node: process.execPath, hookScript: path.join(home, "hooks", "agent-hook.mjs"), hookSock: path.join(home, "hooks", "hooks.sock") });
  if (!onPath(tw.argv[0])) {
    process.stderr.write(`clusty: ${tw.argv[0]}: command not found\n`);
    return 127;
  }
  let spawner = deps.spawner;
  if (!spawner) {
    try { spawner = await ptySpawner(); } catch {
      if (a.detached) { process.stderr.write("clusty: node-pty is not installed, cannot start a detached session\n"); return 1; }
      return runDirect(tw.argv, a.cwd);
    }
  }
  const stdin = process.stdin;
  const tty = !a.detached && stdin.isTTY && process.stdout.isTTY;
  const local: LocalTerminal | undefined = a.detached ? undefined : {
    input: stdin,
    output: process.stdout,
    size: () => (process.stdout.isTTY ? cleanSize({ cols: process.stdout.columns, rows: process.stdout.rows }) : null),
  };
  const group = a.group ?? (a.detached ? undefined : groupName(process.env.CLUSTY_GROUP) || undefined);
  const outerTty = a.detached || !process.stdin.isTTY ? "" : outerTtyPath();
  const holder = new Holder({ id: a.id, argv: tw.argv, cwd: a.cwd, env: tw.env, spawn: spawner, home, detached: a.detached, local, cols: a.cols, rows: a.rows, group, outerTty });
  try {
    await holder.start();
  } catch (e) {
    if (a.detached) { process.stderr.write(`clusty: ${(e as Error).message}\n`); return 1; }
    // The PTY layer failed: run the agent directly, the user loses nothing but the phone view.
    return runDirect(tw.argv, a.cwd);
  }
  const restore = () => { if (tty) { try { stdin.setRawMode(false); } catch { /* closed */ } } };
  const raw = () => {
    stdin.setRawMode(true);
    // libuv's raw mode keeps output post-processing (ONLCR), which would turn the agent's "\r\n"
    // into "\r\r\n". Like tmux and dtach, the outer tty passes output untouched. setRawMode(false)
    // restores the saved original settings, opost included.
    spawnSync("stty", ["-opost"], { stdio: ["inherit", "ignore", "ignore"], timeout: 2000 });
  };
  if (tty) raw();
  if (local) stdin.resume();
  if (process.stdout.isTTY) process.stdout.on("resize", () => holder.localResized());
  for (const sig of ["SIGTERM", "SIGHUP", "SIGINT", "SIGQUIT"] as const) process.on(sig, () => holder.signal(sig));
  // After a stop (the user's shell resumed us), the outer terminal needs raw mode again.
  process.on("SIGCONT", () => { if (tty) { try { raw(); } catch { /* closed */ } } holder.localResized(); });
  process.on("exit", restore);
  const r = await holder.done;
  restore();
  if (local) stdin.pause();
  // Let the last bytes reach the terminal before exiting.
  await new Promise<void>((res) => (process.stdout.writableLength ? process.stdout.once("drain", () => res()) : res()));
  return r.code;
}

/**
 * `clusty attach <id>`: joins a running holder like dtach. Raw mode, bytes both ways, this
 * terminal's size counts while it is the most recently active. Ctrl-\ detaches (the agent keeps
 * running). Exit code: the agent's when it ends while attached, 0 on detach.
 */
export async function attachCommand(args: string[], home = pajamaHome()): Promise<number> {
  const id = args[0];
  if (!isHolderId(id)) { process.stderr.write("usage: clusty attach <id>   (16 hex characters, see `clusty ls`)\n"); return 2; }
  const stdin = process.stdin;
  const tty = stdin.isTTY && process.stdout.isTTY;
  return new Promise<number>((resolve) => {
    const sock = net.createConnection(endpointFor(id, home));
    let code = 0;
    const finish = (c: number) => {
      if (tty) { try { stdin.setRawMode(false); } catch { /* closed */ } }
      stdin.pause();
      resolve(c);
    };
    sock.on("error", (e) => { process.stderr.write(`clusty: cannot attach to ${id} (${(e as NodeJS.ErrnoException).code ?? e.message})\n`); finish(1); });
    sock.on("close", () => finish(code));
    const dec = new FrameDecoder((type, payload) => {
      if (type === T.OUTPUT) process.stdout.write(payload);
      else if (type === T.EXIT) code = Number(parseJson<{ code?: number }>(payload)?.code ?? 0);
    });
    sock.on("data", (d: Buffer) => { try { dec.push(d); } catch { sock.destroy(); } });
    sock.on("connect", () => {
      const size = cleanSize({ cols: process.stdout.columns, rows: process.stdout.rows });
      sock.write(encode(T.HELLO, { v: PROTOCOL_VERSION, role: "attach", ...(size ?? {}) }));
      if (tty) stdin.setRawMode(true);
      stdin.resume();
      stdin.on("data", (d: Buffer) => {
        const i = d.indexOf(0x1c); // Ctrl-\ detaches
        if (i >= 0) {
          if (i > 0) sock.write(encode(T.INPUT, d.subarray(0, i)));
          sock.end();
          return;
        }
        sock.write(encode(T.INPUT, d));
      });
      process.stdout.on("resize", () => {
        const s = cleanSize({ cols: process.stdout.columns, rows: process.stdout.rows });
        if (s) sock.write(encode(T.RESIZE, s));
      });
    });
  });
}

/** `clusty ls`: the live holders (id, agent, folder), read from their metadata. */
export function listHolders(home = pajamaHome()): Array<{ id: string; agent: string; cwd: string; detached: boolean; startedAt: number }> {
  const dir = path.join(home, "pty");
  let names: string[] = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    const m = /^([0-9a-f]{16})\.json$/.exec(n);
    if (!m) continue;
    const info = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")); } catch { return null; } })();
    if (!info || !fs.existsSync(path.join(dir, `${m[1]}.sock`))) continue;
    out.push({ id: m[1], agent: String(info.agent ?? ""), cwd: String(info.cwd ?? ""), detached: !!info.detached, startedAt: Number(info.startedAt) || 0 });
  }
  return out;
}
