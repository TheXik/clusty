// Relay mode unit tests: config, the static key file, v2 pairing files, push sealing and routing,
// channel framing rules, and the room's reconnect policy against the in-process relay.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-relay-unit-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");

const { DEFAULT_RELAY_URL, parseRelay, paths, relayWsUrl } = await import("../src/config.ts");
const { activePairing, activeRelayPairing, createPairing, createRelayPairing, readRelayStatus, writeRelayStatus } = await import("../src/server/pairing.ts");
const { ensureMachineId, loadStaticKey, RelayChannel, RelayHub, relayPushRequest, RELAY_MAX_MSG } = await import("../src/server/relay.ts");
const { PushManager } = await import("../src/server/push.ts");
const { DeviceRegistry } = await import("../src/server/devices.ts");
const { SoftDevice } = await import("./softdevice.ts");
const { startFakeRelay } = await import("./fakerelay.ts");
const C = await import("../../relay/client/src/index.ts");

test("relay config: on by default (hosted relay), off only by opt-out, https becomes wss, ws only for localhost", () => {
  const hosted = { url: "wss://relay.clusty.lukashellesch.com" };
  assert.deepEqual(parseRelay(undefined), hosted, "no relay key: on, hosted relay");
  assert.deepEqual(parseRelay(null), hosted);
  assert.deepEqual(parseRelay(true), hosted);
  assert.deepEqual(parseRelay({}), hosted, "an empty block: on, hosted relay");
  assert.equal(parseRelay(false), null);
  assert.equal(parseRelay({ enabled: false }), null, "the opt-out");
  assert.equal(parseRelay({ enabled: false, url: "wss://r.example" }), null);
  for (const notTrue of ["false", "true", 0, 1, null]) assert.equal(parseRelay({ enabled: notTrue }), null, `enabled: ${JSON.stringify(notTrue)} is not a real true`);
  for (const junk of ["wss://r.example", 1, ["wss://r.example"]]) assert.equal(parseRelay(junk), null, `relay: ${JSON.stringify(junk)}`);
  assert.equal(parseRelay({ url: 7 }), null, "a url that is not a string never falls back to the hosted relay");
  assert.deepEqual(parseRelay({ enabled: true }), hosted);
  assert.equal(DEFAULT_RELAY_URL, "https://relay.clusty.lukashellesch.com");
  assert.deepEqual(parseRelay({ url: "https://r.example" }), { url: "wss://r.example" });
  assert.deepEqual(parseRelay({ url: "wss://r.example:8443/" }), { url: "wss://r.example:8443" });
  assert.deepEqual(parseRelay({ url: "ws://127.0.0.1:8787" }), { url: "ws://127.0.0.1:8787" });
  assert.deepEqual(parseRelay({ url: "http://localhost:8787" }), { url: "ws://localhost:8787" });
  for (const bad of ["ws://r.example", "http://r.example", "wss://u:p@r.example", "wss://r.example/x", "wss://r.example?a=1", "wss://r.example#f", "ftp://r.example", "nope"]) {
    assert.equal(relayWsUrl(bad), null, bad);
    assert.equal(parseRelay({ url: bad }), null, bad);
  }
});

test("the bridge static key is created once, 0600, reused, tightened, and never replaced when corrupt", () => {
  const file = path.join(root, "k1", "relay-static.key");
  const a = loadStaticKey(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(file).size, 32);
  const b = loadStaticKey(file);
  assert.deepEqual(b.publicKey, a.publicKey);
  assert.deepEqual(C.keyPairFromSecret(new Uint8Array(fs.readFileSync(file))).publicKey, a.publicKey);
  fs.chmodSync(file, 0o644);
  loadStaticKey(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const bad = path.join(root, "k1", "bad.key");
  fs.writeFileSync(bad, "short", { mode: 0o600 });
  assert.throws(() => loadStaticKey(bad), /not a 32-byte key/);
  assert.equal(fs.readFileSync(bad, "utf8"), "short");
  // The default location is PAJAMA_HOME.
  loadStaticKey();
  assert.equal(path.dirname(paths.relayKey), paths.home);
  assert.equal(fs.statSync(paths.relayKey).mode & 0o777, 0o600);
});

test("machine id is fixed once and never follows a later source change", () => {
  const file = path.join(root, "mid", "machine-id");
  assert.equal(ensureMachineId(() => "ABCDEF0123456789ffff", file), "abcdef0123456789");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(ensureMachineId(() => "1111111111111111", file), "abcdef0123456789", "a cert appearing later does not change it");
  assert.throws(() => ensureMachineId(() => "zz", path.join(root, "mid", "other")));
});

test("v2 pairing file: v1 never reads it, v2 reads pid, s and exp, expired files go", () => {
  const p = createRelayPairing("wss://r.example");
  assert.equal(fs.statSync(paths.pairing).mode & 0o777, 0o600);
  assert.equal(activePairing(), null, "a v1 pair message can never use a v2 secret");
  const r = activeRelayPairing()!;
  assert.equal(r.url, "wss://r.example");
  assert.deepEqual(r.pid, p.pid);
  assert.deepEqual(r.s, p.s);
  assert.equal(r.pid.length, 16);
  assert.equal(r.s.length, 32);
  assert.ok(r.exp - Math.floor(Date.now() / 1000) <= 300);
  assert.equal(activeRelayPairing(paths.pairing, r.exp + 1), null);
  assert.equal(fs.existsSync(paths.pairing), false);
  createPairing({ host: "h", ip: "100.64.0.1", port: 7878, fp: "ab".repeat(32) });
  assert.equal(activeRelayPairing(), null, "v2 never reads a v1 pairing");
  assert.ok(activePairing());
  writeRelayStatus(p.pid, "ready");
  assert.deepEqual(readRelayStatus(p.pid), { state: "ready" });
  assert.equal(readRelayStatus(Buffer.from(C.randomBytes(16))), null, "a status for another pid is ignored");
  assert.ok(!fs.readFileSync(paths.pairingRelay, "utf8").includes(C.toB64url(p.s)));
});

test("relay push requests: sealed for the phone, collapse ids from the collapse key, size cap", () => {
  // Spec section 12 inputs.
  const rs = C.keyPairFromSecret(new Uint8Array(32).fill(0x11)).publicKey;
  const room = C.roomId(rs, new Uint8Array(16).fill(0x33));
  const keys = C.roomKeys(new Uint8Array(32).fill(0x55), room);
  const req = relayPushRequest(room, keys.pushEncKey, keys.collapseKey, { title: "A task finished", body: "Tab 2", ids: { sessionId: "s1" } }, "done:session-1");
  assert.equal(req.collapseId, "BwnpkIjTECj8yAnui3szoA", "spec vector");
  assert.ok(req.ct.length >= 40 && req.ct.length <= 3072 && /^[A-Za-z0-9_-]+$/.test(req.ct));
  assert.deepEqual(C.openPush(keys.pushEncKey, room, req.ct), { title: "A task finished", body: "Tab 2", ids: { sessionId: "s1" } });
  assert.equal(relayPushRequest(room, keys.pushEncKey, keys.collapseKey, { title: "t", body: "b" }).collapseId, undefined);
  assert.throws(() => relayPushRequest(room, keys.pushEncKey, keys.collapseKey, { title: "t", body: "x".repeat(2300) }), /too large/);
});

test("PushManager: a relay device gets alerts only through its room, with the v1 wording and limits", () => {
  const sent: { id: string; title: string; body: string; ids?: Record<string, string>; category?: string; collapse?: string; event: string }[] = [];
  const file = path.join(root, "push-tokens.json");
  const pm = new PushManager(null, file);
  pm.setMachine({ id: "m1", name: "Mac" });
  pm.register("relay-dev", "alert", "a".repeat(64)); // an old v1 token must not cause a second, direct alert
  pm.setRelay({ devices: () => ["relay-dev"], send: (id, c, collapse, event) => sent.push({ id, ...c, collapse, event }) });
  pm.alert("waiting:s1", "A terminal needs you", "Tab 1 on Mac", undefined, { sessionId: "s1", tabId: "t1" }, "CLAUDE_PROMPT");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    id: "relay-dev", title: "A terminal needs you", body: "Tab 1 on Mac", ids: { sessionId: "s1", tabId: "t1", machineId: "m1", machineName: "Mac" },
    category: "CLAUDE_PROMPT", thread: "pajama", collapse: undefined, event: "waiting",
  });
  pm.alert("waiting:s1", "A terminal needs you", "Tab 1 on Mac");
  assert.equal(sent.length, 1, "the same key at most once per 60 s");
  for (let i = 0; i < 10; i++) pm.alert(`done:s${i}`, "A task finished", "Tab 1", "pajama-done");
  assert.equal(sent.length, 6, "6 alerts per device per minute");
  assert.equal(sent[1].collapse, "pajama-done");
  pm.alert("server:x", "Server alert", "Disk", undefined, undefined, undefined, { quiet: true, thread: "server" });
  pm.stop();
});

test("relay devices are stored with their relay fields and no Tailscale node", () => {
  const file = path.join(root, "devices.json");
  const reg = new DeviceRegistry(file);
  const sd = new SoftDevice();
  const relay = { url: "wss://r.example", roomId: "ab".repeat(32), pid: C.toB64url(C.randomBytes(16)), noiseStatic: "n", phoneVerifier: "v", pushEncKey: "p", collapseKey: "c" };
  const d = reg.add({ name: "phone", ...sd.keys, relay });
  assert.deepEqual(d.relay, relay);
  assert.ok(!("nodeId" in d) && !("node" in d));
  const direct = reg.add({ name: "old", ...sd.keys, node: "iphone", nodeId: "nX" });
  assert.equal(direct.nodeId, "nX");
  assert.equal(direct.relay, undefined);
});

/** A responder RelayChannel on a stub room, and the initiator's transport to feed it. */
function channelPair() {
  const bs = C.generateKeyPair();
  const pid = C.randomBytes(16);
  const init = new C.XKHandshake({ initiator: true, prologue: C.clustyPrologue(pid), s: C.generateKeyPair(), rs: bs.publicKey });
  const resp = new C.XKHandshake({ initiator: false, prologue: C.clustyPrologue(pid), s: bs });
  resp.readMessage(init.writeMessage());
  init.readMessage(resp.writeMessage());
  resp.readMessage(init.writeMessage());
  const phone = new C.NoiseTransport(init.finish());
  const room = { forget() {}, sendData() {}, buffered: 0, op: async () => ({ t: "ok" }), spec: {} };
  const ch = new RelayChannel(room as never, 7, new C.NoiseTransport(resp.finish()), new Uint8Array(0));
  return { phone, ch };
}

test("relay channel: v1 JSON passes, oversize, invalid JSON, invalid UTF-8 and unknown frame types are fatal", () => {
  const { phone, ch } = channelPair();
  const got: string[] = [];
  ch.onText = (t) => got.push(t);
  for (const c of phone.encodeJson(JSON.stringify({ t: "ping", id: "1" }))) ch.feed(c);
  assert.deepEqual(got, ['{"t":"ping","id":"1"}']);
  const big = JSON.stringify({ t: "stt", audio: "A".repeat(RELAY_MAX_MSG) });
  const chunks = phone.encodeJson(big);
  assert.throws(() => { for (const c of chunks) ch.feed(c); }, /too large/);

  const b = channelPair();
  assert.throws(() => { for (const c of b.phone.encodeJson("{not json")) b.ch.feed(c); }, /invalid json/);
  const c2 = channelPair();
  assert.throws(() => { for (const c of c2.phone.encode(C.TYPE_JSON, Uint8Array.of(0xff, 0xfe))) c2.ch.feed(c); }, /invalid utf-8/);
  const c3 = channelPair();
  assert.throws(() => { for (const c of c3.phone.encode(0x02, C.utf8("{}"))) c3.ch.feed(c); }, /unknown frame type/);
});

test("a room the relay keeps denying stops reconnecting after 3 tries (spec section 13)", async (t) => {
  const relay = await startFakeRelay();
  const gone: number[] = [];
  const hub = new RelayHub(C.generateKeyPair(), { onChannel: () => {}, onGone: (_r, code) => gone.push(code) });
  t.after(async () => { hub.stop(); await relay.close(); });
  const r = hub.open({ url: relay.url, room: C.randomBytes(32), pid: C.randomBytes(16), deviceId: "dev-x" });
  const end = Date.now() + 8000;
  while (!gone.length && Date.now() < end) await new Promise((res) => setTimeout(res, 50));
  assert.deepEqual(gone, [C.CLOSE.DENIED]);
  assert.equal(r.stopped, true);
  assert.equal(hub.all().length, 0);
});

test("a bridge link that drops comes back with backoff and the same room", async (t) => {
  const relay = await startFakeRelay();
  const key = C.generateKeyPair();
  const ready: number[] = [];
  const hub = new RelayHub(key, { onChannel: () => {}, onReady: () => ready.push(Date.now()) });
  t.after(async () => { hub.stop(); await relay.close(); });
  const pid = C.randomBytes(16);
  const room = C.roomId(key.publicKey, pid);
  const claim = { bridge: C.bridgeAdmitKey(key.secretKey, room).publicKey, pair: C.randomBytes(32), pairExp: Math.floor(Date.now() / 1000) + 300 };
  const r = hub.open({ url: relay.url, room, pid, claim, deviceId: "dev-y" });
  const wait = async (f: () => boolean) => { const end = Date.now() + 5000; while (!f() && Date.now() < end) await new Promise((res) => setTimeout(res, 20)); };
  await wait(() => ready.length === 1);
  assert.equal(ready.length, 1);
  assert.equal(r.spec.claim, undefined, "the claim is used once");
  for (const s of relay.sockets(C.toHex(room), "bridge")) s.ws.close(4409, "replaced");
  await wait(() => ready.length === 2);
  assert.equal(ready.length, 2, "reconnected without a claim, admitted with the stored bridge verifier");
  assert.equal(r.stopped, false);
});
