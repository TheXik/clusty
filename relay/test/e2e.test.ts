// End to end: a fake phone and a fake bridge, both built only from relay/client, pair and talk through the
// relay running in the test pool. Covers QR v2, pairing admission, Noise XK with message 3 pairing payload,
// SAS, pairDone, v1 JSON auth bound to the handshake hash, chunked transport, push registration and an
// encrypted push the phone can open, reconnects of both sides, and a phone with the wrong Noise key.
import { describe, expect, it } from "vitest";
import {
  BridgeSessions, PhoneSession, RelayLink, authMessageV2, buildPairPayload, buildPairUrl, buildPushRequest, collapseId,
  equalBytes, fromB64, generateKeyPair, openPairPayload, openPush, pairAdmitKey, parsePairUrl, randomBytes, roomId,
  roomKeys, sas, toB64, toB64url, toHex, utf8, type AdmitKey, type BridgePeer, type ClaimInfo, type KeyPair, type Role,
} from "../client/src/index.ts";
import { connectReq, fixture, pushCalls, relayFetch, resetPushCalls } from "./helpers.ts";

async function waitFor<T>(f: () => T | undefined | null | false, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface Conn { l: RelayLink; ws: WebSocket; sent: Uint8Array[]; closed: { code: number } | null }

async function connect(room: Uint8Array, role: Role, key: AdmitKey, claim?: ClaimInfo): Promise<Conn> {
  const res = await relayFetch(connectReq(toHex(room), role));
  const ws = res.webSocket!;
  ws.accept();
  (ws as unknown as { binaryType: string }).binaryType = "arraybuffer";
  const c: Conn = { ws, sent: [], closed: null, l: null as unknown as RelayLink };
  c.l = new RelayLink({
    send: (d) => { if (typeof d !== "string") c.sent.push(Uint8Array.from(d)); ws.send(d); },
    close: (code, reason) => ws.close(code, reason),
  }, { role, room, key, claim });
  ws.addEventListener("message", (e) => c.l.feed(e.data as string | ArrayBuffer));
  ws.addEventListener("close", (e) => { c.closed = { code: e.code }; c.l.closed(e.code, e.reason); });
  return c;
}

async function p256(): Promise<{ priv: CryptoKey; raw: Uint8Array }> {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return { priv: kp.privateKey, raw: new Uint8Array((await crypto.subtle.exportKey("raw", kp.publicKey)) as ArrayBuffer) };
}

async function verifyP256(rawPub: Uint8Array, msg: string, sigB64: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", rawPub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, fromB64(sigB64), utf8(msg));
}

/** A tiny bridge: pairing with SAS check, then v1-style hello/auth bound to the handshake hash. */
class FakeBridge {
  conn!: Conn;
  sessions!: BridgeSessions;
  pairing: { ch: number; sas: string; peer: BridgePeer; inputs: ReturnType<typeof openPairPayload> } | null = null;
  device: { id: string; noiseStatic: Uint8Array; authPub: Uint8Array; keys: ReturnType<typeof roomKeys> } | null = null;
  authed = new Set<number>();
  inbox: { ch: number; m: Record<string, unknown> }[] = [];
  kicked: number[] = [];
  private nonces = new Map<number, string>();
  private f: ReturnType<typeof fixture>;

  constructor(f: ReturnType<typeof fixture>) { this.f = f; }

  async start(claim?: ClaimInfo): Promise<void> {
    this.conn = await connect(this.f.room, "bridge", this.f.bridgeKey, claim);
    this.sessions = new BridgeSessions(this.conn.l, { s: this.f.bridgeStatic, pid: this.f.pid });
    this.sessions.onPeer = (p) => this.onPeer(p);
    this.sessions.onMessage = (ch, m) => void this.onMessage(ch, m as Record<string, unknown>);
    await this.conn.l.ready;
  }

  private hello(ch: number): void {
    const nonce = toB64url(randomBytes(32));
    this.nonces.set(ch, nonce);
    this.sessions.sendJson(ch, { t: "hello", nonce, serverVersion: "test" });
  }

  private onPeer(p: BridgePeer): void {
    if (p.payload3.length) {
      const inputs = openPairPayload(p.payload3, this.f.s, this.f.pid, this.f.bridgeStatic.publicKey, p.transport.remoteStatic);
      this.pairing = { ch: p.ch, sas: sas(p.transport.handshakeHash), peer: p, inputs };
      return;
    }
    // Normal connect: the Noise static must be the one stored at pairing.
    if (!this.device || !equalBytes(p.transport.remoteStatic, this.device.noiseStatic)) {
      this.kicked.push(p.ch);
      void this.conn.l.op({ t: "kick", ch: p.ch });
      return;
    }
    this.hello(p.ch);
  }

  /** The Mac user typed the code shown on the phone. */
  async confirm(typed: string): Promise<void> {
    const pr = this.pairing!;
    if (typed !== pr.sas) throw new Error("SAS mismatch");
    const keys = roomKeys(pr.inputs.roomSecret, this.f.room);
    this.device = { id: "dev-1", noiseStatic: pr.peer.transport.remoteStatic, authPub: pr.inputs.pubkey, keys };
    this.sessions.sendJson(pr.ch, { t: "ok", deviceId: "dev-1" });
    await this.conn.l.op({ t: "pairDone", ch: pr.ch, verifier: toB64url(keys.phoneAdmit.publicKey) });
    this.hello(pr.ch);
  }

  private async onMessage(ch: number, m: Record<string, unknown>): Promise<void> {
    if (m.t === "auth") {
      const t = this.sessions.transport(ch)!;
      const nonce = this.nonces.get(ch)!;
      this.nonces.delete(ch);
      const ok = !!this.device && m.deviceId === this.device.id &&
        await verifyP256(this.device.authPub, authMessageV2(nonce, t.handshakeHash, this.device.id), String(m.sig));
      if (ok) this.authed.add(ch);
      this.sessions.sendJson(ch, ok ? { t: "ok", sessionToken: "tok" } : { t: "err", error: "auth failed" });
      return;
    }
    this.inbox.push({ ch, m });
  }
}

/** A tiny phone app. */
class FakePhone {
  conn!: Conn;
  session!: PhoneSession;
  sasShown = "";
  inbox: Record<string, unknown>[] = [];
  noiseStatic: KeyPair = generateKeyPair();
  roomSecret = randomBytes(32);
  auth!: { priv: CryptoKey; raw: Uint8Array };
  deviceId = "";

  async init(): Promise<void> {
    this.auth = await p256();
  }

  async open(room: Uint8Array, key: AdmitKey, rs: Uint8Array, pid: Uint8Array, payload3?: () => Uint8Array): Promise<void> {
    this.conn = await connect(room, "phone", key);
    this.session = new PhoneSession(this.conn.l, { rs, pid, s: this.noiseStatic, payload3 });
    this.session.onSecure = (t) => { this.sasShown = sas(t.handshakeHash); };
    this.session.onMessage = (m) => void this.onMessage(m as Record<string, unknown>);
    await this.session.begin();
  }

  private async onMessage(m: Record<string, unknown>): Promise<void> {
    if (m.t === "ok" && typeof m.deviceId === "string") this.deviceId = m.deviceId;
    if (m.t === "hello") {
      const h = this.session.transport!.handshakeHash;
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.auth.priv, utf8(authMessageV2(String(m.nonce), h, this.deviceId))));
      this.session.sendJson({ t: "auth", deviceId: this.deviceId, sig: toB64(sig) });
    }
    this.inbox.push(m);
  }

  last(t: string): Record<string, unknown> | undefined {
    return [...this.inbox].reverse().find((m) => m.t === t);
  }
}

const APNS = "ef".repeat(32);

describe("phone and bridge through the relay", () => {
  it("pairs, authenticates, talks, pushes, survives reconnects of both sides", async () => {
    await resetPushCalls();
    const f = fixture();
    const bridge = new FakeBridge(f);
    await bridge.start({ bridge: f.bridgeKey.publicKey, pair: f.pairKey.publicKey, pairExp: f.exp });

    // The QR the Mac shows, scanned by the phone.
    const url = buildPairUrl({ relay: "wss://relay.test", rs: f.bridgeStatic.publicKey, pid: f.pid, s: f.s, exp: f.exp });
    const qr = parsePairUrl(url);
    const room = roomId(qr.rs, qr.pid);
    expect(toHex(room)).toBe(f.roomHex);

    const phone = new FakePhone();
    await phone.init();
    const approval = await p256();
    const watch = await p256();
    const inputs = { name: "Test iPhone", pubkey: phone.auth.raw, approvalPubkey: approval.raw, watchApprovalPubkey: watch.raw, roomSecret: phone.roomSecret };
    await phone.open(room, pairAdmitKey(qr.s, room), qr.rs, qr.pid, () => buildPairPayload(qr, phone.noiseStatic.publicKey, inputs));

    // Both sides derive the same SAS. The user types the phone's code on the Mac.
    await waitFor(() => bridge.pairing && phone.sasShown, "pairing handshake");
    expect(phone.sasShown).toMatch(/^\d{6}$/);
    expect(bridge.pairing!.sas).toBe(phone.sasShown);
    expect(toHex(bridge.pairing!.inputs.roomSecret)).toBe(toHex(phone.roomSecret));
    await bridge.confirm(phone.sasShown);

    // v1 auth over the Noise channel, bound to the handshake hash.
    await waitFor(() => phone.last("ok")?.sessionToken, "auth ok");
    expect(phone.deviceId).toBe("dev-1");
    expect(bridge.authed.size).toBe(1);
    const ch = [...bridge.authed][0];

    // A large message (several Noise chunks) each way.
    const marker = "PLAINTEXT-MARKER-" + toHex(randomBytes(8));
    const tree = { t: "tree", groups: [], tabs: Array.from({ length: 2000 }, (_, i) => ({ id: `tab-${i}`, title: `${marker} ${"x".repeat(60)}` })) };
    bridge.sessions.sendJson(ch, tree);
    const got = await waitFor(() => phone.last("tree"), "tree");
    expect(got).toEqual(tree);
    phone.session.sendJson({ t: "input", sessionId: "s1", text: marker });
    expect((await waitFor(() => bridge.inbox.find((x) => x.m.t === "input"), "input")).m.text).toBe(marker);

    // The relay saw only ciphertext: no marker and no secret in any binary frame either side sent.
    const hexes = [...phone.conn.sent, ...bridge.conn.sent].map(toHex).join("");
    for (const secret of [utf8(marker), phone.roomSecret, utf8("Test iPhone"), f.s]) expect(hexes.includes(toHex(secret))).toBe(false);

    // Push: the phone registers its token in the room, the bridge sends sealed content.
    await phone.conn.l.op({ t: "pushToken", platform: "apns", env: "sandbox", token: APNS });
    const keys = bridge.device!.keys;
    const content = { title: "A terminal needs you", body: "Tab 2 on Mac", ids: { sessionId: "s1", tabId: "t1" }, category: "CLAUDE_PROMPT" };
    const r = await bridge.conn.l.op(buildPushRequest("p1", keys.pushEncKey, keys.collapseKey, room, content, "waiting:s1") as never);
    expect(r).toMatchObject({ t: "pushResult", sent: 1, failed: 0, pruned: 0 });
    const calls = await pushCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].token).toBe(APNS);
    expect(calls[0].collapseId).toBe(collapseId(keys.collapseKey, "waiting:s1"));
    expect(JSON.stringify(calls[0]).includes("terminal")).toBe(false);
    // The phone's Notification Service Extension holds only the roomSecret-derived push key.
    expect(openPush(roomKeys(phone.roomSecret, room).pushEncKey, room, calls[0].ct)).toEqual(content);

    // The phone goes away and comes back with its own admission key (no pairing payload).
    phone.conn.ws.close(1000, "background");
    await waitFor(() => phone.conn.closed, "phone closed");
    phone.inbox = [];
    await phone.open(room, roomKeys(phone.roomSecret, room).phoneAdmit, qr.rs, qr.pid);
    await waitFor(() => phone.last("ok")?.sessionToken, "auth after reconnect");
    expect(bridge.authed.size).toBe(2);

    // The bridge restarts. The phone redoes the handshake on "bridge up" and authenticates again.
    const authedBefore = bridge.authed.size;
    bridge.conn.ws.close(1000, "restart");
    await waitFor(() => bridge.conn.closed, "bridge closed");
    phone.inbox = [];
    const device = bridge.device;
    await bridge.start();
    bridge.device = device;
    bridge.authed.clear();
    await waitFor(() => phone.last("ok")?.sessionToken, "auth after bridge restart");
    expect(bridge.authed.size).toBe(1);
    expect(authedBefore).toBe(2);
  });

  it("a phone that holds the room key but not the paired Noise static key is cut off", async () => {
    const f = fixture();
    const bridge = new FakeBridge(f);
    await bridge.start({ bridge: f.bridgeKey.publicKey, pair: f.pairKey.publicKey, pairExp: f.exp });
    const roomSecret = randomBytes(32);
    const keys = roomKeys(roomSecret, f.room);
    // Pretend pairing already happened for a different Noise key.
    bridge.device = { id: "dev-1", noiseStatic: generateKeyPair().publicKey, authPub: new Uint8Array(65), keys };
    await bridge.conn.l.op({ t: "phoneAdd", verifier: toB64url(keys.phoneAdmit.publicKey) });
    const intruder = new FakePhone();
    await intruder.init();
    await intruder.open(f.room, keys.phoneAdmit, f.bridgeStatic.publicKey, f.pid);
    await waitFor(() => intruder.conn.closed, "intruder kicked");
    expect(intruder.conn.closed!.code).toBe(4400);
    expect(bridge.kicked.length).toBe(1);
    expect(bridge.authed.size).toBe(0);
  });

  it("a phone that pins the wrong bridge key never completes the handshake", async () => {
    const f = fixture();
    const bridge = new FakeBridge(f);
    await bridge.start({ bridge: f.bridgeKey.publicKey, pair: f.pairKey.publicKey, pairExp: f.exp });
    const phone = new FakePhone();
    await phone.init();
    // Admission works (it only needs the pairing key), but the Noise responder key is wrong.
    await phone.open(f.room, f.pairKey, generateKeyPair().publicKey, f.pid, () => new Uint8Array(0));
    await waitFor(() => phone.conn.closed, "phone kicked after bad message 1");
    expect(phone.sasShown).toBe("");
    expect(bridge.pairing).toBeNull();
  });
});
