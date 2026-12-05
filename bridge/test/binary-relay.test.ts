// Gate for the compiled binary (scripts/build-binary.mjs): `clusty serve` from CLUSTY_TEST_BIN, relay
// only (Tailscale switched off by config, so nothing listens on the network), against the in-process
// relay (fakerelay.ts) and a fake phone built from relay/client. Pairing with the SAS decision written
// like `clusty pair` does, v2 auth, a snapshot and a ping. Skipped without CLUSTY_TEST_BIN.
//   CLUSTY_TEST_BIN=../dist/clusty-<v>-darwin-arm64 node --test test/binary-relay.test.ts
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";

const BIN = process.env.CLUSTY_TEST_BIN;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clusty-bin-relay-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const { paths } = await import("../src/config.ts");
const { createRelayPairing, readPending, readRelayStatus, writeDecision } = await import("../src/server/pairing.ts");
const { DeviceRegistry } = await import("../src/server/devices.ts");
const { loadStaticKey } = await import("../src/server/relay.ts");
const { SoftDevice } = await import("./softdevice.ts");
const { startFakeRelay } = await import("./fakerelay.ts");
const C = await import("../../relay/client/src/index.ts");

type Msg = Record<string, any>;

async function until<T>(f: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

test("compiled clusty serve: relay pairing, v2 auth, snapshot, ping", { skip: !BIN && "set CLUSTY_TEST_BIN to a compiled clusty" }, async (t) => {
  const relay = await startFakeRelay();
  t.after(() => relay.close());
  fs.mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  // Relay only: a Tailscale binary that does not exist turns direct mode off, nothing binds a network port.
  fs.writeFileSync(path.join(paths.home, "config.json"), JSON.stringify({ relay: { url: relay.url }, tailscaleBin: path.join(root, "no-tailscale") }), { mode: 0o600 });
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  let out = "";
  const srv = spawn(BIN!, ["serve"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PAJAMA_HOME: paths.home, PAJAMA_BACKEND: "pty", PAJAMA_PORT: "17990" }, stdio: ["ignore", "pipe", "pipe"] });
  srv.stdout.on("data", (d) => { out += d; });
  srv.stderr.on("data", (d) => { out += d; });
  const exited = new Promise<number | null>((r) => srv.on("exit", (code) => r(code)));
  t.after(() => { if (srv.exitCode === null) srv.kill("SIGKILL"); });
  await until(() => /relay|direct mode off/.test(out) || srv.exitCode !== null, "serve started");
  assert.equal(srv.exitCode, null, `serve exited early:\n${out}`);

  // What `clusty pair` does: the pairing file, then the running server claims the room.
  const p = createRelayPairing(relay.url);
  await until(() => readRelayStatus(p.pid)?.state === "ready" || readRelayStatus(p.pid)?.state === "error", "pairing room", 15_000);
  assert.equal(readRelayStatus(p.pid)?.state, "ready", out);
  const rs = loadStaticKey().publicKey;
  const qr = C.parsePairUrl(C.buildPairUrl({ relay: relay.url, rs, pid: p.pid, s: p.s, exp: p.exp }));
  const room = C.roomId(qr.rs, qr.pid);
  const dev = new SoftDevice();
  const phoneStatic = C.generateKeyPair();
  const roomSecret = C.randomBytes(32);
  const inputs = { name: "CLUSTY-BIN-TEST phone", pubkey: dev.pubX963, approvalPubkey: dev.approvalPubX963, watchApprovalPubkey: dev.watchPubX963, roomSecret };

  const inbox: Msg[] = [];
  let h: Uint8Array | null = null;
  const ws = new WebSocket(`${relay.url}/v2/connect`, { headers: { "x-clusty-room": C.toHex(room), "x-clusty-role": "phone" } });
  const link = new C.RelayLink({ send: (d) => ws.send(d), close: (c, r) => ws.close(c, r) }, { role: "phone", room, key: C.pairAdmitKey(qr.s, room) });
  const sess = new C.PhoneSession(link, { rs: qr.rs, pid: qr.pid, s: phoneStatic, payload3: () => C.buildPairPayload(qr, phoneStatic.publicKey, inputs) });
  sess.onMessage = (m) => inbox.push(m as Msg);
  sess.onSecure = (tr) => { h = tr.handshakeHash; };
  ws.on("message", (d, bin) => link.feed(bin ? new Uint8Array(d as Buffer) : String(d)));
  ws.on("close", (code, reason) => link.closed(code, String(reason)));
  ws.on("error", () => {});
  await link.ready;
  await sess.begin();
  const next = async (pred: (m: Msg) => boolean, what: string) => {
    const m = await until(() => inbox.find(pred), what);
    inbox.splice(inbox.indexOf(m), 1);
    return m;
  };

  await until(() => h, "handshake");
  const pending = await until(() => readPending(), "pending pairing on the Mac");
  assert.equal(pending.sas, C.sas(h!), "the binary computes the same SAS as the phone");
  writeDecision(pending.sas, true);
  const ok = await next((m) => m.t === "ok" && typeof m.deviceId === "string", "pairing ok");
  const hello = await next((m) => m.t === "hello", "hello");
  assert.equal(hello.machine.transport, "relay");
  assert.ok(new DeviceRegistry().get(ok.deviceId), "device stored by the binary");

  sess.sendJson({ t: "auth", id: "a1", deviceId: ok.deviceId, sig: dev.sign(C.authMessageV2(hello.nonce, h!, ok.deviceId)) });
  const auth = await next((m) => m.id === "a1", "auth reply");
  assert.equal(auth.t, "ok");
  sess.sendJson({ t: "snapshot", id: "s1" });
  const snap = await next((m) => m.id === "s1", "snapshot reply");
  assert.equal(snap.t, "ok");
  assert.ok(Array.isArray(snap.tabs));
  sess.sendJson({ t: "ping", id: "p1" });
  assert.equal((await next((m) => m.id === "p1", "ping reply")).t, "ok");
  ws.close(1000);

  srv.kill("SIGINT");
  assert.equal(await exited, 0, out);
  assert.match(out, /shutting down/);
});
