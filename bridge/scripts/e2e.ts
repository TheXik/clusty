// Live end-to-end test against the real running iTerm2.
// Touches ONLY the tab and group it creates (named PAJAMA-TEST). Uses a throwaway PAJAMA_HOME
// and its own port, so a running `pajama serve` and ~/.pajama are left alone.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-e2e-"));
process.env.PAJAMA_HOME = HOME;
const PORT = Number(process.env.PAJAMA_E2E_PORT) || 7899;
/** Per-request timeout. Raise it (and PAJAMA_ITERM_TIMEOUT_MS) on a heavily loaded Mac. */
const E2E_TIMEOUT_MS = Number(process.env.PAJAMA_E2E_TIMEOUT_MS) || 15_000;
/**
 * Agent step: "fake" (default) = the real Yap Lord wrapper, gate and scoped adapter driven by a
 * scripted SDK session, no model call and no extra process. "live" = the real model on the
 * subscription, scoped to PAJAMA-TEST. "echo" = the old echo stub.
 */
const AGENT_MODE = (process.env.PAJAMA_E2E_AGENT ?? "fake") as "fake" | "live" | "echo";
process.env.PAJAMA_AGENT ??= "echo"; // whatever the mode, the default factory never starts a real agent here

const { loadConfig } = await import("../src/config.ts");
const { initLog } = await import("../src/log.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createPairing, readPending, writeDecision } = await import("../src/server/pairing.ts");
const { SoftDevice } = await import("../test/softdevice.ts");
const { DeviceRegistry } = await import("../src/server/devices.ts");
const { YapLordAgent } = await import("../src/agent/yaplord.ts");
const { createYapLord } = await import("../../agent/src/index.ts");

initLog({ echo: !!process.env.PAJAMA_DEBUG });

const GROUP_NAME = "PAJAMA-TEST";
const created = { tabIds: [] as string[], groupIds: [] as string[] };
let step = 0;
function ok(msg: string): void { console.log(`ok ${++step} - ${msg}`); }
function fail(msg: string): never { throw new Error(msg); }
const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Client {
  ws: WebSocket;
  private n = 0;
  private waiters: { pred: (m: any) => boolean; resolve: (m: any) => void }[] = [];
  backlog: any[] = [];
  closed: Promise<number>;

  constructor(url: string, fp: string, origin?: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false, ...(origin ? { origin } : {}) });
    // Pin the certificate exactly like the phone does (SHA-256 of the DER from the QR).
    this.ws.on("upgrade", (res) => {
      const der = (res.socket as any).getPeerCertificate(true)?.raw as Buffer | undefined;
      const got = der ? crypto.createHash("sha256").update(der).digest("hex") : "";
      if (got !== fp) { this.ws.terminate(); console.error("certificate pin mismatch"); }
    });
    this.ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      const i = this.waiters.findIndex((w) => w.pred(m));
      if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
      else this.backlog.push(m);
    });
    this.closed = new Promise((r) => this.ws.on("close", (code) => r(code)));
    this.ws.on("error", () => {}); // a refused upgrade shows up as close code 1006
  }

  wait(pred: (m: any) => boolean, ms = 10_000, what = "message"): Promise<any> {
    if (process.env.PAJAMA_E2E_TIMEOUT_MS) ms = Math.max(ms, E2E_TIMEOUT_MS); // loaded Mac: iTerm2 pushes come late
    const i = this.backlog.findIndex(pred);
    if (i >= 0) return Promise.resolve(this.backlog.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve: (m: any) => { clearTimeout(timer); resolve(m); } };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`timeout waiting for ${what}`));
      }, ms);
      this.waiters.push(w);
    });
  }

  async req(t: string, body: Record<string, unknown> = {}, ms = E2E_TIMEOUT_MS): Promise<any> {
    const id = `r${++this.n}`;
    this.ws.send(JSON.stringify({ t, id, ...body }));
    const r = await this.wait((m) => m.id === id && (m.t === "ok" || m.t === "err"), ms, t);
    if (r.t === "err") throw new Error(`${t}: ${r.error}`);
    return r;
  }

  close(): void { this.ws.close(); }
}

/** True if pmset lists sleep assertions held by this caffeinate pid. */
function pmsetHasAssertion(pid: number | null): boolean {
  if (!pid) return false;
  const out = execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" });
  const mine = out.split("\n").filter((l) => l.includes(`pid ${pid}(caffeinate)`));
  return mine.some((l) => l.includes("PreventUserIdleSystemSleep")) && mine.some((l) => l.includes("PreventSystemSleep"));
}

function colorClose(a: string, b: string): boolean {
  const ch = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  return ch(a).every((v, i) => Math.abs(v - ch(b)[i]) <= 2);
}

function httpsReq(url: string, opts: https.RequestOptions, body?: Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = https.request(url, { ...opts, agent: false, rejectUnauthorized: false }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    r.on("error", reject);
    r.end(body);
  });
}

function httpGet(url: string, cookie?: string): Promise<{ status: number; body: string; setCookie?: string; location?: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, { headers: cookie ? { cookie } : {} }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({
        status: res.statusCode ?? 0, body: b,
        setCookie: res.headers["set-cookie"]?.[0], location: res.headers.location,
      }));
    }).on("error", reject);
  });
}

/** A fake SDK session: lists terminals, asks to type into the PAJAMA-TEST shell, runs the tool if allowed. */
function scriptedQuery() {
  return ((params: { prompt: AsyncIterable<unknown>; options: any }) => {
    const tools = params.options.mcpServers.yaplord.instance._registeredTools;
    const gen = (async function* () {
      let n = 0;
      for await (const _m of params.prompt) {
        const listed = String((await tools.list_terminals.handler({}, {})).content[0].text);
        const json = JSON.parse(listed.split("\n").slice(1, -2).join("\n"));
        const sessionId = json.groups.find((g: any) => g.name === GROUP_NAME)?.tabs[0]?.sessions[0]?.sessionId;
        const input = { sessionId, text: "echo yap-e2e-ok", key: "enter" };
        const toolUseID = `toolu_e2e_${++n}`;
        const p = await params.options.canUseTool("mcp__yaplord__send_to_terminal", input, { toolUseID, signal: new AbortController().signal });
        if (p.behavior === "allow") await tools.send_to_terminal.handler(p.updatedInput, { _meta: { "claudecode/toolUseId": toolUseID } });
        yield { type: "assistant", parent_tool_use_id: null, message: { id: `m${n}`, content: [{ type: "text", text: p.behavior === "allow" ? "Typed it." : "Not typed." }] } };
        yield { type: "result", subtype: "success", is_error: false, result: "", num_turns: 1, duration_api_ms: 0, total_cost_usd: 0 };
      }
    })();
    return Object.assign(gen, { close() {} });
  }) as never;
}
const agentFactory = AGENT_MODE === "echo" ? undefined : (host: any) => new YapLordAgent(host, {
  onlyGroups: [GROUP_NAME],
  workDir: path.join(HOME, "yaplord"),
  auditLogPath: path.join(HOME, "logs", "agent-audit.log"),
  workerRoots: [HOME],
  createYapLordFn: (o) => createYapLord(AGENT_MODE === "fake"
    ? { ...o, queryFn: scriptedQuery(), screenCache: false, readerPool: 0,
        summarizer: async () => ({ state: "idle", reason: "idle_prompt", subject: "", summary: "Idle, at a prompt." }) }
    : { ...o, screenCache: false, readerPool: 0 }),
});
const server = new BridgeServer({ config: { ...loadConfig(), port: PORT }, agentFactory });
let client: Client | null = null;
let upstream: ChildProcess | null = null;
let exitCode = 0;
let caffPidSeen: number | null = null;
let previewCheck: { root: string; cookie: string } | null = null;
let cleaning = false;

async function cleanup(): Promise<never> {
  cleaning = true;
  // Cleanup: close ONLY what this run created.
  try {
    for (const tabId of created.tabIds) {
      if (client && client.ws.readyState === WebSocket.OPEN) await client.req("tab.close", { tabId }).catch(() => server.iterm.closeTab(tabId));
      else await server.iterm.closeTab(tabId).catch(() => {});
    }
    await server.iterm.relist().catch(() => {});
    const leftovers = server.iterm.tree.groups.filter((g) => created.groupIds.includes(g.id));
    const tabsLeft = server.iterm.tree.tabs.filter((t) => created.tabIds.includes(t.id));
    if (leftovers.length || tabsLeft.length) { exitCode = 1; console.error("not ok - cleanup left test tabs or groups"); }
    else if (created.tabIds.length) ok("closed the PAJAMA-TEST tab, group is gone");
    if (client) {
      client.close();
      await client.closed;
      await sleep(300);
      if (server.caffeinated || pmsetHasAssertion(caffPidSeen)) { exitCode = 1; console.error("not ok - caffeinate still held after disconnect"); }
      else ok("caffeinate released after the last client left");
    }
  } finally {
    upstream?.kill();
    await server.stop().catch(() => {});
    fs.rmSync(HOME, { recursive: true, force: true });
    console.log(exitCode === 0 ? `# e2e passed (${step} checks)` : "# e2e FAILED");
    process.exit(exitCode);
  }
}

// Even on a crash, close what this run created.
for (const ev of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(ev, (e) => {
    exitCode = 1;
    console.error(`not ok - ${ev}: ${(e as Error)?.message ?? e}`);
    if (!cleaning) void cleanup();
  });
}

try {
  await server.start();
  for (let i = 0; i < 120 && !server.iterm.connected && !server.iterm.permissionProblem; i++) await sleep(250);
  if (server.iterm.permissionProblem) {
    console.error(`STOP: ${server.iterm.permissionProblem}. Approve it in System Settings > Privacy & Security > Automation, then rerun.`);
    process.exit(2);
  }
  if (!server.iterm.connected) fail("iTerm2 API not connected");
  ok(`server up on ${server.ip}:${PORT}, iTerm2 connected`);

  // Pairing exactly as the QR describes it.
  const { url: pairUrl } = createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp });
  const q = new URL(pairUrl).searchParams;
  const fp = q.get("fp")!;
  const wsUrl = `wss://${q.get("ip")}:${q.get("p")}/v1`;
  const dev = new SoftDevice();

  // A bad signature must be rejected and the socket closed.
  const bad = new Client(wsUrl, fp);
  await bad.wait((m) => m.t === "hello");
  bad.ws.send(JSON.stringify({ t: "auth", id: "x", deviceId: "nope", sig: dev.sign("nope") }));
  const badCode = await bad.closed;
  if (badCode !== 4401) fail(`bad auth closed with ${badCode}`);
  ok("bad auth rejected (4401)");

  // Plays `pajama pair`: waits for the pending request, checks the SAS, answers.
  async function macAnswers(expectSas: string, allow: boolean): Promise<void> {
    for (let i = 0; i < 50; i++) {
      const p = readPending();
      if (p) {
        if (p.sas !== expectSas) fail(`SAS on the Mac ${p.sas} != phone ${expectSas}`);
        writeDecision(p.sas, allow);
        return;
      }
      await sleep(100);
    }
    fail("no pending pairing appeared");
  }

  // A pairing the Mac user refuses: no device is stored and the socket closes.
  {
    const r = createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp });
    const rs = Buffer.from(new URL(r.url).searchParams.get("s")!, "base64url");
    const intruder = new SoftDevice();
    const ic = new Client(wsUrl, fp);
    await ic.wait((m) => m.t === "hello");
    ic.ws.send(JSON.stringify({ t: "pair", id: "p", ...intruder.pairBody(rs, "PAJAMA-TEST intruder") }));
    await macAnswers(intruder.sas(fp, rs), false);
    const code = await Promise.race([ic.closed, sleep(5000).then(() => -1)]);
    if (code !== 4401 || new DeviceRegistry().devices.length !== 0) fail(`refused pairing: close ${code}, devices ${new DeviceRegistry().devices.length}`);
    ok("pairing refused on the Mac: 4401, nothing stored");
  }

  // The old single-key pair message is refused.
  {
    const r = createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp });
    const rs = Buffer.from(new URL(r.url).searchParams.get("s")!, "base64url");
    const oc = new Client(wsUrl, fp);
    await oc.wait((m) => m.t === "hello");
    const oldMac = crypto.createHmac("sha256", rs).update(dev.pubX963).digest("base64");
    oc.ws.send(JSON.stringify({ t: "pair", id: "p", name: "old", pubkey: dev.pubX963.toString("base64"), mac: oldMac }));
    const code = await Promise.race([oc.closed, sleep(5000).then(() => -1)]);
    if (code !== 4401) fail(`old pair message closed with ${code}`);
    ok("pair without approvalPubkey refused (4401)");
  }

  const q2 = new URL(createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp }).url).searchParams;
  const secret2 = Buffer.from(q2.get("s")!, "base64url");
  client = new Client(wsUrl, fp);
  const hello = await client.wait((m) => m.t === "hello");
  const pairing = client.req("pair", dev.pairBody(secret2), 20_000);
  await macAnswers(dev.sas(fp, secret2), true);
  const paired = await pairing;
  ok(`paired after the SAS matched on both sides, deviceId ${paired.deviceId.slice(0, 8)}...`);
  const auth = await client.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(hello.nonce, fp, paired.deviceId) });
  if (!auth.sessionToken) fail("no session token");
  ok("authenticated with P-256 challenge, got session token");

  await sleep(300);
  const caffPid = server.caffeinatePid;
  caffPidSeen = caffPid;
  if (!server.caffeinated || !pmsetHasAssertion(caffPid)) fail("caffeinate assertion missing while connected");
  ok(`caffeinate -i -s held, pid ${caffPid} has PreventUserIdleSystemSleep + PreventSystemSleep in pmset`);

  const snap = await client.req("snapshot");
  if (!Array.isArray(snap.tabs) || snap.tabs.length === 0) fail("snapshot has no tabs");
  ok(`snapshot: ${snap.tabs.length} tabs, ${snap.groups.length} groups`);

  // Create our tab, then our group around it.
  const tab = await client.req("tab.create", { command: "echo hi" }, 75_000);
  created.tabIds.push(tab.tabId);
  const grp = await client.req("group.create", { name: GROUP_NAME, color: "#7f5af0", tabIds: [tab.tabId] });
  created.groupIds.push(grp.groupId);
  ok(`created tab ${tab.tabId} in group ${GROUP_NAME} (${grp.groupId.slice(0, 8)}...)`);

  const tree = await client.wait((m) => m.t === "tree" && m.groups.some((g: any) => g.id === grp.groupId && g.tabIds.includes(tab.tabId)), 5000, "tree with group");
  const g = tree.groups.find((x: any) => x.id === grp.groupId);
  if (g.name !== GROUP_NAME || !colorClose(g.color, "#7f5af0")) fail(`group looks wrong: ${JSON.stringify(g)}`);
  ok("tree push shows the group with name and color");
  {
    const snapK = await client.req("snapshot");
    const ours = snapK.tabs.find((t: any) => t.id === tab.tabId)?.sessions?.[0];
    if (!ours || !["shell", "other"].includes(ours.kind) || ours.claude !== null) fail(`our shell tab: kind ${ours?.kind}, claude ${JSON.stringify(ours?.claude)}`);
    if (!snapK.tabs.every((t: any) => t.sessions.every((s: any) => ["claude", "shell", "other"].includes(s.kind) && (s.kind === "claude" || s.claude === null)))) fail("a non-Claude session carries a claude status");
    ok(`sessions carry kind (ours: ${ours.kind}), claude status only on verified Claude panes`);
  }

  await client.req("subscribe", { sessionId: tab.sessionId });
  const hasLine = (m: any, s: string) => m.t === "frame" && m.sessionId === tab.sessionId &&
    strip(m.ansi).split("\r\n").some((l) => l.trim() === s);
  const frame = await client.wait((m) => hasLine(m, "hi"), 30_000, 'frame with "hi"').catch((e) => {
    const last = client!.backlog.filter((m) => m.t === "frame" && m.sessionId === tab.sessionId).pop();
    console.error(last ? `last frame of our tab:\n${strip(last.ansi).split("\r\n").filter((l) => l.trim()).join("\n")}` : "no frames received");
    throw e;
  });
  ok(`frame ${frame.cols}x${frame.rows} contains "hi"`);

  await client.req("input", { sessionId: tab.sessionId, text: "echo pajama-input-ok" });
  await sleep(50);
  await client.req("key", { sessionId: tab.sessionId, key: "enter" });
  await client.wait((m) => hasLine(m, "pajama-input-ok"), 10_000, "input echo");
  ok("input + enter key reached the shell");
  {
    // requireClaude (watch quick replies): our tab is a shell, so nothing may be written.
    const r1 = await client.req("input", { sessionId: tab.sessionId, text: "echo pajama-must-not-run", requireClaude: true }).then(() => null, (e) => e);
    const r2 = await client.req("key", { sessionId: tab.sessionId, key: "enter", requireClaude: true }).then(() => null, (e) => e);
    if (!String(r1?.message).includes("E_EXPECT_REQUIRED") || !String(r2?.message).includes("E_EXPECT_REQUIRED")) fail(`requireClaude without expect: ${r1?.message} / ${r2?.message}`);
    await sleep(500);
    const sbr = await client.req("scrollback", { sessionId: tab.sessionId, lines: 50 });
    if (sbr.lines.some((l: string) => strip(l).includes("pajama-must-not-run"))) fail("requireClaude input reached the shell");
    const r3 = await client.req("input", { sessionId: tab.sessionId, text: "x", expect: "idle" }).then(() => null, (e) => e);
    const r4 = await client.req("key", { sessionId: tab.sessionId, key: "enter", requireClaude: true, expect: "busy" }).then(() => null, (e) => e);
    const r5 = await client.req("input", { sessionId: tab.sessionId, text: "echo pajama-must-not-run", requireClaude: true, expect: "idle" }).then(() => null, (e) => e);
    if (!String(r3?.message).includes("needs requireClaude") || !String(r4?.message).includes("needs requireClaude") || !String(r5?.message).includes("E_TARGET_CHANGED")) {
      fail(`expect validation: ${r3?.message} / ${r4?.message} / ${r5?.message}`);
    }
    const r6 = await client.req("key", { sessionId: tab.sessionId, key: "enter", requireClaude: true, expect: "idle" }).then(() => null, (e) => e);
    if (!String(r6?.message).includes("E_TARGET_CHANGED")) fail(`requireClaude+expect on a shell: ${r6?.message}`);
    const r7 = await client.req("key", { sessionId: tab.sessionId, key: "enter", requireClaude: true, expect: "waiting" }).then(() => null, (e) => e);
    const r8 = await client.req("input", { sessionId: tab.sessionId, text: "1", requireClaude: true, expect: "waiting", dialogHash: "ab".repeat(32) }).then(() => null, (e) => e);
    if (!String(r7?.message).includes("E_DIALOG_HASH_REQUIRED") || !String(r8?.message).includes("E_TARGET_CHANGED")) fail(`dialog answers on a shell: ${r7?.message} / ${r8?.message}`);
    ok("requireClaude without expect: E_EXPECT_REQUIRED, waiting without dialogHash: E_DIALOG_HASH_REQUIRED, on a shell: E_TARGET_CHANGED, nothing written");
  }

  const sb = await client.req("scrollback", { sessionId: tab.sessionId, lines: 50 });
  if (!sb.lines.some((l: string) => strip(l).trim() === "hi")) fail("scrollback missing hi");
  ok(`scrollback returned ${sb.lines.length} lines`);

  // ROUND2 item 1: Start Claude. Our cwd is a temp dir outside ~/code, so nothing is auto-trusted
  // and the real ~/.claude.json is never written. Claude stops at its own trust prompt (no API call).
  {
    const jobIs = async (name: string) => {
      for (let i = 0; i < 50; i++) { if ((await server.iterm.sessionVars(tab.sessionId, ["jobName"]))[0] === name) return; await sleep(200); }
      fail(`job never became ${name}`);
    };
    await client.req("input", { sessionId: tab.sessionId, text: "sleep 30\r" });
    await jobIs("sleep");
    const busy = await client.req("claude.start", { sessionId: tab.sessionId }).then(() => null, (e) => e);
    await client.req("key", { sessionId: tab.sessionId, key: "ctrl-c" });
    if (!String(busy?.message).includes("E_NOT_SHELL")) fail(`claude.start on a running sleep: ${busy?.message}`);
    await sleep(500);
    await jobIs("zsh");
    await client.req("input", { sessionId: tab.sessionId, text: "bash -c 'read x'\r" });
    await jobIs("bash");
    const script = await client.req("claude.start", { sessionId: tab.sessionId }).then(() => null, (e) => e);
    await client.req("key", { sessionId: tab.sessionId, key: "ctrl-c" });
    if (!String(script?.message).includes("not the tab's own shell")) fail(`claude.start into a bash script at read: ${script?.message}`);
    const both = await client.req("tab.create", { claude: true, command: "echo x" }).then(() => null, (e) => e);
    if (!String(both?.message).includes("exclusive")) fail(`claude+command: ${both?.message}`);
    const ct = await client.req("tab.create", { claude: true, cwd: HOME }, 75_000);
    created.tabIds.push(ct.tabId);
    // Double tap: Claude was typed a moment ago and iTerm2's jobName may still say zsh. The kernel
    // foreground check must refuse, never type Ctrl-C + claude into the starting Claude.
    const tap2 = await client.req("claude.start", { sessionId: ct.sessionId }).then(() => null, (e) => e);
    if (!/E_ALREADY_CLAUDE|E_NOT_SHELL|E_TARGET_CHANGED/.test(String(tap2?.message))) fail(`double tap on Start Claude: ${tap2?.message}`);
    await client.req("tab.move", { tabId: ct.tabId, groupId: grp.groupId });
    if (ct.trusted !== false || fs.realpathSync(ct.cwd) !== fs.realpathSync(HOME)) fail(`tab.create claude reply: ${JSON.stringify(ct)}`);
    let screen = "";
    for (let i = 0; i < 60 && !/trust|\? for shortcuts/i.test(screen); i++) { await sleep(1000); screen = await server.iterm.freshScreenText(ct.sessionId); }
    if (!/trust/i.test(screen)) fail(`Claude did not reach its own trust prompt:\n${screen}`);
    const again = await client.req("claude.start", { sessionId: ct.sessionId }).then(() => null, (e) => e);
    // iTerm2's jobName can lag for seconds: then the kernel check refuses with E_NOT_SHELL instead.
    if (!/E_ALREADY_CLAUDE|E_NOT_SHELL: another program is running in front/.test(String(again?.message))) fail(`claude.start on Claude: ${again?.message}`);
    await sleep(2000);
    await client.req("key", { sessionId: ct.sessionId, key: "esc" }); // Esc on the trust prompt exits Claude
    const auditLines = fs.readFileSync(path.join(HOME, "logs", "audit.log"), "utf8");
    if (!/"event":"claude.start".*"trusted":false/.test(auditLines) || auditLines.includes("trust.auto")) fail("claude.start audit lines wrong");
    ok("claude.start: E_NOT_SHELL on a busy shell and on a bash script at read, double tap refused, tab.create {claude} types claude (outside ~/code: not trusted, Claude's own prompt shows), E_ALREADY_CLAUDE after, audited");
  }

  // ROUND2 item 7: machine identity everywhere, and an ssh tab to Devbox gets labeled. The "ssh" is
  // a compiled stand-in that only waits (nothing connects anywhere), run in our PAJAMA-TEST tab.
  {
    const snapM = await client.req("snapshot");
    if (snapM.machine?.id !== server.fp.slice(0, 16) || snapM.machine?.name !== "Mac") fail(`tree.machine: ${JSON.stringify(snapM.machine)}`);
    const pl = await client.req("ports.list");
    if (pl.machine?.id !== snapM.machine.id) fail("ports.list without machine");
    let fake = "";
    try {
      const bin = path.join(HOME, "fakessh");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "s.c"), "#include <unistd.h>\nint main(void){ for(;;) pause(); }\n");
      execFileSync("clang", ["-o", path.join(bin, "ssh"), path.join(bin, "s.c")], { stdio: "ignore" });
      fake = path.join(bin, "ssh");
    } catch { /* no compiler: label step skipped below */ }
    if (fake) {
      const titleBefore = server.iterm.findTab(tab.tabId)?.title;
      await client.req("input", { sessionId: tab.sessionId, text: `${fake} -p 22 -o ServerAliveInterval=30 devbox@devbox-linux\r` });
      const lab = await client.wait((m) => m.t === "tree" && m.tabs.some((t: any) => t.id === tab.tabId && t.title.startsWith("DEVBOX · ")
        && t.sessions.some((x: any) => x.id === tab.sessionId && x.remoteMachine === "Devbox")), 20_000, "ssh tab labeled");
      if (lab.machine?.name !== "Mac") fail("tree push without machine");
      // Older trees (from before the label) sit in the backlog and would match "label removed" at once.
      client.backlog = client.backlog.filter((m) => m.t !== "tree");
      await client.req("key", { sessionId: tab.sessionId, key: "ctrl-c" });
      await client.wait((m) => m.t === "tree" && m.tabs.some((t: any) => t.id === tab.tabId && !t.title.startsWith("DEVBOX")
        && t.sessions.some((x: any) => x.id === tab.sessionId && x.remoteMachine === null)), 20_000, "label removed");
      const saved = path.join(HOME, "ssh-labels.json");
      // The restored title can reach the phone before the state file is written: poll briefly.
      for (let i = 0; i < 100 && !(fs.existsSync(saved) && fs.readFileSync(saved, "utf8") === "{}"); i++) await sleep(100);
      if (!fs.existsSync(saved) || (fs.statSync(saved).mode & 0o777) !== 0o600 || fs.readFileSync(saved, "utf8") !== "{}") fail(`ssh-labels.json state: ${fs.existsSync(saved) ? fs.readFileSync(saved, "utf8").slice(0, 200) : "missing"}`);
      ok(`machine {id, name} on tree, snapshot and ports; ssh to devbox-linux labeled the tab "DEVBOX · …" + remoteMachine, restored after (was "${titleBefore}")`);
    } else ok("machine {id, name} on tree, snapshot and ports (no clang, ssh label step skipped)");
  }

  await client.req("tab.rename", { tabId: tab.tabId, title: "PAJAMA-TEST tab" });
  await client.req("group.rename", { groupId: grp.groupId, name: `${GROUP_NAME}-2` });
  await client.req("group.color", { groupId: grp.groupId, color: "#2cb67d" });
  await client.wait((m) => m.t === "tree" && m.groups.some((x: any) => x.id === grp.groupId && x.name === `${GROUP_NAME}-2` && colorClose(x.color, "#2cb67d")), 6000, "renamed group");
  await client.req("group.rename", { groupId: grp.groupId, name: GROUP_NAME });
  ok("tab.rename, group.rename, group.color applied");

  // Upload.
  const body = Buffer.from("hello from pajama e2e\n");
  const up = await httpsReq(`https://${server.ip}:${PORT}/v1/upload`, {
    method: "POST", headers: { authorization: `Bearer ${auth.sessionToken}`, "x-filename": "e2e note.txt", "content-length": body.length },
  }, body);
  if (up.status !== 200) fail(`upload status ${up.status}`);
  const upPath = JSON.parse(up.body).path as string;
  if (!upPath.startsWith(path.join(HOME, "uploads")) || fs.readFileSync(upPath, "utf8") !== body.toString()) fail("upload content wrong");
  const noAuth = await httpsReq(`https://${server.ip}:${PORT}/v1/upload`, { method: "POST", headers: { "content-length": 1 } }, Buffer.from("x"));
  if (noAuth.status !== 401) fail(`unauthenticated upload got ${noAuth.status}`);
  ok(`upload saved to ${path.basename(upPath)}, unauthenticated upload 401`);

  // token.refresh revokes the old token.
  const refreshed = await client.req("token.refresh");
  const oldTok = await httpsReq(`https://${server.ip}:${PORT}/v1/upload`, {
    method: "POST", headers: { authorization: `Bearer ${auth.sessionToken}`, "x-filename": "x.txt", "content-length": 1 },
  }, Buffer.from("x"));
  const newTok = await httpsReq(`https://${server.ip}:${PORT}/v1/upload`, {
    method: "POST", headers: { authorization: `Bearer ${refreshed.sessionToken}`, "x-filename": "x.txt", "content-length": 1 },
  }, Buffer.from("x"));
  // The old token keeps a 30 s grace for uploads already in flight (TokenStore unit test covers the cut-off).
  if (oldTok.status !== 200 || newTok.status !== 200 || refreshed.sessionToken === auth.sessionToken) fail(`token.refresh: old ${oldTok.status}, new ${newTok.status}`);
  const tokens = (server as any).tokens;
  if (tokens.check(auth.sessionToken)!.expiresAt > Date.now() + 30_000) fail("old token outlives the 30 s grace");
  auth.sessionToken = refreshed.sessionToken;
  ok("token.refresh: new token works, old token cut to a 30 s grace");

  // A browser (any Origin) cannot open the socket. Pre-auth sockets are capped per IP.
  const strikes = () => { (server as any).limiter.blocked(server.ip); return ((server as any).limiter.fails.get(server.ip) ?? []).length as number; }; // blocked() prunes
  const strikesBefore = strikes();
  const browser = new Client(wsUrl, fp, "https://evil.example");
  const bcode = await Promise.race([browser.closed, sleep(5000).then(() => -1)]);
  if (bcode !== 1006) fail(`upgrade with Origin closed with ${bcode}`);
  // The Origin refusal was the 5th per-IP strike (all spent on purpose above). Test-only reset.
  if (strikes() !== strikesBefore + 1) fail(`an Origin refusal must add one strike (${strikesBefore} -> ${strikes()})`);
  (server as any).limiter = new (await import("../src/server/auth.ts")).RateLimiter(5, 60_000);
  const idle: Client[] = [];
  for (let i = 0; i < 4; i++) { const ic = new Client(wsUrl, fp); await ic.wait((m) => m.t === "hello"); idle.push(ic); }
  const fifth = new Client(wsUrl, fp);
  const fcode = await Promise.race([fifth.closed, sleep(5000).then(() => -1)]);
  for (const ic of idle) ic.close();
  await Promise.all(idle.map((ic) => ic.closed));
  if (fcode !== 1006) fail(`5th pre-auth socket closed with ${fcode}`);
  ok("upgrade with an Origin header refused, 5th pre-auth socket from one IP refused");

  // Video upload: frames are extracted when ffmpeg exists.
  const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => fs.existsSync(p));
  if (ffmpeg) {
    const clip = path.join(HOME, "clip.mp4");
    execFileSync(ffmpeg, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=3:size=160x120:rate=5", "-pix_fmt", "yuv420p", clip]);
    const vid = fs.readFileSync(clip);
    const vr = await httpsReq(`https://${server.ip}:${PORT}/v1/upload`, {
      method: "POST", headers: { authorization: `Bearer ${auth.sessionToken}`, "x-filename": "clip.mp4", "content-length": vid.length },
    }, vid);
    const vj = JSON.parse(vr.body);
    if (vr.status !== 200 || !Array.isArray(vj.frames) || vj.frames.length < 1 || !fs.existsSync(vj.frames[0])) fail("video frames missing");
    ok(`video upload extracted ${vj.frames.length} frames with ffmpeg`);
  } else {
    ok("ffmpeg not installed, video frame extraction skipped");
  }

  // Ports + preview proxy against a throwaway dev server in a child process.
  upstream = spawn(process.execPath, ["-e",
    "require('http').createServer((q,r)=>r.end('pajama-preview-ok')).listen(0,'127.0.0.1',function(){console.log(this.address().port)})"],
    { stdio: ["ignore", "pipe", "ignore"] });
  const upPort = await new Promise<number>((resolve, reject) => {
    upstream!.stdout!.once("data", (d) => resolve(Number(String(d).trim())));
    setTimeout(() => reject(new Error("dev server did not start")), 5000);
  });
  const ports = await client.req("ports.list");
  const seen = ports.ports.find((p: any) => p.port === upPort);
  if (!seen || seen.pid !== upstream.pid) fail(`ports.list missing dev server port ${upPort}`);
  ok(`ports.list returned ${ports.ports.length} listeners incl. dev server :${upPort} (${seen.process})`);
  // Only listeners inside an iTerm2 session's process tree open without force.
  let opened: any;
  if (seen.terminal) {
    opened = await client.req("ports.open", { port: upPort });
  } else {
    const refused = await client.req("ports.open", { port: upPort }).then(() => "ok", (e) => String(e.message));
    if (!refused.includes("force")) fail(`non-terminal port opened without force: ${refused}`);
    opened = await client.req("ports.open", { port: upPort, force: true });
  }
  const first = await httpGet(opened.url);
  if (first.status !== 302 || !first.setCookie) fail(`preview auth status ${first.status}`);
  const cookie = first.setCookie.split(";")[0];
  const root = new URL("/", opened.url).toString();
  const page = await httpGet(root, cookie);
  const denied = await httpGet(root);
  const reuse = await httpGet(opened.url);
  if (page.body !== "pajama-preview-ok" || denied.status !== 401 || reuse.status !== 403) {
    fail(`preview gating wrong: page=${page.status} denied=${denied.status} reuse=${reuse.status}`);
  }
  ok(`ports.open preview (${seen.terminal ? "terminal port" : "non-terminal port needed force"}): one-time token -> HttpOnly cookie -> proxied page, no cookie 401, token reuse 403`);
  previewCheck = { root, cookie };
  const relisted = await client.req("ports.list");
  if (!relisted.ports.some((p: any) => p.port === upPort)) fail("an opened preview port vanished from ports.list (it could never be reopened)");

  // Push registration (APNs is off here: no apns.json) and mac.* without touching the real clipboard,
  // browser or screen: screencapture is swapped for a fake that writes a tiny PNG.
  {
    const reg = await client.req("push.register", { token: "ab".repeat(32), kind: "alert" });
    if (reg.enabled !== false) fail("push should be disabled without apns.json");
    const badTok = await client.req("push.register", { token: "nothex", kind: "alert" }).then(() => "ok", (e) => String(e.message));
    if (!badTok.includes("hex")) fail(`bad push token accepted: ${badTok}`);
    await client.req("push.unregister", {});
    const badUrl = await client.req("mac.open", { url: "file:///etc/passwd" }).then(() => "ok", (e) => String(e.message));
    if (!badUrl.includes("http")) fail(`mac.open file: accepted: ${badUrl}`);
    const { Screenshots } = await import("../src/server/mac.ts");
    const fakeShot = path.join(HOME, "fake-screencapture");
    fs.writeFileSync(fakeShot, `#!/bin/sh\nfor a; do last="$a"; done; printf '\\211PNG-e2e' > "$last"\n`, { mode: 0o755 });
    (server as any).screenshots.stop();
    (server as any).screenshots = new Screenshots(path.join(HOME, "screens"), fakeShot);
    // Reading the screen or clipboard needs a one-time challenge signed by the approval key (Face ID).
    const { macMessage } = await import("../src/server/auth.ts");
    const denied = async (t: string, body: Record<string, unknown>) => client!.req(t, body).then(() => "ok", (e) => String(e.message));
    if (!(await denied("mac.screenshot", {})).includes("challenge")) fail("mac.screenshot without a signature was allowed");
    const cw = await client.req("mac.challenge", { action: "screenshot" });
    if (!(await denied("mac.screenshot", { challengeId: cw.challengeId, sig: dev.sign(macMessage(cw.challengeId, cw.nonce, "screenshot"), "der", dev.watchPriv) })).includes("challenge")) fail("watch key read the screen");
    const cc = await client.req("mac.challenge", { action: "clipboard.get" });
    if (!(await denied("mac.clipboard.get", { challengeId: cc.challengeId, sig: dev.sign(macMessage(cc.challengeId, cc.nonce, "clipboard.get"), "der", dev.priv) })).includes("challenge")) fail("auth key read the clipboard");
    (server as any).approvalLimiter = new (await import("../src/server/auth.ts")).RateLimiter(5, 60_000); // test-only: 3 strikes spent above
    const ch = await client.req("mac.challenge", { action: "screenshot" });
    const shot = await client.req("mac.screenshot", { challengeId: ch.challengeId, sig: dev.sign(macMessage(ch.challengeId, ch.nonce, "screenshot"), "der", dev.approvalPriv) });
    const replay = await denied("mac.screenshot", { challengeId: ch.challengeId, sig: dev.sign(macMessage(ch.challengeId, ch.nonce, "screenshot"), "der", dev.approvalPriv) });
    if (!replay.includes("challenge")) fail("a mac challenge was accepted twice");
    (server as any).approvalLimiter = new (await import("../src/server/auth.ts")).RateLimiter(5, 60_000); // replay strike, keep later counts exact
    const shotUrl = `https://${server.ip}:${PORT}${shot.path}`;
    const got = await httpsReq(shotUrl, { method: "GET", headers: { authorization: `Bearer ${auth.sessionToken}` } });
    const anon = await httpsReq(shotUrl, { method: "GET" });
    if (got.status !== 200 || !got.body.includes("PNG-e2e") || anon.status !== 401) fail(`screenshot fetch ${got.status}, anonymous ${anon.status}`);
    ok("push.register validates tokens (APNs off without apns.json), mac.open refuses file:, mac.screenshot/clipboard.get need a one-time approval-key signature (no sig, watch key, auth key, replay all refused), screenshot served only with the session token");
    (server as any).limiter = new (await import("../src/server/auth.ts")).RateLimiter(5, 60_000); // anon fetch was a strike
  }

  if (AGENT_MODE === "echo") {
    const agentMsg = client.wait((m) => m.t === "agent.msg", 5000, "agent.msg");
    await client.req("agent.say", { text: "status please", source: "phone" });
    const am = await agentMsg;
    ok(`agent seam echoed: "${am.text.slice(0, 40)}..."`);
  } else {
    // Yap Lord end to end: utterance -> gate -> signed approval -> adapter types into OUR tab only.
    // Precondition: the bridge knows our tab runs a shell. Under load one relist read can time out
    // and leave the job unknown, and the gate then (correctly) sees kind "other".
    const shells = new Set(["zsh", "bash", "fish", "sh", "login"]);
    const jobOf = () => String((server as any).iterm.findSession(tab.sessionId)?.job ?? "").replace(/^-/, "");
    const jobWaitFrom = Date.now();
    for (const until = jobWaitFrom + 20_000; !shells.has(jobOf()); await sleep(250)) {
      if (Date.now() > until) fail(`our tab never reported a shell job (got "${jobOf() || "unknown"}")`);
    }
    const jobWaitMs = Date.now() - jobWaitFrom;
    const live = AGENT_MODE === "live";
    const say = live
      ? `In the ${GROUP_NAME} group there is one shell tab. Type exactly this into it and press enter: echo yap-e2e-ok`
      : "type the check";
    await client.req("agent.say", { text: say, source: "phone" });
    const ap = await client.wait((m) => m.t === "agent.approval", live ? 120_000 : 15_000, "agent.approval");
    const bytes = Buffer.from(ap.actionBytesB64, "base64");
    const text = bytes.toString("utf8");
    if (!text.startsWith("pajama-action-v1\nsend_to_terminal\n")) fail("action bytes are not canonical");
    const args = JSON.parse(text.split("\n").slice(2).join("\n"));
    if (args.text !== "echo yap-e2e-ok" || args.kind !== "shell" || args.sessionId !== tab.sessionId || args.key !== "enter") {
      fail(`approval args: ${JSON.stringify(args)}`);
    }
    if (ap.tier !== 3 || !Array.isArray(ap.warnings) || ap.warnings.length === 0) fail(`a shell send must be tier 3 with a warning, got ${ap.tier}`);
    ok(`agent.approval (${AGENT_MODE}): tier 3 with ${ap.warnings.length} warning(s), canonical bytes, target is our PAJAMA-TEST shell (shell job seen after ${jobWaitMs} ms)`);
    const viaWatch = await client.req("agent.approve", { approvalId: ap.approvalId, allow: true, key: "watch", sig: dev.approveSig(ap.approvalId, bytes, true, dev.watchPriv) })
      .then(() => "ok", (e) => String(e.message));
    if (!viaWatch.includes("bad approval signature")) fail(`watch key on a tier 3 agent approval: ${viaWatch}`);
    await client.req("agent.approve", { approvalId: ap.approvalId, allow: true, sig: dev.approveSig(ap.approvalId, bytes, true) });
    await client.wait((m) => hasLine(m, "yap-e2e-ok"), 20_000, "agent output in our tab");
    await client.wait((m) => m.t === "agent.status" && m.state === "idle", live ? 90_000 : 15_000, "agent idle");
    ok("Yap Lord typed into the PAJAMA-TEST tab only after a signed approval, the watch key was refused for tier 3");
    // ROUND2 item 3: the thread is kept on the Mac and served to authed devices.
    const hist = await client.req("agent.history", { limit: 50 });
    const kinds = hist.items.map((i: any) => i.kind);
    if (!hist.threadId || !hist.items.some((i: any) => i.kind === "user" && i.text === say) || !kinds.includes("agent")) fail(`agent.history: ${JSON.stringify(hist).slice(0, 300)}`);
    if (!client.backlog.some((m) => m.t === "agent.item" && m.threadId === hist.threadId && m.item.kind === "user")) fail("no agent.item broadcast for the utterance");
    const badLimit = await client.req("agent.history", { limit: 500 }).then(() => "ok", (e) => String(e.message));
    if (!badLimit.includes("limit must be")) fail(`agent.history limit 500: ${badLimit}`);
    const threadFile = path.join(HOME, "yaplord", "thread.jsonl");
    if ((fs.statSync(path.join(HOME, "yaplord")).mode & 0o777) !== 0o700 || (fs.statSync(threadFile).mode & 0o777) !== 0o600) fail("thread file modes");
    ok(`agent.history: thread ${String(hist.threadId).slice(0, 8)} with ${hist.items.length} items (${[...new Set(kinds)].join(", ")}), agent.item pushed, dir 0700 file 0600`);
  }

  // Approvals verify only against the approval key, and bad ones never lock out auth.
  {
    const actionBytes = Buffer.from(JSON.stringify({ tool: "send_to_terminal", args: { text: "echo PAJAMA-TEST" } }));
    const inject = (approvalId: string, tier?: number) => (server as any).onApproval({
      approvalId, summary: "PAJAMA-TEST approval", action: { tool: "send_to_terminal", args: {} }, actionBytes, expiresAt: Date.now() + 60_000, tier,
    });
    inject("e2e-ap1");
    await client.wait((m) => m.t === "agent.approval" && m.approvalId === "e2e-ap1", 3000, "agent.approval");
    const withAuthKey = await client.req("agent.approve", { approvalId: "e2e-ap1", allow: true, sig: dev.approveSig("e2e-ap1", actionBytes, true, dev.priv) }).then(() => "ok", (e) => String(e.message));
    if (!withAuthKey.includes("bad approval signature")) fail(`approval with the auth key: ${withAuthKey}`);
    await client.req("agent.approve", { approvalId: "e2e-ap1", allow: true, sig: dev.approveSig("e2e-ap1", actionBytes, true) });
    const replayed = await client.req("agent.approve", { approvalId: "e2e-ap1", allow: true, sig: dev.approveSig("e2e-ap1", actionBytes, true) }).then(() => "ok", (e) => String(e.message));
    if (!replayed.includes("unknown or expired")) fail(`approval replay accepted: ${replayed}`);
    inject("e2e-w2", 2);
    await client.req("agent.approve", { approvalId: "e2e-w2", allow: true, key: "watch", sig: dev.approveSig("e2e-w2", actionBytes, true, dev.watchPriv) });
    inject("e2e-w3", 3);
    const watchTier3 = await client.req("agent.approve", { approvalId: "e2e-w3", allow: true, key: "watch", sig: dev.approveSig("e2e-w3", actionBytes, true, dev.watchPriv) }).then(() => "ok", (e) => String(e.message));
    if (!watchTier3.includes("bad approval signature")) fail(`watch key on tier 3: ${watchTier3}`);
    await client.req("agent.approve", { approvalId: "e2e-w3", allow: false, sig: dev.approveSig("e2e-w3", actionBytes, false) });
    // Strikes spent above: auth key, watch on tier 3, plus the agent step's watch-key check.
    const spent = AGENT_MODE === "echo" ? 2 : 3;
    for (let i = 0; i < 5 - spent; i++) {
      inject(`e2e-bad${i}`);
      await client.req("agent.approve", { approvalId: `e2e-bad${i}`, allow: true, sig: dev.approveSig("x", actionBytes, true) }).catch(() => {});
    }
    inject("e2e-ap2");
    const limited = await client.req("agent.approve", { approvalId: "e2e-ap2", allow: true, sig: dev.approveSig("e2e-ap2", actionBytes, true) }).then(() => "ok", (e) => String(e.message));
    if (!limited.includes("too many bad approvals")) fail(`approval limiter: ${limited}`);
    const ac = new Client(wsUrl, fp);
    const ah = await ac.wait((m) => m.t === "hello");
    await ac.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(ah.nonce, fp, paired.deviceId) });
    ac.close();
    ok("agent.approve: auth key refused, approval key any tier, watch key tier 2 only, bad approvals limited per device without blocking auth");
  }

  // Node binding and legacy devices, by editing this run's own devices.json.
  {
    const file = path.join(HOME, "devices.json");
    const orig = fs.readFileSync(file, "utf8");
    const tamper = async (patch: (d: any) => void): Promise<number> => {
      const j = JSON.parse(orig);
      patch(j.devices.find((d: any) => d.deviceId === paired.deviceId));
      fs.writeFileSync(file, JSON.stringify(j));
      const tc = new Client(wsUrl, fp);
      const th = await tc.wait((m) => m.t === "hello");
      tc.ws.send(JSON.stringify({ t: "auth", id: "t", deviceId: paired.deviceId, sig: dev.authSig(th.nonce, fp, paired.deviceId) }));
      return Promise.race([tc.closed, sleep(5000).then(() => -1)]);
    };
    const otherNode = await tamper((d) => { d.nodeId = "nOTHERNODE"; });
    const legacy = await tamper((d) => { delete d.approvalPubkey; delete d.nodeId; });
    fs.writeFileSync(file, orig);
    await sleep(700); // let the devices watcher settle on the restored file
    if (otherNode !== 4401 || legacy !== 4403) fail(`node binding ${otherNode}, legacy ${legacy}`);
    ok("auth from another Tailscale node 4401, legacy device without approval key 4403 re-pair");
  }

  await client.req("unsubscribe", { sessionId: tab.sessionId });

  // group.delete only ungroups: our tab must survive, the group must be gone.
  await client.req("group.delete", { groupId: grp.groupId });
  const after = await client.req("snapshot");
  const ourTab = after.tabs.find((t: any) => t.id === tab.tabId);
  if (after.groups.some((x: any) => x.id === grp.groupId) || !ourTab || ourTab.groupId) fail("group.delete did not just ungroup");
  ok("group.delete ungrouped our tab without closing it");

  // Revocation: takes effect for the very next auth and the very next request, no poll window.
  const second = new Client(wsUrl, fp);
  const h2 = await second.wait((m) => m.t === "hello");
  await second.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(h2.nonce, fp, paired.deviceId) });
  const third = new Client(wsUrl, fp);
  const h3 = await third.wait((m) => m.t === "hello");
  if (!new DeviceRegistry().remove(paired.deviceId)) fail("could not revoke the test device");
  third.ws.send(JSON.stringify({ t: "auth", id: "a3", deviceId: paired.deviceId, sig: dev.authSig(h3.nonce, fp, paired.deviceId) }));
  second.ws.send(JSON.stringify({ t: "ping", id: "p2" }));
  const [c2, c3] = await Promise.race([Promise.all([second.closed, third.closed]), sleep(5000).then(() => [-1, -1])]);
  if (c3 !== 4401 || c2 !== 4403) fail(`revocation: re-auth closed ${c3}, live socket closed ${c2}`);
  if (new DeviceRegistry().get(paired.deviceId)) fail("revoked device came back");
  const c1 = await Promise.race([client.closed, sleep(3000).then(() => -1)]);
  if (c1 !== 4403) fail(`watcher did not drop the first socket (${c1})`);
  if (previewCheck) {
    const after = await httpGet(previewCheck.root, previewCheck.cookie);
    if (after.status !== 401) fail(`preview cookie still works after revocation (${after.status})`);
  }
  ok("revoked device: re-auth 4401 at once, live sockets 4403, preview cookie 401, devices.json stays clean");

  // Audit log: the security events are there, no secret is.
  const auditLog = fs.readFileSync(path.join(HOME, "logs", "audit.log"), "utf8");
  const events = new Set(auditLog.trim().split("\n").map((l) => JSON.parse(l).event));
  for (const e of ["pair.request", "pair.confirmed", "pair.failed", "auth.ok", "auth.failed", "upload", "preview.open", "approval", "approval.bad_signature", "device.revoked", "upgrade.refused"]) {
    if (!events.has(e)) fail(`audit.log has no ${e}`);
  }
  for (const secretish of [auth.sessionToken, secret2.toString("base64url"), q.get("s")!, previewCheck?.cookie.split("=")[1] ?? "nope"]) {
    if (secretish && auditLog.includes(secretish)) fail("audit.log contains a secret");
  }
  if ((fs.statSync(path.join(HOME, "logs", "audit.log")).mode & 0o777) !== 0o600) fail("audit.log is not 0600");
  ok(`audit.log has ${events.size} event types, no tokens, secrets or cookies, mode 0600`);
} catch (e) {
  exitCode = 1;
  console.error(`not ok - ${(e as Error).message}`);
} finally {
  await cleanup();
}
