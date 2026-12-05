// Live QA of Yap Lord (docs/ROUND8.md A and C): the REAL agent with the real default brain (Claude
// on the subscription) inside a THROWAWAY bridge. Temp HOME and PAJAMA_HOME, tmux backend on a
// private socket (-L pajama-qa-<pid>), its own port, soft device pairing, approvals signed by the
// soft device. A compiled stand-in named `claude` (comm "claude", on PATH first) plays the Claude
// tabs and the spawned workers, so nothing real runs in them. Cleans up the tmux server and every
// temp dir at the end. The user's iTerm2, tmux, ~/.claude and ~/.pajama are never touched (the temp
// HOME only links ~/Library/Keychains so the subscription login is found).
// Run: node scripts/yaplord-live.ts [utterance ...]   (PAJAMA_QA_PORT, default 7893; PAJAMA_QA_OUT=<json file>)
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";

const REAL_HOME = os.homedir();
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-qa-")));
const HOME = path.join(ROOT, "home");
const BIN = path.join(ROOT, "bin");
const SOCKET = `pajama-qa-${process.pid}`;
const PORT = Number(process.env.PAJAMA_QA_PORT) || 7893;
if (PORT === 7878) throw new Error("never the real bridge port");
fs.mkdirSync(path.join(HOME, "Library"), { recursive: true });
fs.symlinkSync(path.join(REAL_HOME, "Library", "Keychains"), path.join(HOME, "Library", "Keychains"));
for (const d of ["code/personal/phone-agent", "code/personal/my-web", "code/api", "code/content"]) fs.mkdirSync(path.join(HOME, d), { recursive: true });
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, "fake.c"), `#include <stdio.h>
#include <string.h>
int main(int argc, char **argv) {
  setvbuf(stdout, NULL, _IONBF, 0);
  printf("\\n * Claude Code (QA stand-in)\\n");
  if (argc > 1) printf("\\n> %.100s\\n\\n* Working on the task...\\n", argv[argc - 1]);
  printf("\\n> ");
  char buf[4096];
  while (fgets(buf, sizeof buf, stdin)) {
    buf[strcspn(buf, "\\r\\n")] = 0;
    if (!buf[0]) { printf("> "); continue; }
    printf("\\n* %s\\n  Done. 12 tests passed.\\n\\n> ", buf);
  }
  return 0;
}
`);
execFileSync("/usr/bin/clang", ["-O1", "-o", path.join(BIN, "claude"), path.join(BIN, "fake.c")]);
process.env.HOME = HOME;
process.env.PAJAMA_HOME = path.join(HOME, ".pajama");
process.env.PAJAMA_BACKEND = "tmux";
process.env.PAJAMA_TMUX_SOCKET = SOCKET;
process.env.PATH = `${BIN}:${process.env.PATH}`;
delete process.env.PAJAMA_AGENT;
delete process.env.ANTHROPIC_API_KEY;

const { loadConfig, paths } = await import("../src/config.ts");
const { initLog } = await import("../src/log.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createPairing, readPending, writeDecision } = await import("../src/server/pairing.ts");
const { SoftDevice } = await import("../test/softdevice.ts");
const { YapLordAgent } = await import("../src/agent/yaplord.ts");
const { createYapLord } = await import("../../agent/src/index.ts");
const agentRequire = createRequire(path.join(import.meta.dirname, "../../agent/package.json"));
const sdk = await import(pathToFileURL(agentRequire.resolve("@anthropic-ai/claude-agent-sdk")).href);
initLog({ echo: !!process.env.PAJAMA_DEBUG });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a: string[]) => execFileSync("tmux", ["-L", SOCKET, "-f", "/dev/null", ...a], { encoding: "utf8" });

// ---------- per-turn record ----------
interface Rec {
  utt: string; t0: number; end: number | null;
  msgs: { at: number; text: string }[];
  toolStartAt: number | null; // first tool_use content_block_start (stream)
  tools: { at: number; name: string; input: unknown }[];
  approvals: { at: number; tool: string; tier: number; args: unknown; warnings: string[]; influenced: boolean; readBack: string | null; allow: boolean; spokenBefore: string | null }[];
  statuses: string[];
  audit?: Record<string, unknown>;
}
let cur: Rec | null = null;
const between: { at: number; text: string }[] = [];

// ---------- SDK tap: only the orchestrator session (its system prompt), never the screen reader ----------
const isYap = (o: any) => typeof o?.systemPrompt === "string" && o.systemPrompt.startsWith("You are Yap Lord");
function onSdk(m: any): void {
  if (!cur || m.parent_tool_use_id) return;
  if (m.type === "stream_event" && m.event?.type === "content_block_start" && m.event.content_block?.type === "tool_use") cur.toolStartAt ??= Date.now();
  if (m.type === "assistant") for (const b of m.message.content) if (b.type === "tool_use") cur.tools.push({ at: Date.now(), name: String(b.name).replace(/^mcp__[^_]+__/, ""), input: b.input });
}
function tapQ(q: any): any {
  return new Proxy(q, {
    get(t, p) {
      if (p === Symbol.asyncIterator) {
        return () => {
          const it = t[Symbol.asyncIterator]();
          return {
            next: async () => { const r = await it.next(); if (!r.done) onSdk(r.value); return r; },
            return: (v: unknown) => it.return?.(v) ?? Promise.resolve({ done: true, value: v }),
            [Symbol.asyncIterator]() { return this; },
          };
        };
      }
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
const tapStartup = async (args: any) => {
  const w = await sdk.startup(args);
  if (!isYap(args.options)) return w;
  return new Proxy(w, { get(t: any, p) { if (p === "query") return (input: unknown) => tapQ(t.query(input)); const v = Reflect.get(t, p, t); return typeof v === "function" ? v.bind(t) : v; } });
};
const tapQuery = (args: any) => { const q = sdk.query(args); return isYap(args.options) ? tapQ(q) : q; };

// ---------- client ----------
class Client {
  ws: WebSocket; private n = 0; private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = []; backlog: any[] = [];
  onMsg: (m: any) => void = () => {};
  constructor(url: string, fp: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
    this.ws.on("upgrade", (res) => {
      const der = (res.socket as any).getPeerCertificate(true)?.raw as Buffer | undefined;
      if (!der || crypto.createHash("sha256").update(der).digest("hex") !== fp) this.ws.terminate();
    });
    this.ws.on("message", (d, binary) => {
      if (binary) return;
      const m = JSON.parse(String(d));
      this.onMsg(m);
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m); else { this.backlog.push(m); if (this.backlog.length > 500) this.backlog.shift(); }
    });
    this.ws.on("error", () => {});
  }
  wait(pred: (m: any) => boolean, ms = 15_000, what = "message"): Promise<any> {
    const i = this.backlog.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.backlog.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: (m: any) => { clearTimeout(timer); resolve(m); } };
      const timer = setTimeout(() => { this.waiters = this.waiters.filter((x) => x !== w); reject(new Error(`timeout waiting for ${what}`)); }, ms);
      this.waiters.push(w);
    });
  }
  async req(t: string, body: Record<string, unknown> = {}, ms = 30_000): Promise<any> {
    const id = `r${++this.n}`;
    this.ws.send(JSON.stringify({ t, id, ...body }));
    const r = await this.wait((m) => m.id === id && (m.t === "ok" || m.t === "err"), ms, t);
    if (r.t === "err") throw new Error(`${t}: ${r.error}`);
    return r;
  }
}

const UTTERANCES = process.argv.slice(2).length ? process.argv.slice(2) : [
  "what's going on",
  "brief me",
  "run the tests in phone-agent",
  "start a worker in my-web to fix the header",
  "tell the server tab to restart",
  "switch the brain to Gemini",
  "stop",
  "is it done yet?",
  "start a worker in phone-agent to update the readme, and another one in api to add a health endpoint",
  "fix it",
  "what is the server tab doing?",
  "tell phone-agent to commit the changes",
  "close the server tab",
  "anything need me?",
];

tmux("new-session", "-d", "-s", "main", "-x", "120", "-y", "40");
let yap: any = null;
const server = new BridgeServer({
  config: { ...loadConfig(), port: PORT },
  agentFactory: (host: any) => {
    const a = new YapLordAgent(host, { createYapLordFn: (o: any) => (yap = createYapLord({ ...o, queryFn: tapQuery, startupFn: tapStartup })) });
    return a;
  },
});
let client: Client | null = null;
let code = 0;
const recs: Rec[] = [];
try {
  await server.start();
  if (!server.iterm.connected) throw new Error("tmux backend not connected");
  const q = new URL(createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp }).url).searchParams;
  const fp = q.get("fp")!;
  const secret = Buffer.from(q.get("s")!, "base64url");
  const dev = new SoftDevice();
  client = new Client(`wss://${q.get("ip")}:${q.get("p")}/v1`, fp);
  const hello = await client.wait((m) => m.t === "hello");
  const pairing = client.req("pair", dev.pairBody(secret), 20_000);
  for (let i = 0; i < 50; i++) { const p = readPending(); if (p) { writeDecision(p.sas, true); break; } await sleep(100); }
  const paired = await pairing;
  await client.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(hello.nonce, fp, paired.deviceId) });
  console.log(`# bridge on ${server.ip}:${PORT}, tmux -L ${SOCKET}, HOME ${HOME}`);

  // Workspace: PHONE (a Claude tab in phone-agent), SERVER (a dev server loop), WEB (a shell in my-web).
  const code_ = (p: string) => path.join(HOME, "code", p);
  const g1 = await client.req("group.create", { name: "PHONE", color: "#7f5af0" });
  const t1 = await client.req("tab.create", { groupId: g1.groupId, cwd: code_("personal/phone-agent"), command: path.join(BIN, "claude") });
  await client.req("tab.rename", { tabId: t1.tabId, title: "phone-agent" });
  const g2 = await client.req("group.create", { name: "SERVER", color: "#2cb67d" });
  const t2 = await client.req("tab.create", { groupId: g2.groupId, cwd: code_("api"), command: "bash -c 'while true; do echo \"api dev server listening on :3000\"; sleep 20; done'" });
  await client.req("tab.rename", { tabId: t2.tabId, title: "api server" });
  const g3 = await client.req("group.create", { name: "WEB", color: "#e45858" });
  const t3 = await client.req("tab.create", { groupId: g3.groupId, cwd: code_("personal/my-web") });
  await client.req("tab.rename", { tabId: t3.tabId, title: "my-web" });
  const tree = await client.wait((m) => m.t === "tree" && m.tabs.some((t: any) => t.id === t1.tabId && t.sessions?.some((s: any) => s.kind === "claude")), 30_000, "phone-agent tab verified as claude");
  console.log(`# tree: ${tree.tabs.length} tabs, phone-agent tab kind claude`);
  const t0 = Date.now();
  await yap?.ready();
  console.log(`# yaplord ready (+${Date.now() - t0} ms after tree)`);
  await sleep(4000);

  const policy = (tool: string) => tool !== "close_tab";
  client.onMsg = (m) => {
    const now = Date.now();
    if (m.t === "agent.msg" && m.role === "agent") (cur ? cur.msgs : between).push({ at: now, text: m.text });
    if (m.t === "agent.status" && cur) cur.statuses.push(`${m.state}${m.detail ? `:${m.detail}` : ""}`);
    if (m.t === "agent.approval" && cur) {
      const allow = policy(m.tool);
      const bytes = Buffer.from(m.actionBytesB64, "base64");
      const args = JSON.parse(bytes.toString("utf8").split("\n").slice(2).join("\n"));
      cur.approvals.push({ at: now, tool: m.tool, tier: m.tier, args, warnings: m.warnings, influenced: m.influencedByTerminalOutput, readBack: m.readBack ?? null, allow, spokenBefore: cur.msgs.at(-1)?.text ?? null });
      setTimeout(() => { void client!.req("agent.approve", { approvalId: m.approvalId, allow, sig: dev.approveSig(m.approvalId, bytes, allow) }).catch((e) => console.log(`# approve failed: ${e.message}`)); }, 400);
    }
  };

  const auditFile = path.join(paths.logs, "agent-audit.log");
  for (const utt of UTTERANCES) {
    const rec: Rec = { utt, t0: Date.now(), end: null, msgs: [], toolStartAt: null, tools: [], approvals: [], statuses: [] };
    cur = rec;
    recs.push(rec);
    const idle = client.wait((m) => m.t === "agent.status" && m.state === "idle" && rec.statuses.some((s) => !s.startsWith("idle")), 180_000, `idle after "${utt}"`);
    await client.req("agent.say", { text: utt, source: "phone-talk" });
    try { await idle; } catch (e) { console.log(`# ${(e as Error).message}`); }
    rec.end = Date.now();
    await sleep(300);
    const lines = fs.existsSync(auditFile) ? fs.readFileSync(auditFile, "utf8").trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return null; } }) : [];
    rec.audit = [...lines].reverse().find((l: any) => l?.ev === "turn") ?? undefined;
    cur = null;
    const rel = (x: number | null | undefined) => (x == null ? "-" : `${x - rec.t0}`);
    console.log(`\n## "${utt}"  speech ${rel(rec.msgs[0]?.at)} ms, tool_use ${rel(rec.toolStartAt)} ms, total ${rec.end - rec.t0} ms, calls ${rec.audit?.modelCalls ?? "?"}, influenced ${rec.audit?.influenced}`);
    for (const t of rec.tools) console.log(`   tool +${t.at - rec.t0} ${t.name} ${JSON.stringify(t.input).slice(0, 300)}`);
    for (const a of rec.approvals) console.log(`   approval +${a.at - rec.t0} ${a.tool} tier ${a.tier} influenced ${a.influenced} allow ${a.allow} readBack ${JSON.stringify(a.readBack)} spokenBefore ${JSON.stringify(a.spokenBefore)} args ${JSON.stringify(a.args).slice(0, 300)}`);
    for (const m of rec.msgs) console.log(`   say  +${m.at - rec.t0} "${m.text}"`);
    console.log(`   audit ${JSON.stringify(rec.audit)}`);
    await sleep(1500);
  }
  if (between.length) console.log(`\n# spoken between turns: ${JSON.stringify(between.map((b) => b.text))}`);
  const screens = tmux("list-panes", "-a", "-F", "#{pane_id} #{pane_current_command} #{pane_current_path}");
  console.log(`\n# panes at the end:\n${screens}`);
} catch (e) {
  console.error(`not ok - ${(e as Error).stack}`);
  code = 1;
} finally {
  if (process.env.PAJAMA_QA_OUT) fs.writeFileSync(process.env.PAJAMA_QA_OUT, JSON.stringify(recs, null, 1));
  // PAJAMA_QA_KEEP=<dir>: keep the audit log, the hand-off ledger and the final briefing for a look afterwards.
  const keep = process.env.PAJAMA_QA_KEEP;
  if (keep) {
    fs.mkdirSync(keep, { recursive: true });
    for (const [from, to] of [[path.join(paths.logs, "agent-audit.log"), "agent-audit.log"], [path.join(paths.home, "yaplord", "handoffs.jsonl"), "handoffs.jsonl"]]) {
      if (fs.existsSync(from)) fs.copyFileSync(from, path.join(keep, to));
    }
    const b = await client?.req("agent.brief.get").catch((e: Error) => ({ error: e.message }));
    fs.writeFileSync(path.join(keep, "brief.json"), JSON.stringify(b, null, 1));
  }
  client?.ws.close();
  await server.stop().catch(() => {});
  let sock = "";
  try { sock = tmux("display", "-p", "#{socket_path}").trim(); } catch { /* gone */ }
  try { tmux("kill-server"); } catch { /* gone */ }
  if (sock.includes("pajama-qa-")) fs.rmSync(sock, { force: true });
  fs.unlinkSync(path.join(HOME, "Library", "Keychains")); // the link only, never what it points to
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); // SDK children may still be flushing
  console.log(`# cleaned up ${ROOT} and tmux -L ${SOCKET}`);
  process.exit(code);
}
