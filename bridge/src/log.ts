import fs from "node:fs";
import path from "node:path";
import { ensureDir, paths } from "./config.ts";

type Level = "debug" | "info" | "warn" | "error";

let stream: fs.WriteStream | null = null;
let echo = true;

/** Opens ~/.pajama/logs/bridge.log. Never pass secrets (cookies, tokens, pairing secrets) to the logger. */
export function initLog(opts: { echo?: boolean } = {}): void {
  echo = opts.echo ?? true;
  ensureDir(paths.logs);
  stream = fs.createWriteStream(path.join(paths.logs, "bridge.log"), { flags: "a", mode: 0o600 });
}

function write(level: Level, msg: string, extra?: Record<string, unknown>): void {
  if (level === "debug" && !process.env.PAJAMA_DEBUG) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra });
  stream?.write(line + "\n");
  if (echo) (level === "error" || level === "warn" ? process.stderr : process.stdout).write(
    `[${level}] ${msg}${extra ? " " + JSON.stringify(extra) : ""}\n`,
  );
}

/** One line for a fatal error: message and a clipped stack, never more. */
function errFields(err: unknown): Record<string, string> {
  const e = err as { message?: unknown; stack?: unknown; code?: unknown } | null;
  const out: Record<string, string> = { err: String(e?.message ?? err).slice(0, 500) };
  if (typeof e?.code === "string") out.code = e.code.slice(0, 60);
  if (typeof e?.stack === "string") out.stack = e.stack.slice(0, 2000);
  return out;
}

let dying = false;

/**
 * A fatal error, written synchronously (appendFileSync, 0600) to bridge.log and to stderr, so it
 * survives the exit that follows. Then the async stream is flushed (pending lines are kept) and the
 * process exits with `code`. Never throws. A second call while exiting only writes its line.
 */
export function fatal(msg: string, err: unknown, code = 1): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level: "fatal", msg, ...errFields(err) });
  try {
    ensureDir(paths.logs);
    fs.appendFileSync(path.join(paths.logs, "bridge.log"), line + "\n", { mode: 0o600 });
  } catch { /* stderr below still has it */ }
  try { fs.writeSync(2, `[fatal] ${msg}: ${errFields(err).stack ?? errFields(err).err}\n`); } catch { /* no stderr */ }
  if (dying) return;
  dying = true;
  process.exitCode = code;
  const exit = () => process.exit(code);
  // Flush what the async stream still holds, but never hang on it.
  setTimeout(exit, 1000).unref();
  if (stream) { const s = stream; stream = null; s.end(exit); } else exit();
}

/** Every crash of a running bridge goes through `fatal`: uncaught exceptions and unhandled rejections. */
export function installFatalHandlers(): void {
  process.on("uncaughtException", (e) => fatal("uncaught exception", e));
  process.on("unhandledRejection", (e) => fatal("unhandled rejection", e));
}

export const log = {
  debug: (m: string, e?: Record<string, unknown>) => write("debug", m, e),
  info: (m: string, e?: Record<string, unknown>) => write("info", m, e),
  warn: (m: string, e?: Record<string, unknown>) => write("warn", m, e),
  error: (m: string, e?: Record<string, unknown>) => write("error", m, e),
};

/**
 * Security audit trail, ~/.pajama/logs/audit.log (0600), one JSON line per event: pairing, auth,
 * revocation, approvals, uploads, previews, kill. Ids, node names and reasons only, never secrets.
 */
export function audit(event: string, fields: Record<string, unknown> = {}): void {
  try {
    ensureDir(paths.logs);
    const file = path.join(paths.logs, "audit.log");
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + "\n", { mode: 0o600 });
  } catch { /* never let auditing break the bridge */ }
}

/** Text a peer chose (a WebSocket close reason) made safe to log: control, bidi and zero-width characters replaced, clipped. */
export function peerText(v: Buffer | string | null | undefined, max = 123): string {
  const s = Buffer.isBuffer(v) ? v.toString("utf8") : String(v ?? "");
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, "?").slice(0, max);
}
