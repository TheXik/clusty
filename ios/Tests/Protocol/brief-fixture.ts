// Briefing frames for the Swift wire checks (ROUND5), made by the bridge's own code: the real BridgeServer
// dispatch (never started, never bound to a port) answers agent.brief.get through briefWire, and the real
// Yap Lord Briefer (agent/src/brief.ts) runs on a FakeTerminalControl with a real hand-off ledger on a temp
// PAJAMA_HOME. Its debounced agent.brief push is caught after a pane changes state. No model, no iTerm2,
// no tmux server, never the real ~/.pajama.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-brief-fixture-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { loadConfig } = await import("../../../bridge/src/config.ts");
const { initLog } = await import("../../../bridge/src/log.ts");
const { BridgeServer } = await import("../../../bridge/src/server/server.ts");
const { YapLordAgent } = await import("../../../bridge/src/agent/yaplord.ts");
const { createYapLord, FakeTerminalControl, HandoffLedger } = await import("../../../agent/src/index.ts");
initLog({ echo: false });

const home = os.homedir();
const workDir = path.join(root, "yaplord");
// Hand-offs Yap Lord made earlier, on disk before the agent starts (it loads the ledger file).
const seed = new HandoffLedger(path.join(workDir, "handoffs.jsonl"));
seed.record({ tabId: "tab-1", sessionId: "sess-1", folder: "~/code/personal/phone-agent", request: "Run the test suite and fix what fails",
  brief: "Goal: run npm test in phone-agent and fix what fails. When done, say DONE plus one line.", title: "Fix phone-agent tests", via: "send" });
const done = seed.record({ tabId: "tab-9", sessionId: "sess-9", folder: "~/code/personal/drafts", request: "Draft three LinkedIn posts about Clusty",
  brief: "Goal: three LinkedIn drafts. When done, say DONE plus one line.", title: "LinkedIn drafts", via: "spawn" })!;
seed.setState(done.id, "done");
const dropped = seed.record({ tabId: "tab-8", sessionId: "sess-8", folder: "~/code/oss/logs", request: "Tail the bridge logs",
  brief: "Goal: tail the logs. When done, say DONE plus one line.", title: "Tail bridge logs", via: "spawn" })!;
seed.setState(dropped.id, "dropped");

const tree = {
  groups: [],
  tabs: [
    { id: "tab-1", title: "claude", groupId: null, sessions: [{ id: "sess-1", title: "claude", cwd: `${home}/code/personal/phone-agent`, job: "2.1.327", claude: { status: "waiting" }, claudeVerified: true }] },
    { id: "tab-2", title: "✳ Hero image picker", groupId: null, sessions: [{ id: "sess-2", title: "claude", cwd: `${home}/code/personal/my-web`, job: "2.1.327", claude: { status: "working" }, claudeVerified: true }] },
    { id: "tab-3", title: "zsh", groupId: null, sessions: [{ id: "sess-3", title: "zsh", cwd: home, job: "zsh", claude: null }] },
    { id: "tab-4", title: "claude", groupId: null, sessions: [{ id: "sess-4", title: "claude", cwd: `${home}/code/personal/notes`, job: "2.1.327", claude: { status: "idle" }, claudeVerified: true }] },
  ],
};
const terminals = new FakeTerminalControl(tree, {
  "sess-1": "Bash command\n  npm test\nDo you want to proceed?\n❯ 1. Yes\n  2. No",
  "sess-2": "* Picking the hero image (esc to interrupt)",
  "sess-4": "> ",
});

const server = new BridgeServer({
  config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-fixture-brief-${process.pid}`, relistMs: 60_000 },
  agentFactory: (host: any) => new YapLordAgent(host, {
    terminals, auditLogPath: null, workDir,
    createYapLordFn: (o: any) => createYapLord({
      ...o, thread: false, screenCache: false,
      briefing: { pollMs: 30, debounceMs: 120, waitMs: 1000 },
      queryFn: ((p: { prompt: AsyncIterable<unknown> }) => Object.assign((async function* () { for await (const _ of p.prompt) { /* never answers */ } })(), { close() {} })) as never,
      summarizer: async (screen: string) => screen.includes("npm test")
        ? { state: "claude_awaiting_approval", reason: "waiting_for_approval", subject: "npm test", summary: "x" }
        : screen.includes("hero image")
          ? { state: "claude_working", reason: "working", subject: "hero image", summary: "x" }
          : { state: "idle", reason: "idle_prompt", subject: "", summary: "Idle, at a prompt." },
      log: () => {},
    }),
  }),
});
const s = server as unknown as {
  dispatch(c: unknown, m: unknown): Promise<void>;
  conns: Set<unknown>;
  sessionAccounts: Map<string, { account: string; label: string; at: number; seen: boolean }>;
  agent: { stop?(): void };
};
try {
  // The tmux backend is not started: the Claude panes are "live" for briefWire, and the real accountOf
  // reads the account Start Claude recorded for sess-1 and sess-2 (sess-4 has none: the field is left out).
  server.iterm.findSession = ((sid: string) => (["sess-1", "sess-2", "sess-4"].includes(sid) ? { id: sid } : undefined)) as never;
  s.sessionAccounts.set("sess-1", { account: "main", label: "personal", at: Date.now(), seen: false });
  s.sessionAccounts.set("sess-2", { account: "work", label: "Work", at: Date.now(), seen: false });

  const sent: Record<string, unknown>[] = [];
  const phone = { deviceId: "PAJAMA-FIXTURE", authed: true, briefs: false, send: (o: unknown) => sent.push(JSON.parse(JSON.stringify(o))) };
  s.conns.add(phone);
  await sleep(100);
  await s.dispatch(phone, { t: "agent.brief.get", id: "bg" });
  const reply = sent.find((m) => m.t === "ok" && m.id === "bg");
  if (!reply) throw new Error("no agent.brief.get reply");

  // sess-4 starts working: the briefer sees the state change and pushes once, debounced.
  terminals.tree.tabs[3].sessions[0].claude = { status: "working" };
  terminals.screens.set("sess-4", "* Writing the notes index (esc to interrupt)");
  let push: Record<string, unknown> | undefined;
  for (let i = 0; i < 100 && !push; i++) { await sleep(30); push = sent.find((m) => m.t === "agent.brief"); }
  if (!push) throw new Error("no agent.brief push");
  console.log(JSON.stringify({ reply, push, machine: server.machineRef, features: server.machine.features }));
} finally {
  s.agent.stop?.();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
process.exit(0);
