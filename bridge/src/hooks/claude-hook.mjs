// Claude Code hook command for Pajama (ROUND7 item 1). Installed by `pajama hooks install` as
//   { "type": "command", "command": "<node>", "args": ["<this file>", "<socket>"], "async": true }
// for SessionStart, UserPromptSubmit, Notification, Stop and SessionEnd. It reads the hook JSON on
// stdin, keeps a minimal event and sends it as one JSON line over the bridge's unix socket
// (<PAJAMA_HOME>/hooks/hooks.sock), then waits for the bridge's ack. Nothing goes over TCP, no secret is read or sent.
//
// It must never disturb Claude: plain JS with node builtins only, no stdout at all (SessionStart and
// UserPromptSubmit stdout would become Claude context), always exit 0, and one hard deadline. It
// refuses a socket that is not a socket, not owned by this user, or in a folder others can write.
// `pajama hooks install` runs a hash-pinned copy of this file from <PAJAMA_HOME>/hooks, never the repo.
import fs from "node:fs";
import net from "node:net";
import { execFile } from "node:child_process";

// One hard deadline for everything (stdin, the tty lookup, connect, the bridge's ack). Nothing in
// this file blocks the event loop, so it always fires and SessionEnd can never hold Claude.
const DEADLINE_MS = 800;
const MAX_STDIN = 1024 * 1024;
// PreToolUse and PostToolUse are progress signals only: the tool name leaves, never its input.
const EVENTS = new Set(["SessionStart", "SessionEnd", "Notification", "Stop", "UserPromptSubmit", "PreToolUse", "PostToolUse"]);

const quit = () => process.exit(0);
setTimeout(quit, DEADLINE_MS);
process.on("uncaughtException", quit);
process.on("unhandledRejection", quit);

/** One line, no control, bidi or invisible characters, capped. The bridge sanitizes and redacts again. */
function clean(v, max) {
  if (typeof v !== "string") return undefined;
  const s = v
    .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\|$)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return s ? s.slice(0, max) : undefined;
}

const ID = (v, re) => (typeof v === "string" && re.test(v) ? v : undefined);

/** The controlling terminal, only when no terminal id is in the environment (one async ps). */
function tty() {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-o", "tty=", "-p", String(process.pid)], { timeout: 300 }, (_e, out) => {
      const t = String(out ?? "").trim();
      resolve(/^(ttys\d{1,4}|pts\/\d{1,4})$/.test(t) ? t : undefined);
    });
  });
}

/** The socket must be a socket owned by this user, in a folder only this user can write. */
function socketOk(sock) {
  if (typeof sock !== "string" || !sock.startsWith("/") || !sock.endsWith(".sock") || sock.length > 200) return false;
  try {
    const uid = process.getuid();
    const st = fs.lstatSync(sock);
    const dir = fs.lstatSync(sock.slice(0, sock.lastIndexOf("/")) || "/");
    return st.isSocket() && st.uid === uid && (st.mode & 0o077) === 0 && dir.isDirectory() && dir.uid === uid && (dir.mode & 0o077) === 0;
  } catch { return false; }
}

const sock = process.argv[2];
if (!socketOk(sock)) quit();

const chunks = [];
let size = 0;
process.stdin.on("data", (d) => {
  size += d.length;
  if (size > MAX_STDIN) quit();
  chunks.push(d);
});
process.stdin.on("error", quit);
process.stdin.on("end", () => { send(Buffer.concat(chunks).toString("utf8")).catch(quit); });

async function send(raw) {
  let input;
  try { input = JSON.parse(raw); } catch { return quit(); }
  if (!input || typeof input !== "object" || !EVENTS.has(input.hook_event_name)) return quit();
  const env = process.env;
  const iterm = ID(env.ITERM_SESSION_ID, /^w\d{1,4}t\d{1,4}p\d{1,4}:[0-9A-Fa-f-]{36}$/);
  const tmuxPane = ID(env.TMUX_PANE, /^%\d{1,6}$/);
  // TMUX is "<socket path>,<server pid>,<session>": only the server pid leaves this process.
  const tmuxServer = tmuxPane && typeof env.TMUX === "string" ? Number(env.TMUX.split(",")[1]) : NaN;
  // A Clusty PTY holder (any terminal) sets this: the bridge maps it and checks the holder's pids.
  const clusty = ID(env.CLUSTY_SESSION_ID, /^[0-9a-f]{16}$/);
  const ev = {
    v: 1,
    event: input.hook_event_name,
    sessionId: ID(input.session_id, /^[A-Za-z0-9_-]{1,128}$/),
    cwd: clean(input.cwd, 1024),
    ...(iterm ? { iterm } : {}),
    ...(tmuxPane ? { tmuxPane, ...(Number.isInteger(tmuxServer) && tmuxServer > 1 ? { tmuxServer } : {}) } : {}),
    ...(clusty ? { clusty } : {}),
    ...(!iterm && !tmuxPane ? { tty: await tty() } : {}),
    // Only a claim: the bridge checks with the kernel that this pid holds the other end of the connection.
    pid: process.pid,
    ...(input.hook_event_name === "Notification" ? { notificationType: clean(input.notification_type, 40), message: clean(input.message, 300) } : {}),
    ...(input.hook_event_name === "Stop" ? { lastMessage: clean(input.last_assistant_message, 500) } : {}),
    ...(input.hook_event_name === "PreToolUse" || input.hook_event_name === "PostToolUse" ? { toolName: ID(input.tool_name, /^[A-Za-z][A-Za-z0-9_]{0,39}(?:__[A-Za-z0-9_-]{1,40}){0,2}$/) } : {}),
    // Claude in Chrome names the tab it drives: only that integer leaves, nothing else of the tool input.
    ...(input.hook_event_name === "PreToolUse" && typeof input.tool_name === "string" && input.tool_name.startsWith("mcp__claude-in-chrome__")
      && Number.isInteger(input.tool_input?.tabId) && input.tool_input.tabId >= 0 && input.tool_input.tabId < 2 ** 31 ? { chromeTabId: input.tool_input.tabId } : {}),
    ...(typeof input.permission_mode === "string" ? { permissionMode: clean(input.permission_mode, 20) } : {}),
    ts: Date.now(),
  };
  if (!ev.sessionId) return quit();
  // Stay connected until the bridge acks: it checks this process while it is alive.
  const c = net.createConnection(sock);
  c.on("connect", () => c.write(JSON.stringify(ev) + "\n"));
  c.on("data", quit);
  c.on("close", quit);
  c.on("error", quit);
}
