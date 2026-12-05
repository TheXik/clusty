// Relay mode end to end: a real BridgeServer (never started on Tailscale, tmux backend not started, echo
// agent) with its relay hub, an in-process relay (fakerelay.ts, spec routing), and a fake phone built only
// from relay/client. Pairing with SAS typed on the Mac, v2 auth bound to the handshake hash, a tree, an
// approval refused without a signature, an encrypted push, reconnects, a foreign Noise static, revoke.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-relay-e2e-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");

const { loadConfig, paths } = await import("../src/config.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createAgent } = await import("../src/agent/echo.ts");
const { createRelayPairing, readPending, readRelayStatus, writeDecision } = await import("../src/server/pairing.ts");
const { DeviceRegistry } = await import("../src/server/devices.ts");
const { approveMessage } = await import("../src/server/auth.ts");
const { SoftDevice } = await import("./softdevice.ts");
const { startFakeRelay } = await import("./fakerelay.ts");
const C = await import("../../relay/client/src/index.ts");

type Msg = Record<string, any>;

async function until<T>(f: () => T | undefined | null | false, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

/** The phone side, only relay/client and `ws`, like the iOS app will be. */
class FakePhone {
  ws!: WebSocket;
  link!: InstanceType<typeof C.RelayLink>;
  sess!: InstanceType<typeof C.PhoneSession>;
  inbox: Msg[] = [];
  closed: number | null = null;
  h: Uint8Array | null = null;

  static async connect(url: string, room: Uint8Array, key: ReturnType<typeof C.pairAdmitKey>, o: { rs: Uint8Array; pid: Uint8Array; s: ReturnType<typeof C.generateKeyPair>; payload3?: () => Uint8Array }): Promise<FakePhone> {
    const p = new FakePhone();
    p.ws = new WebSocket(`${url}/v2/connect`, { headers: { "x-clusty-room": C.toHex(room), "x-clusty-role": "phone" } });
    p.link = new C.RelayLink({ send: (d) => p.ws.send(d), close: (c, r) => p.ws.close(c, r) }, { role: "phone", room, key });
    p.sess = new C.PhoneSession(p.link, o);
    p.sess.onMessage = (m) => p.inbox.push(m as Msg);
    p.sess.onSecure = (t) => { p.h = t.handshakeHash; };
    p.ws.on("message", (d, bin) => p.link.feed(bin ? new Uint8Array(d as Buffer) : String(d)));
    p.ws.on("close", (code, reason) => { p.closed = code; p.link.closed(code, String(reason)); });
    p.ws.on("error", () => {});
    await p.link.ready;
    await p.sess.begin();
    return p;
  }

  send(m: Msg): void { this.sess.sendJson(m); }

  async next(pred: (m: Msg) => boolean, what: string): Promise<Msg> {
    const m = await until(() => this.inbox.find(pred), what);
    this.inbox.splice(this.inbox.indexOf(m), 1);
    return m;
  }

  async reply(id: string): Promise<Msg> { return this.next((m) => m.id === id && (m.t === "ok" || m.t === "err"), `reply ${id}`); }

  close(): void { this.ws.close(1000); }
}

const relay = await startFakeRelay();
const server = new BridgeServer({
  config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-relay-${process.pid}`, relistMs: 60_000, relay: { url: relay.url } },
  agentFactory: createAgent,
});
const s = server as unknown as {
  keepAwake: { acquire(): void; release(): void; stop(): void };
  approvals: { add(id: string, a: { bytes: Buffer; expiresAt: number; tier?: number }): void };
  onPairingFile(): void;
  onDevicesChanged(): void;
  push: { alert(key: string, title: string, body: string, collapseId?: string, ref?: { sessionId: string; tabId: string }, category?: string): void };
  agent: { stop?(): void };
};
s.keepAwake = { acquire() {}, release() {}, stop() {} }; // no caffeinate child from a test
server.iterm.relist = async () => {}; // the tmux backend is never started here: an empty tree

test.after(async () => {
  server.relay?.stop();
  fs.unwatchFile(paths.pairing);
  s.agent.stop?.();
  await relay.close();
});

server.startRelay();
assert.ok(server.relay, "relay hub started");

/** What `clusty pair` does: write the v2 pairing, wait for the server's room. Returns the QR. */
async function newPairing(): Promise<ReturnType<typeof C.parsePairUrl>> {
  const p = createRelayPairing(relay.url);
  s.onPairingFile(); // the 300 ms file watcher, without the wait
  await until(() => readRelayStatus(p.pid)?.state === "ready" || readRelayStatus(p.pid)?.state === "error", "pairing room");
  assert.equal(readRelayStatus(p.pid)?.state, "ready");
  const url = C.buildPairUrl({ relay: relay.url, rs: server.relay!.publicKey, pid: p.pid, s: p.s, exp: p.exp });
  assert.match(url, /^clusty:\/\/pair\?v=2&relay=ws%3A%2F%2F127\.0\.0\.1%3A\d+&rs=[A-Za-z0-9_-]{43}&pid=[A-Za-z0-9_-]{22}&s=[A-Za-z0-9_-]{43}&exp=\d+$/);
  return C.parsePairUrl(url);
}

const dev = new SoftDevice();
const phoneStatic = C.generateKeyPair();
const roomSecret = C.randomBytes(32);
let qr: ReturnType<typeof C.parsePairUrl>;
let room: Uint8Array;
let deviceId = "";

test("the static key is 32 bytes, 0600, in PAJAMA_HOME", () => {
  const st = fs.statSync(paths.relayKey);
  assert.equal(st.mode & 0o777, 0o600);
  assert.equal(st.size, 32);
});

test("pairing through the relay: message 3 payload, SAS typed on the Mac, pairDone, hello and v2 auth on the same channel", async () => {
  qr = await newPairing();
  room = C.roomId(qr.rs, qr.pid);
  const inputs = { name: "PAJAMA-TEST relay phone", ...{ pubkey: dev.pubX963, approvalPubkey: dev.approvalPubX963, watchApprovalPubkey: dev.watchPubX963 }, roomSecret };
  const phone = await FakePhone.connect(relay.url, room, C.pairAdmitKey(qr.s, room), {
    rs: qr.rs, pid: qr.pid, s: phoneStatic, payload3: () => C.buildPairPayload(qr, phoneStatic.publicKey, inputs),
  });
  await until(() => phone.h, "handshake");
  const shown = C.sas(phone.h!);
  const pending = await until(() => readPending(), "pending pairing on the Mac");
  assert.equal(pending.via, "relay");
  assert.equal(pending.sas, shown, "the Mac checks the code the phone shows");
  assert.equal(fs.existsSync(paths.pairing), false, "the pairing secret is spent on a valid message 3");
  writeDecision(pending.sas, true); // what `clusty pair` writes when the typed code matches

  const ok = await phone.next((m) => m.t === "ok" && typeof m.deviceId === "string", "pairing ok");
  deviceId = ok.deviceId;
  const hello = await phone.next((m) => m.t === "hello", "hello");
  assert.equal(hello.machine.transport, "relay");
  for (const f of ["voice", "takeover", "takeover.desktop", "mac.screenshot"]) assert.ok(!hello.machine.features.includes(f), `${f} hidden on the relay`);
  assert.equal(hello.machine.desktopHost, undefined);
  // A relay-only box with no TLS cert: hex(rs)[0..16], what the phone falls back to, fixed in machine-id.
  assert.equal(hello.machine.id, C.toHex(qr.rs).slice(0, 16));
  assert.equal(fs.readFileSync(paths.machineId, "utf8").trim(), hello.machine.id);

  // The relay got pairDone with the phone verifier derived from roomSecret, then the room is a device room.
  const keys = C.roomKeys(roomSecret, room);
  const pd = relay.ops.find((o) => o.m.t === "pairDone");
  assert.equal(pd?.m.verifier, C.toB64url(keys.phoneAdmit.publicKey));

  // Stored like v1 plus the relay fields, never roomSecret or s.
  const d = new DeviceRegistry().get(deviceId)!;
  assert.equal(d.pubkey, dev.pubX963.toString("base64"));
  assert.equal(d.nodeId, undefined);
  assert.deepEqual(d.relay, {
    url: relay.url, roomId: C.toHex(room), pid: C.toB64url(qr.pid), noiseStatic: C.toB64url(phoneStatic.publicKey),
    phoneVerifier: C.toB64url(keys.phoneAdmit.publicKey), pushEncKey: C.toB64url(keys.pushEncKey), collapseKey: C.toB64url(keys.collapseKey),
  });
  const raw = fs.readFileSync(paths.devices, "utf8");
  assert.ok(!raw.includes(C.toB64url(roomSecret)) && !raw.includes(C.toB64url(qr.s)), "no roomSecret, no pairing secret on disk");
  assert.equal(fs.statSync(paths.devices).mode & 0o777, 0o600);

  // v1 auth string with the v1 prefix and a cert fingerprint is refused, the v2 one bound to h passes.
  const nonce = hello.nonce as string;
  phone.send({ t: "auth", id: "a1", deviceId, sig: dev.sign(C.authMessageV2(nonce, phone.h!, deviceId)) });
  const authOk = await phone.reply("a1");
  assert.equal(authOk.t, "ok");
  assert.equal(typeof authOk.sessionToken, "string");
  const tree = await phone.next((m) => m.t === "tree", "tree after auth");
  assert.ok(Array.isArray(tree.tabs));
  assert.equal(tree.machine.id, server.machineRef.id);
  phone.send({ t: "snapshot", id: "t1" });
  const snap = await phone.reply("t1");
  assert.equal(snap.t, "ok");
  assert.ok(Array.isArray(snap.tabs), "a tree request answered through the relay");
  await phone.next((m) => m.t === "tree", "tree pushed after the snapshot");
  phone.send({ t: "ping", id: "p1" });
  assert.equal((await phone.reply("p1")).t, "ok");
  phone.close();
  await until(() => phone.closed !== null, "phone closed");
});

test("reconnect: normal connect with the phone admit key, v1 auth signature refused, v2 accepted, approval needs its signature", async () => {
  const keys = C.roomKeys(roomSecret, room);
  // The iOS app closes the promoted pairing socket and reconnects: nothing of the old channel is left.
  await until(() => (server as unknown as { conns: Set<unknown> }).conns.size === 0, "pairing channel gone on the bridge");
  // A v1-style signature (pajama-auth-v1 with a cert fingerprint) never passes v2 auth.
  const p1 = await FakePhone.connect(relay.url, room, keys.phoneAdmit, { rs: qr.rs, pid: qr.pid, s: phoneStatic });
  const h1 = await p1.next((m) => m.t === "hello", "hello");
  const { authMessage } = await import("../src/server/auth.ts");
  p1.send({ t: "auth", id: "a0", deviceId, sig: dev.sign(authMessage(h1.nonce, C.toHex(p1.h!), deviceId)) });
  const refused = await p1.reply("a0");
  assert.equal(refused.t, "err");
  await until(() => p1.closed !== null, "kicked after a failed auth");

  const phone = await FakePhone.connect(relay.url, room, keys.phoneAdmit, { rs: qr.rs, pid: qr.pid, s: phoneStatic });
  const hello = await phone.next((m) => m.t === "hello", "hello");
  phone.send({ t: "auth", id: "a2", deviceId, sig: dev.sign(C.authMessageV2(hello.nonce, phone.h!, deviceId)) });
  assert.equal((await phone.reply("a2")).t, "ok");
  await phone.next((m) => m.t === "tree", "tree");

  // Same handler as the direct path: an approval with no signature is refused, the right one passes.
  const bytes = Buffer.from(JSON.stringify({ tool: "send_input", sessionId: "x", text: "ls" }));
  s.approvals.add("ap-relay-1", { bytes, expiresAt: Date.now() + 60_000, tier: 3 });
  phone.send({ t: "agent.approve", id: "ap1", approvalId: "ap-relay-1", allow: true });
  const bad = await phone.reply("ap1");
  assert.equal(bad.t, "err");
  assert.equal(bad.error, "bad approval signature");
  phone.send({ t: "agent.approve", id: "ap2", approvalId: "ap-relay-1", allow: true, key: "approval", sig: dev.approveSig("ap-relay-1", bytes, true) });
  assert.equal((await phone.reply("ap2")).t, "ok");

  // HTTPS side channels and binary features are refused for a relay Conn.
  phone.send({ t: "ports.open", id: "po", port: 3000 });
  const po = await phone.reply("po");
  assert.equal(po.code, "E_RELAY_UNSUPPORTED");
  phone.send({ t: "push.register", id: "pr", kind: "alert", token: "cd".repeat(32) });
  assert.equal((await phone.reply("pr")).code, "E_RELAY_UNSUPPORTED", "relay phones never get direct APNs");
  phone.send({ t: "voice.subscribe", id: "vs", enabled: true });
  assert.equal((await phone.reply("vs")).voice, false);

  // Push: the phone registers its token at the relay, the bridge seals alerts with the fixed wording.
  assert.equal((await phone.link.op({ t: "pushToken", platform: "apns", env: "sandbox", token: "ab".repeat(32) })).t, "ok");
  s.push.alert("waiting:sess-r", "A terminal needs you", "Tab 1", undefined, { sessionId: "sess-r", tabId: "tab-r" }, "CLAUDE_PROMPT");
  s.push.alert("done:sess-r", "A task finished", "Tab 1", "pajama-done", { sessionId: "sess-r", tabId: "tab-r" });
  await until(() => relay.pushes.length >= 2, "two relay pushes");
  const [p1c, p2c] = relay.pushes;
  const open1 = C.openPush(keys.pushEncKey, room, p1c.ct);
  assert.equal(open1.title, "A terminal needs you");
  assert.equal(open1.body, "Tab 1");
  assert.equal(open1.category, "CLAUDE_PROMPT");
  assert.equal(open1.ids?.sessionId, "sess-r");
  assert.equal(open1.ids?.machineId, server.machineRef.id);
  assert.equal(p1c.collapseId, undefined);
  assert.equal(C.openPush(keys.pushEncKey, room, p2c.ct).title, "A task finished");
  assert.equal(p2c.collapseId, C.collapseId(keys.collapseKey, "pajama-done"));
  assert.throws(() => C.openPush(C.randomBytes(32), room, p1c.ct), "another key cannot open it");
  phone.close();
  await until(() => phone.closed !== null, "phone closed");
});

test("a phone with another Noise static is kicked even with the right admission key", async () => {
  const keys = C.roomKeys(roomSecret, room);
  const stranger = await FakePhone.connect(relay.url, room, keys.phoneAdmit, { rs: qr.rs, pid: qr.pid, s: C.generateKeyPair() });
  await until(() => stranger.closed !== null, "stranger kicked");
  assert.equal(stranger.closed, C.CLOSE.PROTOCOL);
  assert.ok(!stranger.inbox.some((m) => m.t === "hello"), "no hello for an unknown phone");
});

test("a wrong code on the Mac refuses: err in the channel, deleteRoom, nothing stored", async () => {
  const q = await newPairing();
  const r = C.roomId(q.rs, q.pid);
  const d2 = new SoftDevice();
  const ps = C.generateKeyPair();
  const before = new DeviceRegistry().devices.length;
  const phone = await FakePhone.connect(relay.url, r, C.pairAdmitKey(q.s, r), {
    rs: q.rs, pid: q.pid, s: ps,
    payload3: () => C.buildPairPayload(q, ps.publicKey, { name: "PAJAMA-TEST other", pubkey: d2.pubX963, approvalPubkey: d2.approvalPubX963, watchApprovalPubkey: d2.watchPubX963, roomSecret: C.randomBytes(32) }),
  });
  const pending = await until(() => readPending(), "pending");
  writeDecision(pending.sas, false);
  const err = await phone.next((m) => m.t === "err", "refusal");
  assert.equal(err.error, "pairing refused");
  await until(() => phone.closed !== null, "room deleted");
  assert.equal(phone.closed, C.CLOSE.ROOM_GONE);
  assert.ok(relay.ops.some((o) => o.room === C.toHex(r) && o.m.t === "deleteRoom"));
  assert.equal(relay.rooms.has(C.toHex(r)), false);
  assert.equal(new DeviceRegistry().devices.length, before);
});

test("a pairing payload with a bad mac is kicked and does not spend the QR", async () => {
  const q = await newPairing();
  const r = C.roomId(q.rs, q.pid);
  const ps = C.generateKeyPair();
  const d3 = new SoftDevice();
  const forged = { ...q, s: C.randomBytes(32) }; // someone who guessed everything but the secret
  const phone = await FakePhone.connect(relay.url, r, C.pairAdmitKey(q.s, r), {
    rs: q.rs, pid: q.pid, s: ps,
    payload3: () => C.buildPairPayload(forged, ps.publicKey, { name: "PAJAMA-TEST forged", pubkey: d3.pubX963, approvalPubkey: d3.approvalPubX963, watchApprovalPubkey: d3.watchPubX963, roomSecret: C.randomBytes(32) }),
  });
  await until(() => phone.closed !== null, "kicked");
  assert.equal(readPending(), null);
  assert.equal(fs.existsSync(paths.pairing), true, "the QR stays valid for the real phone");
  fs.rmSync(paths.pairing, { force: true });
  s.onPairingFile(); // `pair` cancelled: the pairing room goes
  await until(() => !relay.rooms.has(C.toHex(r)), "cancelled pairing room deleted");
});

test("revoking the device deletes its relay room", async () => {
  const removed = new DeviceRegistry().remove(deviceId);
  assert.ok(removed);
  s.onDevicesChanged();
  await until(() => !relay.rooms.has(C.toHex(room)), "room deleted at the relay");
  assert.ok(relay.ops.some((o) => o.room === C.toHex(room) && o.m.t === "deleteRoom"));
});
