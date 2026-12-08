// A `tree` frame from a real TmuxBackend (private throwaway socket, never the user's tmux server),
// shaped like server.ts clientTree: SessionKinds.annotate, remoteMachine, machine. Its autostarted
// `main` session has no @pajama_color, the case that made the phone drop every Devbox connection.
// Prints {} when tmux is not installed (the Swift check then skips).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionKinds } from "../../../bridge/src/server/kinds.ts";
import { TmuxBackend } from "../../../bridge/src/tmux/backend.ts";
import { initLog } from "../../../bridge/src/log.ts";

let hasTmux = true;
try { execFileSync("tmux", ["-V"]); } catch { hasTmux = false; }
if (!hasTmux) {
  console.log("{}");
} else {
  // stdout carries only the JSON: the bridge's log lines (an autostarted server logs one) go to a
  // throwaway home, never to stdout and never to the real ~/.pajama.
  process.env.PAJAMA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-fixture-"));
  initLog({ echo: false });
  const socket = `pajama-test-fixture-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const b = new TmuxBackend({ socket, autostart: true, relistMs: 60_000, screenPollMs: 1000 });
  try {
    await b.start();
    const t = new SessionKinds(async () => false, () => {}).annotate(b.tree);
    const tabs = t.tabs.map((tab) => ({ ...tab, sessions: tab.sessions.map((s) => ({ ...s, remoteMachine: null })) }));
    console.log(JSON.stringify({ tree: { t: "tree", ...t, tabs, machine: { id: "0123456789abcdef", name: "Devbox" } } }));
  } finally {
    b.stop();
    let sock = "";
    try { sock = execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "display", "-p", "#{socket_path}"], { encoding: "utf8" }).trim(); } catch { /* no server */ }
    try { execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "kill-server"]); } catch { /* already gone */ }
    if (sock.includes("pajama-test-fixture-")) (await import("node:fs")).rmSync(sock, { force: true });
  }
}
