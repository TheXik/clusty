// Clusty status plugin for OpenCode ("Any terminal"). Written by `clusty hooks install --provider
// opencode` into ~/.config/opencode/plugins/clusty-status.js with the three paths below filled in.
// OpenCode loads every .js file in that folder as a plugin (https://opencode.ai/docs/en/plugins/):
// `export const X = async ({ project, client, $, directory, worktree }) => ({ event: async ({ event }) => ... })`.
// Two bus events from the documented list are forwarded: session.idle (the agent finished) and
// permission.asked (it waits for an approval). Nothing else leaves: no prompt, no tool input, no
// file content, only the event type, OpenCode's session id and the folder.
//
// It hands one JSON object to the same hash-pinned agent-hook.mjs the other CLIs use, on stdin
// through a pipe, and never waits for it. It only runs inside a Clusty PTY holder
// (CLUSTY_SESSION_ID set): that holder's pids are how the bridge verifies an OpenCode event.
import { spawn } from "node:child_process";

const NODE = "__CLUSTY_NODE__";
const SCRIPT = "__CLUSTY_SCRIPT__";
const SOCK = "__CLUSTY_SOCK__";
const FORWARD = new Set(["session.idle", "permission.asked"]);

export const ClustyStatus = async ({ directory }) => ({
  event: async ({ event }) => {
    try {
      if (!process.env.CLUSTY_SESSION_ID || !event || !FORWARD.has(event.type)) return;
      const sid = event.properties && typeof event.properties.sessionID === "string" ? event.properties.sessionID : undefined;
      const child = spawn(NODE, [SCRIPT, SOCK, "opencode"], { stdio: ["pipe", "ignore", "ignore"] });
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify({ type: event.type, sessionID: sid, cwd: typeof directory === "string" ? directory : undefined }));
    } catch {
      // Never disturb OpenCode.
    }
  },
});
