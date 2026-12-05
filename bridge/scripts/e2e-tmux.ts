// End-to-end test of the bridge with the tmux backend (ROUND2 item 6), runnable on the Mac.
// A throwaway PAJAMA_HOME and a private tmux socket (-L pajama-e2e-<pid>) that is killed at the
// end: the user's own tmux and iTerm2 are never touched. A soft device pairs, authenticates and
// drives tabs, groups, input, frames, scrollback and Start Claude like the phone does.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-e2e-tmux-"));
const SOCKET = `pajama-e2e-${process.pid}`;
const CWD = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-e2e-tmux-cwd-")));
process.env.PAJAMA_HOME = HOME;
process.env.PAJAMA_BACKEND = "tmux";
process.env.PAJAMA_TMUX_SOCKET = SOCKET;
process.env.PAJAMA_AGENT = "echo";
const PORT = Number(process.env.PAJAMA_E2E_PORT) || 7897;

const { loadConfig } = await import("../src/config.ts");
const { initLog } = await import("../src/log.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createPairing, readPending, writeDecision } = await import("../src/server/pairing.ts");
const { SoftDevice } = await import("../test/softdevice.ts");
initLog({ echo: !!process.env.PAJAMA_DEBUG });

let step = 0;
const ok = (msg: string) => console.log(`ok ${++step} - ${msg}`);
function fail(msg: string): never { throw new Error(msg); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
// -f /dev/null: the test server must not run the user's ~/.tmux.conf.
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
      const m = JSON.parse(String(d));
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
  async req(t: string, body: Record<string, unknown> = {}, ms = 30_000): Promise<any> {
    const id = `r${++this.n}`;
    this.ws.send(JSON.stringify({ t, id, ...body }));
    const r = await this.wait((m) => m.id === id && (m.t === "ok" || m.t === "err"), ms, t);
    if (r.t === "err") throw new Error(`${t}: ${r.error}`);
    return r;
  }
  close(): void { this.ws.close(); }
}

tmux("new-session", "-d", "-s", "main", "-x", "120", "-y", "40");
const server = new BridgeServer({ config: { ...loadConfig(), port: PORT } });
let client: Client | null = null;
let code = 0;
try {
  await server.start();
  if (!server.iterm.connected) fail("tmux backend not connected");
  ok(`server up on ${server.ip}:${PORT}, tmux backend on socket ${SOCKET}`);

  const q = new URL(createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp }).url).searchParams;
  const fp = q.get("fp")!;
  const secret = Buffer.from(q.get("s")!, "base64url");
  const dev = new SoftDevice();
  client = new Client(`wss://${q.get("ip")}:${q.get("p")}/v1`, fp);
  const hello = await client.wait((m) => m.t === "hello");
  if (hello.machine?.backend !== "tmux" || hello.machine?.os !== process.platform) fail(`hello.machine: ${JSON.stringify(hello.machine)}`);
  const pairing = client.req("pair", dev.pairBody(secret), 20_000);
  for (let i = 0; i < 50; i++) {
    const p = readPending();
    if (p) { if (p.sas !== dev.sas(fp, secret)) fail("SAS mismatch"); writeDecision(p.sas, true); break; }
    await sleep(100);
  }
  const paired = await pairing;
  await client.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(hello.nonce, fp, paired.deviceId) });
  ok(`paired and authenticated, hello.machine ${JSON.stringify(hello.machine)}`);

  const snap = await client.req("snapshot");
  if (!snap.groups.some((g: any) => g.name === "main")) fail("no main group in the snapshot");
  ok(`snapshot: ${snap.groups.length} group(s), ${snap.tabs.length} tab(s) from tmux`);

  const grp = await client.req("group.create", { name: "PAJAMA-TEST", color: "#7f5af0" });
  const tab = await client.req("tab.create", { groupId: grp.groupId, cwd: CWD, command: "echo hi" });
  await client.wait((m) => m.t === "tree" && m.tabs.some((t: any) => t.id === tab.tabId && t.groupId === grp.groupId), 8000, "tree with the new tab");
  ok(`group ${grp.groupId} and tab ${tab.tabId} created, tree pushed`);

  await client.req("subscribe", { sessionId: tab.sessionId });
  const has = (m: any, s: string) => m.t === "frame" && m.sessionId === tab.sessionId && strip(m.ansi).split("\r\n").some((l: string) => l.trim() === s);
  await client.wait((m) => has(m, "hi"), 15_000, 'frame with "hi"');
  await client.req("input", { sessionId: tab.sessionId, text: "echo pajama-input-ok" });
  await client.req("key", { sessionId: tab.sessionId, key: "enter" });
  await client.wait((m) => has(m, "pajama-input-ok"), 10_000, "input echo frame");
  const sb = await client.req("scrollback", { sessionId: tab.sessionId, lines: 50 });
  if (!sb.lines.some((l: string) => strip(l).trim() === "hi")) fail("scrollback missing hi");
  ok("frames, input + enter key and scrollback work over tmux");

  // Start Claude on tmux: refused for a busy shell and a script, accepted for the tab's own shell.
  const jobIs = async (name: RegExp) => {
    for (let i = 0; i < 50; i++) { const [j] = await server.iterm.sessionVars(tab.sessionId, ["jobName"]); if (name.test(String(j))) return; await sleep(200); }
    fail(`job never matched ${name}`);
  };
  await client.req("input", { sessionId: tab.sessionId, text: "sleep 30\r" });
  await jobIs(/^sleep$/);
  const busy = await client.req("claude.start", { sessionId: tab.sessionId }).then(() => null, (e) => e);
  await client.req("key", { sessionId: tab.sessionId, key: "ctrl-c" });
  if (!String(busy?.message).includes("E_NOT_SHELL")) fail(`claude.start on sleep: ${busy?.message}`);
  await jobIs(/sh$/);
  await client.req("input", { sessionId: tab.sessionId, text: "bash -c 'read x'\r" });
  await jobIs(/^bash$/);
  const script = await client.req("claude.start", { sessionId: tab.sessionId }).then(() => null, (e) => e);
  await client.req("key", { sessionId: tab.sessionId, key: "ctrl-c" });
  if (!String(script?.message).includes("E_NOT_SHELL")) fail(`claude.start on a bash script: ${script?.message}`);
  await jobIs(/sh$/);
  await sleep(300);
  const st = await client.req("claude.start", { sessionId: tab.sessionId });
  if (st.trusted !== false || fs.realpathSync(st.cwd) !== CWD) fail(`claude.start reply: ${JSON.stringify(st)}`);
  let screen = "";
  for (let i = 0; i < 60 && !/trust/i.test(screen); i++) { await sleep(1000); screen = await server.iterm.freshScreenText(tab.sessionId); }
  if (!/trust/i.test(screen)) fail(`Claude did not reach its trust prompt:\n${screen}`);
  const again = await client.req("claude.start", { sessionId: tab.sessionId }).then(() => null, (e) => e);
  if (!/E_ALREADY_CLAUDE|E_NOT_SHELL/.test(String(again?.message))) fail(`claude.start on Claude: ${again?.message}`);
  await client.req("key", { sessionId: tab.sessionId, key: "esc" });
  ok("claude.start over tmux: E_NOT_SHELL for sleep and a bash script, the tab shell gets claude (trust prompt, not auto-trusted), refused again after");

  await client.req("tab.rename", { tabId: tab.tabId, title: "PAJAMA-TEST tab" });
  await client.req("group.rename", { groupId: grp.groupId, name: "PAJAMA-TEST-2" });
  await client.req("group.color", { groupId: grp.groupId, color: "#2cb67d" });
  await client.wait((m) => m.t === "tree" && m.groups.some((g: any) => g.id === grp.groupId && g.name === "PAJAMA-TEST-2" && g.color === "#2cb67d")
    && m.tabs.some((t: any) => t.id === tab.tabId && t.title === "PAJAMA-TEST tab"), 8000, "renamed tree");
  await client.req("group.delete", { groupId: grp.groupId });
  // The backlog holds every earlier tree (also ones from before the group existed): match on the tab.
  await client.wait((m) => m.t === "tree" && !m.groups.some((g: any) => g.id === grp.groupId)
    && m.tabs.some((t: any) => t.id === tab.tabId && t.groupId === m.groups.find((g: any) => g.name === "main")?.id), 8000, "group gone, tab in main");
  ok("rename tab/group, color, group.delete moved the tab to main without closing it");

  await client.req("tab.close", { tabId: tab.tabId });
  ok("tab closed");
  console.log(`# e2e-tmux passed (${step} checks)`);
} catch (e) {
  console.error(`not ok - ${(e as Error).message}`);
  console.log("# e2e-tmux FAILED");
  code = 1;
} finally {
  client?.close();
  await server.stop().catch(() => {});
  let sock = "";
  try { sock = tmux("display", "-p", "#{socket_path}").trim(); } catch { /* gone */ }
  try { tmux("kill-server"); } catch { /* gone */ }
  if (sock.includes("pajama-e2e-")) fs.rmSync(sock, { force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(CWD, { recursive: true, force: true });
  process.exit(code);
}
