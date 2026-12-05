// Hook command for the other agent CLIs (ROUND8 B): Codex CLI and the Antigravity CLI (agy), and
// since "Any terminal" the Gemini CLI, OpenCode (through opencode-plugin.js) and Aider (its
// --notifications-command, written by `clusty run aider`).
// `pajama hooks install --provider codex|agy` points their hook config at a hash-pinned copy of
// this file in <PAJAMA_HOME>/hooks, as the shell command
//   exec '<node>' '<this file>' '<socket>' <provider>
// (both CLIs run hook commands through a shell, `exec` makes node the CLI's direct child). It reads
// the CLI's hook JSON on stdin, maps it to the same minimal event claude-hook.mjs sends (the
// bridge feeds both into one HookState) and sends one JSON line over the bridge's unix socket, then
// waits for the ack. Nothing goes over TCP, no secret is read or sent: never the prompt, tool input
// or output, the transcript path or a tmux socket path.
//
// It must never disturb the CLI: node builtins only, always exit 0, one hard 800 ms deadline. agy
// hooks run synchronously and must print a JSON object, so for agy `{}` is written first (an empty
// result: no decision, nothing injected). Codex runs these hooks async and gets no stdout at all.
import fs from "node:fs";
import net from "node:net";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEADLINE_MS = 800;
const MAX_STDIN = 1024 * 1024;
export const PROVIDERS = ["codex", "agy", "gemini", "opencode", "aider"];
/** CLIs that read the hook's stdout and want a JSON object there (an empty one: no decision). */
const JSON_STDOUT = new Set(["agy", "gemini"]);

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
const SESSION_RE = /^[A-Za-z0-9_-]{1,128}$/;
// A tool token. Claude in Chrome names are never passed on from these CLIs (only Claude's own
// hooks may start a browser takeover).
const tool = (v) => {
  const t = ID(v, /^[A-Za-z][A-Za-z0-9_]{0,39}(?:__[A-Za-z0-9_-]{1,40}){0,2}$/);
  return t && !t.startsWith("mcp__claude-in-chrome__") ? t : undefined;
};
const model = (v) => ID(typeof v === "string" ? v.trim() : v, /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,63}$/);
const MODES = new Set(["default", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"]);

/**
 * Codex (snake_case, Claude-like) or agy (camelCase protojson) hook input -> the fields of the line,
 * with the event renamed to one HookState knows. Null = nothing to send. Exported for tests.
 *
 * Codex: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop and SessionEnd keep their
 * names. PermissionRequest becomes Notification permission_prompt ("Codex needs your permission
 * to use <tool>"). Interrupt becomes Notification idle_prompt (back at the prompt).
 * agy: SessionStart stays. PreInvocation (before each model call) and PostToolUse are progress
 * (PreToolUse / PostToolUse), PreInvocation only for the first call of a turn and every 10th, so
 * a synchronous hook does not slow every step. Stop is done, a user cancel is idle_prompt. agy has
 * no permission event: its approval dialog is read from the screen.
 */
export function mapInput(provider, input) {
  if (!input || typeof input !== "object") return null;
  if (provider === "codex") {
    const ev = input.hook_event_name;
    const base = {
      sessionId: ID(input.session_id, SESSION_RE),
      cwd: clean(input.cwd, 1024),
      ...(model(input.model) ? { model: model(input.model) } : {}),
      ...(MODES.has(input.permission_mode) ? { permissionMode: input.permission_mode } : {}),
    };
    switch (ev) {
      case "SessionStart": case "UserPromptSubmit": case "SessionEnd": return { ...base, event: ev };
      case "PreToolUse": case "PostToolUse": return { ...base, event: ev, ...(tool(input.tool_name) ? { toolName: tool(input.tool_name) } : {}) };
      case "PermissionRequest": {
        const t = tool(input.tool_name);
        return { ...base, event: "Notification", notificationType: "permission_prompt", message: t ? `Codex needs your permission to use ${t}` : "Codex needs your permission" };
      }
      case "Stop": return { ...base, event: "Stop", ...(clean(input.last_assistant_message, 500) ? { lastMessage: clean(input.last_assistant_message, 500) } : {}) };
      case "Interrupt": return { ...base, event: "Notification", notificationType: "idle_prompt" };
      default: return null;
    }
  }
  if (provider === "gemini") {
    // Gemini CLI hooks (https://geminicli.com/docs/hooks/reference/): every input has session_id,
    // transcript_path, cwd, hook_event_name and timestamp. BeforeTool adds tool_name, AfterAgent
    // prompt_response (the final answer), Notification notification_type ("ToolPermission") and
    // message, SessionEnd reason. Hooks print only JSON on stdout (main writes `{}` first).
    const ev = input.hook_event_name;
    const base = { sessionId: ID(input.session_id, SESSION_RE), cwd: clean(input.cwd, 1024) };
    switch (ev) {
      case "BeforeTool": return { ...base, event: "PreToolUse", ...(tool(input.tool_name) ? { toolName: tool(input.tool_name) } : {}) };
      case "AfterAgent": return { ...base, event: "Stop", ...(clean(input.prompt_response, 500) ? { lastMessage: clean(input.prompt_response, 500) } : {}) };
      case "Notification":
        if (input.notification_type !== "ToolPermission") return null;
        return { ...base, event: "Notification", notificationType: "permission_prompt", message: clean(input.message, 300) ?? "Gemini CLI needs your permission" };
      case "SessionEnd": return { ...base, event: "SessionEnd" };
      default: return null;
    }
  }
  if (provider === "opencode") {
    // opencode-plugin.js forwards two bus events (https://opencode.ai/docs/en/plugins/, Events):
    // session.idle (the agent finished) and permission.asked (it waits for an approval).
    const base = { sessionId: ID(input.sessionID, SESSION_RE) ?? ID(process.env.CLUSTY_SESSION_ID, SESSION_RE), cwd: clean(input.cwd, 1024) };
    if (input.type === "session.idle") return { ...base, event: "Stop" };
    if (input.type === "permission.asked") return { ...base, event: "Notification", notificationType: "permission_prompt", message: "OpenCode needs your permission" };
    return null;
  }
  if (provider === "aider") {
    // Aider's notification fires when the LLM finished and it waits for input
    // (https://aider.chat/docs/usage/notifications.html). It has no input and no session id: the
    // Clusty holder's id stands in.
    const sessionId = ID(process.env.CLUSTY_SESSION_ID, /^[0-9a-f]{16}$/);
    return sessionId ? { sessionId, event: "Stop" } : null;
  }
  if (provider === "agy") {
    const ev = input.hookEventName;
    const base = {
      sessionId: ID(input.conversationId, SESSION_RE),
      cwd: clean(input.cwd, 1024),
      // "auto" is a routing choice, not a model.
      ...(model(input.modelName) && input.modelName !== "auto" ? { model: model(input.modelName) } : {}),
    };
    switch (ev) {
      case "SessionStart": return { ...base, event: "SessionStart" };
      case "PreInvocation": {
        const n = Number(input.invocationNum);
        if (Number.isInteger(n) && n > 1 && n % 10 !== 0) return null;
        return { ...base, event: "PreToolUse" };
      }
      case "PostInvocation": return { ...base, event: "PostToolUse" };
      case "PreToolUse": case "PostToolUse": return { ...base, event: ev, ...(tool(input.toolCall?.name) ? { toolName: tool(input.toolCall?.name) } : {}) };
      case "Stop":
        if (input.terminationReason === "USER_CANCELED") return { ...base, event: "Notification", notificationType: "idle_prompt" };
        return { ...base, event: "Stop" };
      default: return null;
    }
  }
  return null;
}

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

async function send(sock, provider, raw, quit) {
  let input;
  // Aider sends nothing on stdin (it is /dev/null): the event comes from the call itself.
  if (provider === "aider") input = {};
  else try { input = JSON.parse(raw); } catch { return quit(); }
  const m = mapInput(provider, input);
  if (!m || !m.sessionId) return quit();
  const env = process.env;
  const iterm = ID(env.ITERM_SESSION_ID, /^w\d{1,4}t\d{1,4}p\d{1,4}:[0-9A-Fa-f-]{36}$/);
  const tmuxPane = ID(env.TMUX_PANE, /^%\d{1,6}$/);
  const tmuxServer = tmuxPane && typeof env.TMUX === "string" ? Number(env.TMUX.split(",")[1]) : NaN;
  // A Clusty PTY holder (any terminal) sets this: the bridge maps it and checks the holder's pids.
  const clusty = ID(env.CLUSTY_SESSION_ID, /^[0-9a-f]{16}$/);
  const ev = {
    v: 1,
    provider,
    ...m,
    ...(iterm ? { iterm } : {}),
    ...(tmuxPane ? { tmuxPane, ...(Number.isInteger(tmuxServer) && tmuxServer > 1 ? { tmuxServer } : {}) } : {}),
    ...(clusty ? { clusty } : {}),
    ...(!iterm && !tmuxPane ? { tty: await tty() } : {}),
    // Only a claim: the bridge checks with the kernel that this pid holds the other end of the connection.
    pid: process.pid,
    ts: Date.now(),
  };
  const c = net.createConnection(sock);
  c.on("connect", () => c.write(JSON.stringify(ev) + "\n"));
  c.on("data", quit);
  c.on("close", quit);
  c.on("error", quit);
}

function main() {
  const quit = () => process.exit(0);
  setTimeout(quit, DEADLINE_MS);
  process.on("uncaughtException", quit);
  process.on("unhandledRejection", quit);
  const [sock, provider] = process.argv.slice(2);
  if (!PROVIDERS.includes(provider)) quit();
  // agy and the Gemini CLI read a JSON object from every hook: an empty one, before anything can fail.
  if (JSON_STDOUT.has(provider)) { try { fs.writeSync(1, "{}\n"); } catch { /* no stdout */ } }
  if (!socketOk(sock)) quit();
  const chunks = [];
  let size = 0;
  process.stdin.on("data", (d) => {
    size += d.length;
    if (size > MAX_STDIN) quit();
    chunks.push(d);
  });
  process.stdin.on("error", quit);
  process.stdin.on("end", () => { send(sock, provider, Buffer.concat(chunks).toString("utf8"), quit).catch(quit); });
}

// Run only as the hook itself, never when a test imports mapInput.
let self = "";
try { self = fs.realpathSync(fileURLToPath(import.meta.url)); } catch { /* keep empty */ }
let invoked = "";
try { invoked = process.argv[1] ? fs.realpathSync(process.argv[1]) : ""; } catch { /* keep empty */ }
if (self && self === invoked) main();
