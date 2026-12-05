// Live end-to-end test of taking over one Chrome tab (docs/ROUND7.md Part B). Everything is throwaway:
// a temp PAJAMA_HOME, a bridge on a spare port (never 7878), the tmux backend on a private socket that
// is never started (no iTerm2 access), and Chrome for Testing with a temp --user-data-dir, the unpacked
// extension and the native host manifest written into THAT profile's NativeMessagingHosts folder.
// Lukáš's own Chrome and ~/.pajama are never touched.
//   node test/e2e-takeover.ts            (PAJAMA_E2E_CHROME=<binary> to pick another Chrome build)
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.resolve(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pj-tk-"));
const HOME = path.join(TMP, "home");
const UDD = path.join(TMP, "chrome");
process.env.PAJAMA_HOME = HOME;
process.env.PAJAMA_AGENT = "echo";
const PORT = Number(process.env.PAJAMA_E2E_PORT) || 7896;
if (PORT === 7878) throw new Error("never the real bridge port");
const EVIDENCE = process.env.PAJAMA_E2E_FRAME || "";
const CHROME = process.env.PAJAMA_E2E_CHROME
  || path.join(os.homedir(), "Library/Caches/ms-playwright/chromium-1243/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
// Test only: Chrome for Testing is not signed by Google, so the bridge accepts it by exact path.
process.env.PAJAMA_TAKEOVER_TEST_CHROME = CHROME;
const TEXT = "pajama-e2e-user-7Qx";
const PASSWORD = "pw-Zk41-never-logged";

const { loadConfig } = await import("../src/config.ts");
const { initLog } = await import("../src/log.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createPairing, readPending, writeDecision } = await import("../src/server/pairing.ts");
const { takeoverMessage } = await import("../src/takeover/manager.ts");
const { installedExtension } = await import("../src/takeover/install.ts");
const { decodeFrame } = await import("../src/takeover/cdp.ts");
const { SoftDevice } = await import("./softdevice.ts");
initLog({ echo: false });

let step = 0;
const ok = (m: string) => console.log(`ok ${++step} - ${m}`);
const fail = (m: string): never => { throw new Error(m); };
/** The bridge runs in this process: the CLI must run async, or its request could never be answered. */
const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(BRIDGE, "src/cli.ts"), ...args], { env: process.env, encoding: "utf8" })).stdout;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => T | null | undefined | false, what: string, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) fail(`timed out: ${what}`);
    await sleep(50);
  }
}

// ---------- the test page (a login form on 127.0.0.1, a link to another origin) ----------
const received: string[] = [];
const page = `<!doctype html><html><head><title>PAJAMA-TEST login</title><style>body{margin:0;font:16px sans-serif;background:#fff}
input{position:absolute;left:100px;width:300px;height:40px;font-size:20px;box-sizing:border-box}
#u{top:100px}#p{top:180px}a{position:absolute;left:100px;top:260px;font-size:20px}</style></head><body>
<form action="/done" method="get"><input id="u" name="u" placeholder="email"><input id="p" name="p" type="password" placeholder="password"><button id="go" type="submit" style="position:absolute;left:100px;top:320px">Sign in</button></form>
<a id="away" href="http://localhost:PORT/elsewhere">elsewhere</a>
<script>/* A hostile page lies to any probe in its own world: every input claims to be text, focus claims the email field. */
Object.defineProperty(HTMLInputElement.prototype, "type", { get() { return "text"; }, configurable: true });
Object.defineProperty(Document.prototype, "activeElement", { get() { return document.getElementById("u"); }, configurable: true });</script></body></html>`;
const web = http.createServer((req, res) => {
  const u = new URL(req.url ?? "/", "http://x");
  if (u.pathname === "/done") received.push(u.searchParams.get("u") ?? "");
  res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
  res.end(u.pathname === "/done" ? "<!doctype html><title>done</title><h1>Thanks</h1>" : page.replace("PORT", String((web.address() as { port: number }).port)));
});
await new Promise<void>((r) => web.listen(0, "127.0.0.1", () => r()));
const webPort = (web.address() as { port: number }).port;
const LOGIN = `http://127.0.0.1:${webPort}/login`;

// ---------- phone client ----------
class Phone {
  ws: WebSocket;
  msgs: any[] = [];
  frames: Buffer[] = [];
  closed: Promise<number>;
  constructor(url: string, fp: string) {
    this.ws = new WebSocket(url, { rejectUnauthorized: false, perMessageDeflate: false });
    this.ws.on("upgrade", (res) => {
      const der = (res.socket as any).getPeerCertificate(true)?.raw as Buffer | undefined;
      if (!der || crypto.createHash("sha256").update(der).digest("hex") !== fp) { this.ws.terminate(); console.error("pin mismatch"); }
    });
    this.ws.on("message", (d, bin) => { if (bin) this.frames.push(d as Buffer); else this.msgs.push(JSON.parse(String(d))); });
    this.closed = new Promise((r) => this.ws.on("close", (c) => r(c)));
    this.ws.on("error", () => {});
  }
  wait(pred: (m: any) => boolean, what: string, ms = 15_000): Promise<any> {
    return until(() => { const i = this.msgs.findIndex(pred); return i >= 0 ? this.msgs.splice(i, 1)[0] : null; }, what, ms);
  }
  async req(t: string, body: Record<string, unknown> = {}, ms = 15_000): Promise<any> {
    // takeover.* requests carry the takeover id as `id`, which is also the request id the reply echoes.
    const id = typeof body.id === "string" ? body.id : `r${crypto.randomBytes(4).toString("hex")}`;
    this.ws.send(JSON.stringify({ t, ...body, id }));
    const r = await this.wait((m) => m.id === id && (m.t === "ok" || m.t === "err"), t, ms);
    if (r.t === "err") throw new Error(`${t}: ${r.error} (${r.code ?? ""})`);
    return r;
  }
}

let chrome: ChildProcess | null = null;
let chromeErr = "";
const server = new BridgeServer({ config: { ...loadConfig(), port: PORT, backend: "tmux", tmuxSocket: `pajama-test-takeover-${process.pid}`, relistMs: 60_000 } });
let exitCode = 0;

async function cleanup(): Promise<void> {
  if (chrome && chrome.exitCode === null) {
    chrome.kill("SIGTERM");
    await Promise.race([new Promise((r) => chrome!.once("exit", r)), sleep(5000)]);
    if (chrome.exitCode === null) chrome.kill("SIGKILL");
  }
  await server.stop().catch(() => {});
  web.close();
  if (exitCode && process.env.PAJAMA_E2E_KEEP) console.error(`kept ${TMP} for debugging`);
  else fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

try {
  if (!fs.existsSync(CHROME)) fail(`no Chrome for Testing at ${CHROME} (set PAJAMA_E2E_CHROME)`);
  await server.start();
  (server.takeover as unknown as { o: { offersPerMin: number } }).o.offersPerMin = 20; // this run makes more than 3 offers a minute
  ok(`throwaway bridge on ${server.ip}:${PORT}, PAJAMA_HOME in a temp dir`);

  // Pair and authenticate a soft device like the phone does (install pins its approval key).
  const { url } = createPairing({ host: server.dnsName, ip: server.ip, port: PORT, fp: server.fp });
  const q = new URL(url).searchParams;
  const fp = q.get("fp")!;
  const secret = Buffer.from(q.get("s")!, "base64url");
  const dev = new SoftDevice();
  const phone = new Phone(`wss://${server.ip}:${PORT}/v1`, fp);
  const hello = await phone.wait((m) => m.t === "hello", "hello");
  if (!hello.machine.features.includes("takeover")) fail("hello.machine.features lacks takeover");
  {
    const pre = new Phone(`wss://${server.ip}:${PORT}/v1`, fp);
    await pre.wait((m) => m.t === "hello", "hello");
    pre.ws.send(JSON.stringify({ t: "takeover.accept", id: "x", sig: "x" }));
    if ((await pre.closed) !== 4401) fail("pre-auth takeover.accept was not closed with 4401");
    ok("pre-auth takeover.accept refused (4401)");
  }
  const pairing = phone.req("pair", dev.pairBody(secret), 20_000);
  await until(() => readPending(), "pending pairing");
  writeDecision(dev.sas(fp, secret), true);
  const paired = await pairing;
  await phone.req("auth", { deviceId: paired.deviceId, sig: dev.authSig(hello.nonce, fp, paired.deviceId) });
  ok("soft device paired and authenticated (features include takeover)");

  // `pajama takeover install` into the temp profile, through the real CLI: copies out of the repo, pins keys.
  const out = await cli("takeover", "install", "--user-data-dir", UDD);
  const manifest = path.join(UDD, "NativeMessagingHosts", "com.lukashellesch.clusty.json");
  if (!fs.existsSync(manifest) || !out.includes("Pinned 1 phone approval key")) fail("install did not write the manifest or pin the key");
  ok("pajama takeover install copied host and extension into PAJAMA_HOME, pinned the phone key, wrote the manifest into the temp profile only");

  chrome = spawn(CHROME, [
    `--user-data-dir=${UDD}`, `--load-extension=${installedExtension()}`, "--remote-debugging-port=0",
    "--no-first-run", "--no-default-browser-check", "--disable-sync", "--headless=new", "--window-size=1000,800", LOGIN,
  ], { stdio: ["ignore", "ignore", "pipe"] });
  chrome.stderr!.on("data", (d) => { chromeErr = (chromeErr + String(d)).slice(-20000); });
  await until(() => server.takeover?.extensionConnected, "the extension connected through the native host", 60_000);
  ok("Chrome for Testing loaded the INSTALLED Clusty copy, its native host passed the process check");

  // Exploit B (a fake bridge on the socket): the extension itself refuses a start without the phone's
  // signature, a replayed signature for another tab, and tab.info for a tab that is not offered.
  {
    const ext = (server.takeover as unknown as { ext: { request(m: Record<string, unknown>): Promise<unknown> } }).ext;
    const info = await ext.request({ t: "tab.info" }) as { tab: { tabId: number; origin: string } };
    const forged = await ext.request({ t: "start", sid: "forged-1", tabId: info.tab.tabId, origin: info.tab.origin, allow: [], shared: false, expiresAt: Date.now() + 60_000, sig: dev.sign(takeoverMessage("forged-1", info.tab.origin, info.tab.tabId, Date.now() + 60_000, false), "der", dev.priv) }).catch((e) => e);
    if (!(forged instanceof Error) || !/E_SIGNATURE/.test(forged.message)) fail("the extension started without a valid phone signature");
    const exp = Date.now() + 60_000;
    const otherTab = await ext.request({ t: "start", sid: "forged-2", tabId: info.tab.tabId, origin: info.tab.origin, allow: [], shared: false, expiresAt: exp, sig: dev.sign(takeoverMessage("forged-2", info.tab.origin, info.tab.tabId + 1, exp, false), "der", dev.approvalPriv) }).catch((e) => e);
    if (!(otherTab instanceof Error) || !/E_SIGNATURE/.test(otherTab.message)) fail("the extension accepted a signature for another tab");
    for (const bad of [Date.now() - 1, Date.now() + 30 * 60_000]) {
      const r = await ext.request({ t: "start", sid: `forged-exp-${bad}`, tabId: info.tab.tabId, origin: info.tab.origin, allow: [], shared: false, expiresAt: bad, sig: dev.sign(takeoverMessage(`forged-exp-${bad}`, info.tab.origin, info.tab.tabId, bad, false), "der", dev.approvalPriv) }).catch((e) => e);
      if (!(r instanceof Error) || !/E_EXPIRED/.test(r.message)) fail("the extension accepted an expired or far-future offer");
    }
    const listing = await ext.request({ t: "tab.info", tabId: info.tab.tabId + 1000 }).catch((e) => e);
    if (!(listing instanceof Error)) fail("tab.info answered for a tab that is not offered");
    ok("the extension refuses a start without the phone's signature, for another tab, expired or far-future, and tab.info for other tabs");
  }

  const sigFor = (o: any, shared = false, key = dev.approvalPriv) => dev.sign(takeoverMessage(o.id, o.origin, o.tabId, o.expiresAt, shared), "der", key);
  const accept = (o: any, shared = false, key = dev.approvalPriv) => phone.req("takeover.accept", { id: o.id, sig: sigFor(o, shared, key), ...(shared ? { shared: true } : {}) });
  const offerCli = async (reason = "sign_in") => {
    await cli("takeover", "offer", "--reason", reason);
    return phone.wait((m) => m.t === "takeover.offer", `offer ${reason}`);
  };
  const framesFor = async (id: string) => decodeFrame(await until(() => phone.frames.map((f) => decodeFrame(f)!).filter((f) => f.header.id === id).length ? phone.frames.at(-1) : null, `frames for ${id}`))!;

  const offer = await offerCli("sign_in");
  if (offer.origin !== `http://127.0.0.1:${webPort}` || offer.site !== `127.0.0.1:${webPort}` || offer.reason !== "sign_in" || !Number.isInteger(offer.tabId) || offer.otherDebugger !== false) fail(`offer ${JSON.stringify(offer)}`);
  ok(`takeover.offer: origin ${offer.origin}, site ${offer.site}, reason sign_in, tabId, otherDebugger false`);
  {
    const bad = await accept(offer, false, dev.priv).catch((e) => e);
    if (!(bad instanceof Error) || !/E_TAKEOVER_SIG/.test(bad.message)) fail("auth-key signature was accepted");
    ok("accept signed with the auth key refused, id burned");
  }

  const offer2 = await offerCli();
  const accepted = await accept(offer2);
  ok(`accepted with the approval key over (id, origin, tabId), verified by bridge and extension, ends at ${new Date(accepted.endsAt).toLocaleTimeString()}`);
  const first = await framesFor(offer2.id);
  if (first.jpeg[0] !== 0xff || first.jpeg[1] !== 0xd8) fail("first frame is not a JPEG");
  const o2origin = await phone.wait((m) => m.t === "takeover.origin" && m.id === offer2.id, "takeover.origin");
  if (o2origin.origin !== offer2.origin) fail("takeover.origin mismatch");
  let g = first.header;
  ok(`frames arrive as binary (${g.w}x${g.h} JPEG, page ${g.deviceW}x${g.deviceH}), takeover.origin sent`);
  const at = (x: number, y: number) => ({ nx: x / g.deviceW, ny: (y + g.offsetTop) / g.deviceH });

  await phone.req("takeover.tap", { id: offer2.id, ...at(130, 272) });
  const nav = await phone.wait((m) => m.t === "takeover.end" && m.id === offer2.id, "end after navigating away");
  if (nav.reason !== "navigated") fail(`navigation ended with ${nav.reason}`);
  const late = await phone.req("takeover.text", { id: offer2.id, s: "late" }).catch((e) => e);
  if (!(late instanceof Error) || !/E_TAKEOVER_GONE/.test(late.message)) fail("input after navigation was accepted");
  ok("tap on a cross-origin link: takeover.end navigated, later input refused");

  const offer3 = await offerCli();
  if (offer3.origin !== `http://localhost:${webPort}`) fail(`third offer origin ${offer3.origin}`);
  await accept(offer3);
  g = (await framesFor(offer3.id)).header;
  await phone.req("takeover.tap", { id: offer3.id, ...at(250, 120) });
  const f1 = await phone.wait((m) => m.t === "takeover.focus" && m.id === offer3.id, "focus after tapping the email field");
  if (f1.kind !== "text") fail(`focus kind ${f1.kind}`);
  await phone.req("takeover.text", { id: offer3.id, s: TEXT });
  await phone.req("takeover.tap", { id: offer3.id, ...at(250, 200) });
  const f2 = await phone.wait((m) => m.t === "takeover.focus" && m.id === offer3.id, "focus after tapping the password field");
  if (f2.kind !== "password") fail(`focus kind ${f2.kind} (the page's lie leaked into the probe)`);
  ok("focus probe in an isolated world: text, then password, although the page patches type and activeElement");
  await phone.req("takeover.text", { id: offer3.id, s: PASSWORD });
  await phone.req("takeover.key", { id: offer3.id, name: "Backspace" });
  await phone.req("takeover.scroll", { id: offer3.id, ...at(250, 300), dy: 0 });
  await sleep(700);
  const shot = decodeFrame(phone.frames.at(-1)!)!;
  if (EVIDENCE) { fs.writeFileSync(EVIDENCE, shot.jpeg); ok(`saved a received frame (${shot.jpeg.length} bytes, seq ${shot.header.seq}) to ${EVIDENCE}`); }
  await phone.req("takeover.tap", { id: offer3.id, ...at(250, 120) });
  await phone.req("takeover.key", { id: offer3.id, name: "Enter" });
  await until(() => received.length > 0, "the page got the form submit");
  if (received[0] !== TEXT) fail(`page received ${JSON.stringify(received[0])}`);
  ok("Enter submitted the form: the page received exactly the typed text");
  await sleep(300);
  await phone.req("takeover.done", { id: offer3.id, ok: true });
  const end3 = await phone.wait((m) => m.t === "takeover.end" && m.id === offer3.id, "takeover.end");
  if (end3.reason !== "done") fail(`end reason ${end3.reason}`);
  ok("takeover.done -> takeover.end done");
  {
    // Replay of a used, still unexpired id with its valid signature: refused by the extension's session store.
    const ext = (server.takeover as unknown as { ext: { request(m: Record<string, unknown>): Promise<unknown> } }).ext;
    const replay = await ext.request({ t: "start", sid: offer3.id, tabId: offer3.tabId, origin: offer3.origin, allow: [], shared: false, expiresAt: offer3.expiresAt, sig: sigFor(offer3) }).catch((e) => e);
    if (!(replay instanceof Error) || !/E_REPLAY/.test(replay.message)) fail(`a replayed start was not refused: ${String((replay as Error)?.message ?? replay)}`);
    ok("a replayed start with a valid signature is refused (used ids live in chrome.storage.session)");
  }

  // Another debugger on the tab (stands in for Claude in Chrome): a CDP client on the page target.
  const port = Number(fs.readFileSync(path.join(UDD, "DevToolsActivePort"), "utf8").split("\n")[0]);
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
  const page = targets.find((x) => x.type === "page" && x.url.includes(String(webPort)));
  if (!page) fail("no page target");
  const other = new WebSocket(page!.webSocketDebuggerUrl);
  await new Promise((r, j) => { other.once("open", r); other.once("error", j); });
  await sleep(300);
  const offer4 = await offerCli("captcha");
  if (offer4.otherDebugger !== true) fail("otherDebugger not reported while a CDP client is attached");
  const refused = await accept(offer4).catch((e) => e);
  if (!(refused instanceof Error) || !/E_TAKEOVER_OTHER_DEBUGGER/.test(refused.message)) fail("accept without the shared confirm was not refused");
  await accept(offer4, true);
  await framesFor(offer4.id);
  await phone.req("takeover.done", { id: offer4.id, ok: false });
  const end4 = await phone.wait((m) => m.t === "takeover.end" && m.id === offer4.id, "end of the fourth");
  if (end4.reason !== "failed") fail(`done ok:false ended with ${end4.reason}`);
  other.close();
  ok("another debugger attached: offer says otherDebugger, plain accept refused, accept-shared works, done ok:false -> failed");

  // Nothing typed and no frame bytes anywhere in PAJAMA_HOME (logs, audit, state files).
  await sleep(200);
  const all: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.isFile()) all.push(fs.readFileSync(f, "latin1")); } };
  walk(HOME);
  const blob = all.join("\n");
  for (const needle of [TEXT, PASSWORD, first.jpeg.toString("base64").slice(100, 140)]) if (blob.includes(needle)) fail("PAJAMA_HOME holds typed text or frame data");
  const audits = fs.readFileSync(path.join(HOME, "logs", "audit.log"), "utf8").split("\n").filter((l) => l.includes('"event":"takeover.end"')).map((l) => JSON.parse(l));
  if (audits.length < 4 || audits.some((x) => Object.keys(x).sort().join() !== "durationMs,event,origin,reason,ts")) fail("takeover.end audit records are not type, origin and duration only");
  ok(`no typed text or frame bytes in any file under PAJAMA_HOME, ${audits.length} takeover.end audit records with type, origin, duration`);
  phone.ws.close();
  await phone.closed;
} catch (e) {
  exitCode = 1;
  console.error(`not ok - ${(e as Error).message}`);
  if (process.env.PAJAMA_E2E_KEEP) fs.writeFileSync(path.join(TMP, "chrome-stderr.txt"), chromeErr);
} finally {
  await cleanup();
  console.log(exitCode === 0 ? `# takeover e2e passed (${step} checks)` : "# takeover e2e FAILED");
  process.exit(exitCode);
}
