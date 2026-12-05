// Soak test: a real `pajama serve` process (src/cli.ts serve) on port 7878 with a throwaway PAJAMA_HOME,
// one soft device paired (SAS answered like `pajama pair` would), subscribed to a PAJAMA-TEST tab that
// prints a line every 200 ms. Samples server RSS, frame rate and reconnects. Touches only its own tab.
// usage: node scripts/soak.ts [minutes=30]
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const MINUTES = Number(process.argv[2]) || 30;
const PORT = Number(process.env.PAJAMA_SOAK_PORT) || 7878;
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-soak-"));
process.env.PAJAMA_HOME = HOME;
const HERE = path.dirname(fileURLToPath(import.meta.url));

const { createPairing, readPending, writeDecision } = await import("../src/server/pairing.ts");
const { tailscaleSelf } = await import("../src/server/tailscale.ts");
const { ensureCert } = await import("../src/server/tls.ts");
const { loadConfig } = await import("../src/config.ts");
const { SoftDevice } = await import("../test/softdevice.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

const cfg = loadConfig();
const self = await tailscaleSelf(cfg.tailscaleBin);
const fp = ensureCert(self.dnsName, self.ip).fp; // same cert the server will load from HOME
const server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HERE, "../src/cli.ts"), "serve"], {
  env: { ...process.env, PAJAMA_HOME: HOME, PAJAMA_PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"],
});
let serverOut = "";
server.stdout!.on("data", (d) => { serverOut += d; });
server.stderr!.on("data", (d) => { serverOut += d; });
const rss = (): number => {
  try { return Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(server.pid)], { encoding: "utf8" }).trim()) / 1024; } catch { return NaN; }
};

const dev = new SoftDevice();
const wsUrl = `wss://${self.ip}:${PORT}/v1`;
let deviceId = "";
let tabId = "";
let sessionId = "";
let frames = 0;
let reconnects = 0;
let ws: WebSocket | null = null;
let stopping = false;
let n = 0;
const waiters = new Map<string, (m: any) => void>();

function open(): Promise<{ ws: WebSocket; hello: any }> {
  return new Promise((resolve, reject) => {
    const w = new WebSocket(wsUrl, { rejectUnauthorized: false, perMessageDeflate: false });
    w.on("upgrade", (res) => {
      const der = (res.socket as any).getPeerCertificate(true)?.raw as Buffer | undefined;
      if (!der || crypto.createHash("sha256").update(der).digest("hex") !== fp) { w.terminate(); reject(new Error("pin mismatch")); }
    });
    w.on("error", reject);
    w.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.t === "hello") return resolve({ ws: w, hello: m });
      if (m.t === "frame" && m.sessionId === sessionId) frames++;
      if (m.id && waiters.has(m.id)) { waiters.get(m.id)!(m); waiters.delete(m.id); }
    });
  });
}
function req(w: WebSocket, t: string, body: Record<string, unknown> = {}, ms = 75_000): Promise<any> {
  const id = `s${++n}`;
  w.send(JSON.stringify({ t, id, ...body }));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`timeout ${t}`)); }, ms);
    waiters.set(id, (m) => { clearTimeout(timer); m.t === "err" ? reject(new Error(`${t}: ${m.error}`)) : resolve(m); });
  });
}

async function connect(): Promise<void> {
  const { ws: w, hello } = await open();
  await req(w, "auth", { deviceId, sig: dev.authSig(hello.nonce, fp, deviceId) });
  if (sessionId) await req(w, "subscribe", { sessionId });
  ws = w;
  w.on("close", (code) => {
    if (stopping) return;
    reconnects++;
    log(`socket closed (${code}), reconnecting`);
    void (async () => { for (;;) { try { await sleep(1000); await connect(); return; } catch (e) { log(`reconnect failed: ${(e as Error).message}`); } } })();
  });
}

async function cleanup(code: number): Promise<never> {
  stopping = true;
  try {
    if (tabId && ws && ws.readyState === WebSocket.OPEN) await req(ws, "tab.close", { tabId }, 30_000);
    else if (tabId) log(`WARNING: could not close PAJAMA-TEST tab ${tabId}`);
  } catch (e) { log(`WARNING: tab.close failed: ${(e as Error).message}`); }
  ws?.close();
  server.kill("SIGTERM");
  await sleep(500);
  fs.rmSync(HOME, { recursive: true, force: true });
  process.exit(code);
}
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => void cleanup(130));

try {
  for (let i = 0; i < 120 && !/bridge listening/.test(serverOut); i++) await sleep(500);
  if (!/bridge listening/.test(serverOut)) throw new Error(`server did not start: ${serverOut.slice(-300)}`);
  for (let i = 0; i < 60 && !/iterm2 connected/.test(serverOut); i++) await sleep(500);
  log(`serve pid ${server.pid} up on ${self.ip}:${PORT}`);

  const { url } = createPairing({ host: self.dnsName, ip: self.ip, port: PORT, fp });
  const secret = Buffer.from(new URL(url).searchParams.get("s")!, "base64url");
  const first = await open();
  const pairing = req(first.ws, "pair", dev.pairBody(secret, "PAJAMA-TEST soak"));
  for (let i = 0; i < 100 && !readPending(); i++) await sleep(100);
  const p = readPending();
  if (!p || p.sas !== dev.sas(fp, secret)) throw new Error("SAS mismatch");
  writeDecision(p.sas, true);
  deviceId = (await pairing).deviceId;
  await req(first.ws, "auth", { deviceId, sig: dev.authSig(first.hello.nonce, fp, deviceId) });
  ws = first.ws;
  const tab = await req(ws, "tab.create", { command: "while true; do date +%T.%N; sleep 0.2; done" });
  tabId = tab.tabId;
  sessionId = tab.sessionId;
  await req(ws, "group.create", { name: "PAJAMA-TEST", color: "#7f5af0", tabIds: [tabId] });
  first.ws.close(); // reconnect through the normal path so close handling is attached
  await sleep(500);
  reconnects = 0;
  await connect();
  log(`paired ${deviceId.slice(0, 8)}, tab ${tabId} subscribed, soaking ${MINUTES} min`);

  const samples: { t: number; rss: number; fps: number }[] = [];
  const t0 = Date.now();
  let lastFrames = frames;
  let lastT = t0;
  while (Date.now() - t0 < MINUTES * 60_000) {
    await sleep(30_000);
    const now = Date.now();
    const fps = (frames - lastFrames) / ((now - lastT) / 1000);
    lastFrames = frames;
    lastT = now;
    const s = { t: Math.round((now - t0) / 1000), rss: rss(), fps };
    samples.push(s);
    log(`t=${s.t}s rss=${s.rss.toFixed(1)} MB fps=${fps.toFixed(1)} reconnects=${reconnects}`);
    if (ws?.readyState === WebSocket.OPEN) await req(ws, "ping", {}, 30_000).catch((e) => log(`ping failed: ${e.message}`));
  }
  const fpsVals = samples.map((s) => s.fps).sort((a, b) => a - b);
  const firstRss = samples.slice(0, 4).reduce((a, s) => a + s.rss, 0) / Math.min(4, samples.length);
  const lastRss = samples.slice(-4).reduce((a, s) => a + s.rss, 0) / Math.min(4, samples.length);
  console.log(`# soak ${MINUTES} min: rss first-2min avg ${firstRss.toFixed(1)} MB, last-2min avg ${lastRss.toFixed(1)} MB, max ${Math.max(...samples.map((s) => s.rss)).toFixed(1)} MB`);
  console.log(`# frames ${frames}, fps median ${fpsVals[Math.floor(fpsVals.length / 2)]?.toFixed(1)}, min ${fpsVals[0]?.toFixed(1)}, max ${fpsVals.at(-1)?.toFixed(1)}, reconnects ${reconnects}`);
  await cleanup(0);
} catch (e) {
  console.error(`soak failed: ${(e as Error).message}`);
  await cleanup(1);
}
