// Live smoke test of Codex and agy tabs (ROUND8 B) on a throwaway bridge: a temp HOME and
// PAJAMA_HOME, a private tmux socket (-L pajama-e2e-prov-<pid>) killed at the end, a spare port
// (PAJAMA_E2E_PORT, default 7898). Never 7878, never the user's tmux, iTerm2, ~/.codex or ~/.gemini.
// A soft device pairs, then tab.create {provider: "codex"} and {provider: "agy"} must show up in
// the tree with provider and model (a Codex pane also with its CODEX_HOME account). With the temp HOME neither CLI is logged in: only detection
// and the screen (their sign-in page) are checked, nothing logs in.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-e2e-prov-")));
const SOCKET = `pajama-e2e-prov-${process.pid}`;
const CWD = path.join(HOME, "work");
fs.mkdirSync(CWD);
process.env.HOME = HOME;
process.env.PAJAMA_HOME = path.join(HOME, ".pajama");
process.env.PAJAMA_BACKEND = "tmux";
process.env.PAJAMA_TMUX_SOCKET = SOCKET;
process.env.PAJAMA_AGENT = "echo";
process.env.SHELL = "/bin/zsh";
const PORT = Number(process.env.PAJAMA_E2E_PORT) || 7898;
if (PORT === 7878) throw new Error("never the real bridge port");

const { loadConfig } = await import("../src/config.ts");
const { initLog } = await import("../src/log.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createPairing, readPending, writeDecision } = await import("../src/server/pairing.ts");
const { SoftDevice } = await import("../test/softdevice.ts");
const { approvalOnScreen } = await import("../src/providers/registry.ts");
initLog({ echo: !!process.env.PAJAMA_DEBUG });

let step = 0;
const ok = (msg: string) => console.log(`ok ${++step} - ${msg}`);
function fail(msg: string): never { throw new Error(msg); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a: string[]) => execFileSync("tmux", ["-L", SOCKET, "-f", "/dev/null", ...a], { encoding: "utf8" });

class Client {
  ws: WebSocket;
  private n = 0;
  private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  backlog: any[] = [];
  constructor(url: string, fp: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
    this.ws.on("upgrade", (res) => {
      const der = (res.socket as any).getPeerCertificate(true)?.raw as Buffer | undefined;
      if (!der || crypto.createHash("sha256").update(der).digest("hex") !== fp) this.ws.terminate();
    });
    this.ws.on("message", (d) => {
      if (typeof d !== "string" && !(d instanceof Buffer)) return;
      let m: any;
      try { m = JSON.parse(String(d)); } catch { return; }
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
      else this.backlog.push(m);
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
  async req(t: string, body: Record<string, unknown> = {}, ms = 40_000): Promise<any> {
    const id = `r${++this.n}`;
    this.ws.send(JSON.stringify({ t, id, ...body }));
    const r = await this.wait((m) => m.id === id && (m.t === "ok" || m.t === "err"), ms, t);
    if (r.t === "err") throw new Error(`${t}: ${r.error}`);
    return r;
  }
  close(): void { this.ws.close(); }
}

tmux("new-session", "-d", "-s", "main", "-x", "140", "-y", "45", "-c", CWD);
const server = new BridgeServer({ config: { ...loadConfig(), port: PORT } });
let client: Client | null = null;
let code = 0;
try {
  await server.start();
  if (!server.iterm.connected) fail("tmux backend not connected");
  ok(`server up on ${server.ip}:${PORT}, tmux backend on socket ${SOCKET}, HOME ${HOME}`);

  const q = new URL(createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp }).url).searchParams;
  const fp = q.get("fp")!;
  const secret = Buffer.from(q.get("s")!, "base64url");
  const dev = new SoftDevice();
  client = new Client(`wss://${q.get("ip")}:${q.get("p")}/v1`, fp);
  const hello = await client.wait((m) => m.t === "hello");
  if (!hello.machine?.features?.includes("providers")) fail(`no providers feature: ${JSON.stringify(hello.machine?.features)}`);
  const ids = (hello.machine.providers ?? []).map((p: any) => p.id);
  if (!ids.includes("codex") || !ids.includes("agy")) fail(`hello.machine.providers: ${JSON.stringify(hello.machine.providers)}`);
  ok(`hello.machine.providers ${JSON.stringify(hello.machine.providers)}`);
  const pairing = client.req("pair", dev.pairBody(secret), 20_000);
  for (let i = 0; i < 50; i++) {
    const p = readPending();
    if (p) { if (p.sas !== dev.sas(fp, secret)) fail("SAS mismatch"); writeDecision(p.sas, true); break; }
    await sleep(100);
  }
  const paired = await pairing;
  await client.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(hello.nonce, fp, paired.deviceId) });
  ok("paired and authenticated");

  const bad = await client.req("tab.create", { provider: "codex; rm -rf ~" }).then(() => null, (e) => e);
  if (!String(bad?.message).includes("E_UNKNOWN_PROVIDER")) fail(`bad provider: ${bad?.message}`);
  const badAcc = await client.req("tab.create", { provider: "agy", account: "work" }).then(() => null, (e) => e);
  if (!String(badAcc?.message).includes("E_UNKNOWN_ACCOUNT")) fail(`agy account: ${badAcc?.message}`);
  ok("an unknown provider and an agy account are refused before any tab exists");

  const grp = await client.req("group.create", { name: "PAJAMA-TEST", color: "#7f5af0" });
  const results: Record<string, any> = {};
  for (const provider of ["codex", "agy"]) {
    const r = await client.req("tab.create", { groupId: grp.groupId, cwd: CWD, provider }, 60_000);
    if (r.provider !== provider || r.trusted !== false) fail(`tab.create ${provider} reply: ${JSON.stringify(r)}`);
    const tree = await client.wait((m) => m.t === "tree" && m.tabs.some((t: any) => t.sessions.some((s: any) => s.id === r.sessionId && s.provider === provider && s.model && (provider !== "codex" || s.account?.color))), 45_000, `tree with provider ${provider}`);
    const s = tree.tabs.flatMap((t: any) => t.sessions).find((x: any) => x.id === r.sessionId);
    results[provider] = { sessionId: r.sessionId, job: s.job, kind: s.kind, provider: s.provider, model: s.model, account: s.account ?? null };
    let screen = "";
    for (let i = 0; i < 20 && !/sign in|signed in|login/i.test(screen); i++) { await sleep(500); screen = await server.iterm.freshScreenText(r.sessionId); }
    const lines = screen.split("\n").map((l) => l.trim()).filter((l) => /sign|login|welcome/i.test(l)).slice(0, 3);
    ok(`${provider} tab: ${JSON.stringify(results[provider])}, screen: ${JSON.stringify(lines)}, approval on screen: ${approvalOnScreen(provider as never, screen)}`);
    if (s.kind === "claude") fail(`${provider} pane must not be kind claude`);
  }
  // agent.start on a plain shell tab, and the double-start guard.
  const plain = await client.req("tab.create", { groupId: grp.groupId, cwd: CWD });
  await sleep(4000);
  const st = await client.req("agent.start", { sessionId: plain.sessionId, provider: "codex", resume: true }, 30_000);
  if (st.provider !== "codex" || st.resume !== true) fail(`agent.start reply: ${JSON.stringify(st)}`);
  const again = await client.req("agent.start", { sessionId: plain.sessionId, provider: "codex" }).then(() => null, (e) => e);
  if (!/E_ALREADY_AGENT|E_NOT_SHELL/.test(String(again?.message))) fail(`second agent.start: ${again?.message}`);
  let typed = "";
  for (let i = 0; i < 20 && !typed.includes("codex resume --last"); i++) { await sleep(300); typed = await server.iterm.freshScreenText(plain.sessionId); }
  ok(`agent.start {provider: codex, resume: true} typed "codex resume --last", a second start is refused (${/E_[A-Z_]+/.exec(String(again?.message))?.[0]})`);
  console.log(JSON.stringify(results, null, 2));
} catch (e) {
  code = 1;
  console.log(`not ok - ${(e as Error).message}`);
} finally {
  client?.close();
  await server.stop().catch(() => {});
  try { tmux("kill-server"); } catch { /* gone */ }
  // Codex starts a detached app-server daemon inside its CODEX_HOME: only ours, by that path.
  try { execFileSync("/usr/bin/pkill", ["-f", `${HOME}/.codex/`]); } catch { /* none left */ }
  await sleep(500);
  try { fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { console.log(`left ${HOME} behind`); }
  process.exit(code);
}
