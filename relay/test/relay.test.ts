// Relay worker + RoomDO: uniform errors, admission, routing, control ops, quotas, push rate limits,
// token pruning, revocation, room deletion and the alarm reaper.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CLOSE, fromB64, generateKeyPair, randomBytes, roomKeys, toB64url, toHex, u32be, type AdmitKey,
} from "../client/src/index.ts";
import { BASE, admit, claimOf, claimedRoom, connectReq, fixture, open, pushCalls, relayFetch, resetPushCalls, roomStub, type Sock } from "./helpers.ts";
import { ConnectLimiter, limiterKey } from "../src/relay/limiter.ts";

const APNS = "ab".repeat(32);
const ct = (n = 80) => toB64url(randomBytes(n));

async function pairedPhone(): Promise<{ f: ReturnType<typeof fixture>; bridge: Sock; phone: Sock; key: AdmitKey; ch: number }> {
  const { f, bridge } = await claimedRoom();
  const p = await admit(f.room, "phone", f.pairKey);
  const ready = await p.text("ready");
  const ch = Number(ready.ch);
  await bridge.text("peer");
  const key = roomKeys(randomBytes(32), f.room).phoneAdmit;
  bridge.send({ t: "pairDone", id: "pd", ch, verifier: toB64url(key.publicKey) });
  expect(await bridge.text("ok")).toMatchObject({ id: "pd" });
  return { f, bridge, phone: p, key, ch };
}

function toHexRoom(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

describe("uniform HTTP surface", () => {
  it("answers every malformed request with the same 404", async () => {
    const room = "a".repeat(64);
    const reqs = [
      new Request(`${BASE}/`),
      new Request(`${BASE}/v2/connect`),
      connectReq(room, "phone", { origin: "https://evil.example" }),
      connectReq("A".repeat(64), "phone"),
      connectReq("a".repeat(63), "phone"),
      connectReq(room, "admin"),
      new Request(`${BASE}/v2/connect?room=${room}`, { headers: { upgrade: "websocket", "x-clusty-room": room, "x-clusty-role": "phone" } }),
      new Request(`${BASE}/v2/connect/${room}`, { headers: { upgrade: "websocket", "x-clusty-room": room, "x-clusty-role": "phone" } }),
      new Request(`${BASE}/v2/connect`, { method: "POST", body: "x", headers: { "x-clusty-room": room, "x-clusty-role": "phone" } }),
    ];
    const bodies = new Set<string>();
    const statuses: number[] = [];
    for (const r of reqs) {
      const res = await relayFetch(r);
      statuses.push(res.status);
      bodies.add(await res.text());
    }
    expect(statuses).toEqual(reqs.map(() => 404));
    expect(bodies.size).toBe(1);
  });

  it("upgrades any well-formed request, existing room or not, and sends a challenge", async () => {
    const s = await open("b".repeat(64), "phone");
    const c = await s.text();
    expect(c.t).toBe("challenge");
    expect(c.v).toBe(2);
    expect(fromB64(String(c.nonce)).length).toBe(32);
  });
});

describe("admission", () => {
  it("denies the same way for a room that does not exist and for a wrong key in a room that does", async () => {
    const ghost = fixture();
    const a = await admit(ghost.room, "phone", ghost.pairKey);
    const ca = await a.closed();
    const { f } = await claimedRoom();
    const b = await admit(f.room, "phone", roomKeys(randomBytes(32), f.room).phoneAdmit);
    const cb = await b.closed();
    expect(ca).toEqual({ code: CLOSE.DENIED, reason: "denied" });
    expect(cb).toEqual(ca);
    // Both saw exactly the challenge and nothing else.
    expect(a.items.map((i) => i.kind === "text" && i.v.t)).toEqual(["challenge"]);
    expect(b.items.map((i) => i.kind === "text" && i.v.t)).toEqual(["challenge"]);
  });

  it("denies malformed auth, binary before auth and a bridge without claim on an empty room", async () => {
    const f = fixture();
    const s1 = await open(f.roomHex, "phone");
    await s1.text("challenge");
    s1.send("not json");
    expect((await s1.closed()).code).toBe(CLOSE.DENIED);
    const s2 = await open(f.roomHex, "phone");
    await s2.text("challenge");
    s2.send(new Uint8Array([1, 2, 3]));
    expect((await s2.closed()).code).toBe(CLOSE.DENIED);
    const s3 = await admit(f.room, "bridge", f.bridgeKey);
    expect((await s3.closed()).code).toBe(CLOSE.DENIED);
    const s4 = await open(f.roomHex, "phone");
    await s4.text("challenge");
    s4.send({ t: "auth", v: 1, sig: toB64url(new Uint8Array(64)) });
    expect((await s4.closed()).code).toBe(CLOSE.DENIED);
  });

  it("refuses a claim whose pairing expiry is in the past or too far out", async () => {
    const f = fixture();
    const late = await admit(f.room, "bridge", f.bridgeKey, { ...claimOf(f), pairExp: Math.floor(Date.now() / 1000) + 3600 });
    expect((await late.closed()).code).toBe(CLOSE.DENIED);
    const past = await admit(f.room, "bridge", f.bridgeKey, { ...claimOf(f), pairExp: Math.floor(Date.now() / 1000) - 1 });
    expect((await past.closed()).code).toBe(CLOSE.DENIED);
  });

  it("a signature for another role or another room does not admit", async () => {
    const { f } = await claimedRoom();
    // The bridge key signing as a phone.
    const asPhone = await admit(f.room, "phone", f.bridgeKey);
    expect((await asPhone.closed()).code).toBe(CLOSE.DENIED);
    // The pairing key of this room used against another room.
    const other = await claimedRoom();
    const cross = await admit(other.f.room, "phone", f.pairKey);
    expect((await cross.closed()).code).toBe(CLOSE.DENIED);
  });

  it("claim, then the bridge reconnects without claim, a stranger cannot re-claim", async () => {
    const { f, bridge } = await claimedRoom();
    const thief = fixture();
    const steal = await admit(f.room, "bridge", thief.bridgeKey, { ...claimOf(thief) });
    expect((await steal.closed()).code).toBe(CLOSE.DENIED);
    const again = await admit(f.room, "bridge", f.bridgeKey);
    expect((await again.text("ready")).role).toBe("bridge");
    expect((await bridge.closed()).code).toBe(CLOSE.REPLACED);
  });

  it("the pairing key admits a phone until pairDone, then only the phone verifier does", async () => {
    const { f, bridge, phone, key, ch } = await pairedPhone();
    expect(ch).toBeGreaterThan(0);
    const late = await admit(f.room, "phone", f.pairKey);
    expect((await late.closed()).code).toBe(CLOSE.DENIED);
    const p2 = await admit(f.room, "phone", key);
    expect((await p2.text("ready")).bridge).toBe(true);
    const peer = await bridge.text("peer");
    expect(peer).toMatchObject({ up: true, pairing: false });
    // The promoted pairing socket keeps working and may now register push tokens.
    phone.send({ t: "pushToken", id: "t1", platform: "apns", env: "sandbox", token: APNS });
    expect(await phone.text("ok")).toMatchObject({ id: "t1" });
  });

  it("pairDone closes other sockets still on the pairing key", async () => {
    const { f, bridge } = await claimedRoom();
    const a = await admit(f.room, "phone", f.pairKey);
    const chA = Number((await a.text("ready")).ch);
    const b = await admit(f.room, "phone", f.pairKey);
    await b.text("ready");
    bridge.send({ t: "pairDone", id: "x", ch: chA, verifier: toB64url(generateKeyPair().publicKey) });
    await bridge.text("ok");
    expect((await b.closed()).code).toBe(CLOSE.DENIED);
    expect(a.closeInfo).toBeNull();
  });
});

describe("routing", () => {
  it("phone frames reach the bridge with the channel id, and back", async () => {
    const { f, bridge } = await claimedRoom();
    const p = await admit(f.room, "phone", f.pairKey);
    const ch = Number((await p.text("ready")).ch);
    p.send(new Uint8Array([9, 8, 7]));
    const got = await bridge.bin();
    expect(Array.from(got)).toEqual([...u32be(ch), 9, 8, 7]);
    bridge.send(new Uint8Array([...u32be(ch), 1, 2]));
    expect(Array.from(await p.bin())).toEqual([1, 2]);
  });

  it("a frame to an unknown channel answers peer down", async () => {
    const { bridge } = await claimedRoom();
    bridge.send(new Uint8Array([...u32be(12345), 1]));
    expect(await bridge.text("peer")).toEqual({ t: "peer", ch: 12345, up: false });
  });

  it("tells phones when the bridge goes and comes back, and the bridge when a phone leaves", async () => {
    const { f, bridge } = await claimedRoom();
    const p = await admit(f.room, "phone", f.pairKey);
    const ch = Number((await p.text("ready")).ch);
    bridge.ws.close(1000, "bye");
    expect(await p.text("bridge")).toEqual({ t: "bridge", up: false });
    const b2 = await admit(f.room, "bridge", f.bridgeKey);
    const ready = await b2.text("ready");
    expect(ready.phones).toEqual([{ ch, pairing: true }]);
    expect(await p.text("bridge")).toEqual({ t: "bridge", up: true });
    p.ws.close(1000, "bye");
    expect(await b2.text("peer")).toEqual({ t: "peer", ch, up: false });
  });

  it("closes oversize frames with 4413", async () => {
    const { f } = await claimedRoom();
    const p = await admit(f.room, "phone", f.pairKey);
    await p.text("ready");
    p.send(new Uint8Array(65536));
    expect((await p.closed()).code).toBe(CLOSE.TOO_BIG);
  });

  it("refuses ops of the other role and unknown ops", async () => {
    const { f, bridge } = await claimedRoom();
    const p = await admit(f.room, "phone", f.pairKey);
    await p.text("ready");
    p.send({ t: "push", id: "a", ct: ct() });
    expect(await p.text("err")).toEqual({ t: "err", id: "a", code: "E_ROLE" });
    bridge.send({ t: "pushToken", id: "b", platform: "apns", env: "sandbox", token: APNS });
    expect(await bridge.text("err")).toEqual({ t: "err", id: "b", code: "E_ROLE" });
    bridge.send({ t: "nope", id: "c" });
    expect(await bridge.text("err")).toEqual({ t: "err", id: "c", code: "E_UNKNOWN_OP" });
    p.send({ t: "pushToken", id: "d", platform: "apns", env: "sandbox", token: APNS });
    expect(await p.text("err")).toEqual({ t: "err", id: "d", code: "E_STATE" });
    bridge.send({ t: "ping", id: "e" });
    expect(await bridge.text("pong")).toEqual({ t: "pong", id: "e" });
  });
});

describe("limiter key", () => {
  it("groups IPv6 by /48 and keeps IPv4 as is", () => {
    expect(limiterKey("198.51.100.7")).toBe("198.51.100.7");
    expect(limiterKey("2001:db8:1:2:aaaa::1")).toBe(limiterKey("2001:db8:1:ff:ffff:1:2:3"));
    expect(limiterKey("2001:db8:1:2::1")).not.toBe(limiterKey("2001:db8:2:2::1"));
    expect(limiterKey("2001:db8::1")).toBe("2001:db8:0::/48");
  });
});

describe("quotas", () => {
  it("limits new connections per client IP before any room is touched", async () => {
    const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    const codes: number[] = [];
    for (let i = 0; i < 64; i++) {
      const room = toHexRoom();
      const res = await relayFetch(connectReq(room, "bridge", { "cf-connecting-ip": ip }));
      codes.push(res.status);
      res.webSocket?.accept();
      res.webSocket?.close();
    }
    expect(codes.filter((c) => c === 101).length).toBe(60);
    expect(codes.slice(60).every((c) => c === 429)).toBe(true);
    // Another IP is not affected.
    const other = await relayFetch(connectReq(toHexRoom(), "bridge", { "cf-connecting-ip": "203.0.113.7" }));
    expect(other.status).toBe(101);
    other.webSocket?.accept();
    other.webSocket?.close();
  });

  it("closes a sender that bursts over the frame rate with 4429", async () => {
    const { f } = await claimedRoom();
    const p = await admit(f.room, "phone", f.pairKey);
    await p.text("ready");
    for (let i = 0; i < 600 && !p.closeInfo; i++) p.send(new Uint8Array([1]));
    expect((await p.closed()).code).toBe(CLOSE.QUOTA);
  });

  it("closes the room for the day once the byte quota is spent, also for new admissions", async () => {
    const { f, bridge } = await claimedRoom();
    const p = await admit(f.room, "phone", f.pairKey);
    await p.text("ready");
    const big = new Uint8Array(60_000);
    for (let i = 0; i < 40 && !p.closeInfo; i++) p.send(big);
    expect((await p.closed()).code).toBe(CLOSE.QUOTA);
    expect((await bridge.closed()).code).toBe(CLOSE.QUOTA);
    const b2 = await admit(f.room, "bridge", f.bridgeKey);
    expect((await b2.closed()).code).toBe(CLOSE.QUOTA);
  });
});

describe("daily budget per client network", () => {
  const net = (ip: string) => {
    const ns = (env as unknown as { LIMITER: DurableObjectNamespace }).LIMITER;
    return ns.get(ns.idFromName(limiterKey(ip)));
  };
  const setUsed = (ip: string, u: Record<string, number>) => runInDurableObject(net(ip), (o) => {
    (o as unknown as { used: unknown }).used = { day: Math.floor(Date.now() / 86_400_000), connects: 0, frames: 0, rows: 0, ...u };
  });
  const usedOf = (ip: string) => runInDurableObject(net(ip), (_o, st: DurableObjectState) => st.storage.kv.get("used") as Record<string, number>);
  /** A claimed room whose bridge (and optional paired phone) connect from `ip`. */
  const paired = async (ip: string) => {
    const f = fixture();
    const h = { "cf-connecting-ip": ip };
    const bridge = await admit(f.room, "bridge", f.bridgeKey, claimOf(f), h);
    await bridge.text("ready");
    const phone = await admit(f.room, "phone", f.pairKey, undefined, h);
    const ch = Number((await phone.text("ready")).ch);
    const key = roomKeys(randomBytes(32), f.room).phoneAdmit;
    bridge.send({ t: "pairDone", id: "d", ch, verifier: toB64url(key.publicKey) });
    await bridge.text("ok");
    return { f, h, bridge, phone, key };
  };

  it("out of rows: no new rooms and no token writes from there, rooms keep working, other networks do too", async () => {
    const ip = "192.0.2.10";
    const { h, bridge, phone, key } = await paired(ip);
    phone.send({ t: "pushToken", id: "1", platform: "apns", env: "sandbox", token: APNS });
    expect(await phone.text("ok")).toMatchObject({ id: "1" });
    expect((await usedOf(ip)).rows).toBeGreaterThan(0);
    await setUsed(ip, { rows: 5000 });

    const g = fixture();
    const refused = await admit(g.room, "bridge", g.bridgeKey, claimOf(g), h);
    expect((await refused.closed()).code).toBe(CLOSE.QUOTA);
    phone.send({ t: "pushToken", id: "2", platform: "apns", env: "sandbox", token: "cd".repeat(32) });
    expect(await phone.text("err")).toEqual({ t: "err", id: "2", code: "E_RATE" });
    bridge.send({ t: "phoneAdd", id: "3", verifier: toB64url(randomBytes(32)) });
    expect(await bridge.text("err")).toEqual({ t: "err", id: "3", code: "E_RATE" });
    // The same token again is no write, so it is fine. Revoking a phone is never refused.
    phone.send({ t: "pushToken", id: "4", platform: "apns", env: "sandbox", token: APNS });
    expect(await phone.text("ok")).toMatchObject({ id: "4" });
    phone.send(new Uint8Array([7]));
    expect((await bridge.bin()).at(-1)).toBe(7);
    bridge.send({ t: "phoneRemove", id: "5", verifier: toB64url(key.publicKey) });
    expect(await bridge.text("ok")).toMatchObject({ id: "5" });
    expect((await phone.closed()).code).toBe(CLOSE.REVOKED);

    const other = await admit(g.room, "bridge", g.bridgeKey, claimOf(g), { "cf-connecting-ip": "192.0.2.11" });
    expect((await other.text("ready")).role).toBe("bridge");
  });

  it("a flood of token changes stops at the row budget and asks the limiter once more, not per message", async () => {
    const ip = "192.0.2.20";
    const { phone } = await paired(ip);
    await setUsed(ip, { rows: 5000 - 40 });
    let asked = 0;
    const proto = ConnectLimiter.prototype;
    const real = proto.spend;
    proto.spend = function (...a) { asked++; return real.apply(this, a); };
    for (let i = 0; i < 150; i++) phone.send({ t: "pushToken", id: `k${i}`, platform: "apns", env: "sandbox", token: i.toString(16).padStart(64, "0") });
    await phone.until(() => (phone.items.filter((x) => x.kind === "text" && (x.v.t === "ok" || x.v.t === "err")).length >= 150 ? true : undefined), "150 answers", 15_000).finally(() => { proto.spend = real; });
    expect(phone.items.filter((x) => x.kind === "text" && x.v.t === "ok").length).toBe(10);
    expect(asked).toBe(11);
  });

  it("messages are charged every 1000 and when a socket closes, and out of messages means no new connects", async () => {
    const ip = "192.0.2.30";
    const { h, bridge, phone } = await paired(ip);
    for (let i = 0; i < 150; i++) phone.send(new Uint8Array([1]));
    await bridge.until(() => (bridge.items.filter((x) => x.kind === "bin").length >= 150 ? true : undefined), "150 frames");
    phone.ws.close(1000, "bye");
    await phone.until(() => undefined, "charge", 300).catch(() => {});
    expect((await usedOf(ip)).frames).toBe(150);

    await setUsed(ip, { frames: 1_000_000 });
    const res = await relayFetch(connectReq(toHexRoom(), "bridge", h));
    expect(res.status).toBe(429);
    const other = await relayFetch(connectReq(toHexRoom(), "bridge", { "cf-connecting-ip": "192.0.2.31" }));
    expect(other.status).toBe(101);
    other.webSocket?.accept();
    other.webSocket?.close();
  });

  it("a socket that ignores the close is charged, and cut once its network is out of budget", async () => {
    const ip = "192.0.2.50";
    const { h, bridge, f } = await paired(ip);
    // Never admitted: the relay closes it, it keeps sending. Called directly, a test client would hang up.
    await setUsed(ip, { frames: 1_000_000 - 1500 });
    const res = await relayFetch(connectReq(f.roomHex, "phone", h));
    res.webSocket!.accept();
    let restarts = 0;
    await runInDurableObject(roomStub(f.roomHex), async (o, st: DurableObjectState) => {
      const room = o as unknown as { webSocketMessage(ws: WebSocket, m: string): Promise<void>; ctx: { abort(why?: string): void } };
      const ws = st.getWebSockets("phone").find((w) => (w.deserializeAttachment() as { st: number }).st === 0)!;
      const real = room.ctx.abort;
      Object.defineProperty(room.ctx, "abort", { value: () => { restarts++; }, configurable: true });
      await room.webSocketMessage(ws, "x");
      expect((ws.deserializeAttachment() as { st: number }).st).toBe(2);
      for (let i = 0; i < 1000; i++) await room.webSocketMessage(ws, "x");
      expect(restarts).toBe(0); // within budget: other sockets of the room are left alone
      for (let i = 0; i < 2000; i++) await room.webSocketMessage(ws, "x");
      expect(restarts).toBe(1);
      Object.defineProperty(room.ctx, "abort", { value: real, configurable: true });
    });
    expect((await usedOf(ip)).frames).toBeGreaterThanOrEqual(1_000_000);
    bridge.ws.close(1000, "bye");
  });

  it("a refused network is remembered: no further limiter requests, with an honest retry-after", async () => {
    const ip = "192.0.2.60";
    await setUsed(ip, { connects: 5000 });
    let asked = 0;
    const proto = ConnectLimiter.prototype;
    const real = proto.hit;
    proto.hit = function (...a) { asked++; return real.apply(this, a); };
    try {
      for (let i = 0; i < 20; i++) {
        const res = await relayFetch(connectReq(toHexRoom(), "bridge", { "cf-connecting-ip": ip }));
        expect(res.status).toBe(429);
        const left = 86_400 - Math.floor(Date.now() / 1000) % 86_400;
        expect(Math.abs(Number(res.headers.get("retry-after")) - left)).toBeLessThan(5);
      }
    } finally { proto.hit = real; }
    expect(asked).toBe(1);
  });

  it("one failed limiter request refuses one write, not the rest of the day", async () => {
    const ip = "192.0.2.70";
    const { phone } = await paired(ip);
    const proto = ConnectLimiter.prototype;
    const real = proto.spend;
    proto.spend = async () => { throw new Error("overloaded"); };
    try {
      phone.send({ t: "pushToken", id: "1", platform: "apns", env: "sandbox", token: APNS });
      expect(await phone.text("err")).toEqual({ t: "err", id: "1", code: "E_RATE" });
    } finally { proto.spend = real; }
    phone.send({ t: "pushToken", id: "2", platform: "apns", env: "sandbox", token: APNS });
    expect(await phone.text("ok")).toMatchObject({ id: "2" });
  });

  it("starts fresh the next day and leaves nothing behind", async () => {
    const ip = "192.0.2.40";
    await runInDurableObject(net(ip), async (o, st: DurableObjectState) => {
      const l = o as unknown as { spend(k: string, n: number, now: number): Promise<boolean>; hit(now: number): Promise<number>; alarm(): Promise<void>; used: unknown };
      const now = Date.now();
      const day = 86_400_000;
      expect(await l.spend("rows", 5000, now)).toBe(true);
      expect(await l.spend("rows", 1, now)).toBe(false);
      expect(await st.storage.getAlarm()).toBe((Math.floor(now / day) + 1) * day);
      expect(await l.spend("rows", 1, now + day)).toBe(true);
      // The alarm of the next day finds only yesterday's numbers and deletes them.
      st.storage.kv.put("used", { day: Math.floor(now / day) - 1, connects: 20, frames: 5, rows: 5 });
      l.used = undefined;
      await l.alarm();
      expect(st.storage.kv.get("used")).toBeUndefined();
    });
  });

  it("activity is written at most hourly, also when the room wakes from hibernation", async () => {
    const { f, bridge } = await claimedRoom();
    const lastActive = () => runInDurableObject(roomStub(f.roomHex), (_o, st: DurableObjectState) => Number(st.storage.sql.exec("SELECT last_active FROM meta").one().last_active));
    const at = await lastActive();
    await runInDurableObject(roomStub(f.roomHex), (o) => { (o as unknown as { lastTouch: number }).lastTouch = 0; });
    bridge.send({ t: "ping", id: "x" });
    await bridge.text("pong");
    expect(await lastActive()).toBe(at);
    await runInDurableObject(roomStub(f.roomHex), (o, st: DurableObjectState) => {
      (o as unknown as { lastTouch: number }).lastTouch = 0;
      st.storage.sql.exec("UPDATE meta SET last_active = last_active - 7200000");
    });
    bridge.send({ t: "ping", id: "y" });
    await bridge.text("pong");
    expect(await lastActive()).toBeGreaterThanOrEqual(at);
  });
});

describe("push", () => {
  beforeEach(async () => { await resetPushCalls(); });

  it("sends the opaque ciphertext to each registered token and nothing else", async () => {
    const { bridge, phone } = await pairedPhone();
    phone.send({ t: "pushToken", id: "t", platform: "apns", env: "sandbox", token: APNS.toUpperCase() });
    await phone.text("ok");
    const c = ct();
    bridge.send({ t: "push", id: "p1", ct: c, collapseId: "abcDEF_-12" });
    expect(await bridge.text("pushResult")).toEqual({ t: "pushResult", id: "p1", sent: 1, failed: 0, pruned: 0 });
    const calls = await pushCalls();
    expect(calls).toEqual([{ platform: "apns", env: "sandbox", token: APNS, ct: c, collapseId: "abcDEF_-12" }]);
  });

  it("refuses bad requests and a room without tokens", async () => {
    const { bridge } = await pairedPhone();
    bridge.send({ t: "push", id: "a", ct: ct() });
    expect((await bridge.text("err")).code).toBe("E_NO_TOKENS");
    bridge.send({ t: "push", id: "b", ct: "short" });
    expect((await bridge.text("err")).code).toBe("E_BAD_REQUEST");
    bridge.send({ t: "push", id: "c", ct: "x".repeat(3073) });
    expect((await bridge.text("err")).code).toBe("E_BAD_REQUEST");
    bridge.send({ t: "push", id: "d", ct: ct(), collapseId: "has space" });
    expect((await bridge.text("err")).code).toBe("E_BAD_REQUEST");
  });

  it("validates push tokens", async () => {
    const { phone } = await pairedPhone();
    phone.send({ t: "pushToken", id: "a", platform: "apns", env: "sandbox", token: "xyz" });
    expect((await phone.text("err")).code).toBe("E_BAD_REQUEST");
    phone.send({ t: "pushToken", id: "b", platform: "webpush", env: "sandbox", token: APNS });
    expect((await phone.text("err")).code).toBe("E_BAD_REQUEST");
    phone.send({ t: "pushToken", id: "c", platform: "fcm", env: "production", token: "fcm-token_ABC:123456789012345" });
    expect(await phone.text("ok")).toMatchObject({ id: "c" });
  });

  it("allows 6 pushes per minute per room", async () => {
    const { bridge, phone } = await pairedPhone();
    phone.send({ t: "pushToken", id: "t", platform: "apns", env: "sandbox", token: APNS });
    await phone.text("ok");
    for (let i = 0; i < 6; i++) {
      bridge.send({ t: "push", id: `p${i}`, ct: ct() });
      expect((await bridge.text("pushResult")).sent).toBe(1);
    }
    bridge.send({ t: "push", id: "p7", ct: ct() });
    expect(await bridge.text("err")).toEqual({ t: "err", id: "p7", code: "E_RATE" });
  });

  it("allows 300 pushes per day per room", async () => {
    const { f, bridge, phone } = await pairedPhone();
    phone.send({ t: "pushToken", id: "t", platform: "apns", env: "sandbox", token: APNS });
    await phone.text("ok");
    await runInDurableObject(roomStub(f.roomHex), (_o, state: DurableObjectState) => {
      const old = Date.now() - 3_600_000;
      state.storage.kv.put("push", { recent: [old], day: Math.floor(Date.now() / 86_400_000), n: 299 });
    });
    bridge.send({ t: "push", id: "last", ct: ct() });
    expect((await bridge.text("pushResult")).sent).toBe(1);
    bridge.send({ t: "push", id: "over", ct: ct() });
    expect((await bridge.text("err")).code).toBe("E_RATE");
  });

  it("prunes a token the push service reports dead", async () => {
    const { bridge, phone } = await pairedPhone();
    phone.send({ t: "pushToken", id: "t", platform: "apns", env: "production", token: "dead" + "0".repeat(60) });
    await phone.text("ok");
    bridge.send({ t: "push", id: "p", ct: ct() });
    expect(await bridge.text("pushResult")).toEqual({ t: "pushResult", id: "p", sent: 0, failed: 1, pruned: 1 });
    bridge.send({ t: "push", id: "q", ct: ct() });
    expect((await bridge.text("err")).code).toBe("E_NO_TOKENS");
  });
});

describe("revocation, deletion, reaper", () => {
  it("phoneRemove closes that phone with 4403 and drops its tokens and verifier", async () => {
    const { f, bridge, phone, key } = await pairedPhone();
    phone.send({ t: "pushToken", id: "t", platform: "apns", env: "sandbox", token: APNS });
    await phone.text("ok");
    bridge.send({ t: "phoneRemove", id: "r", verifier: toB64url(key.publicKey) });
    await bridge.text("ok");
    expect((await phone.closed()).code).toBe(CLOSE.REVOKED);
    const again = await admit(f.room, "phone", key);
    expect((await again.closed()).code).toBe(CLOSE.DENIED);
    bridge.send({ t: "push", id: "p", ct: ct() });
    expect((await bridge.text("err")).code).toBe("E_NO_TOKENS");
  });

  it("deleteRoom closes everyone with 4410 and the room is gone", async () => {
    const { f, bridge, phone, key } = await pairedPhone();
    bridge.send({ t: "deleteRoom", id: "d" });
    expect(await bridge.text("ok")).toMatchObject({ id: "d" });
    expect((await phone.closed()).code).toBe(CLOSE.ROOM_GONE);
    expect((await bridge.closed()).code).toBe(CLOSE.ROOM_GONE);
    const b = await admit(f.room, "bridge", f.bridgeKey);
    expect((await b.closed()).code).toBe(CLOSE.DENIED);
    const p = await admit(f.room, "phone", key);
    expect((await p.closed()).code).toBe(CLOSE.DENIED);
  });

  it("the alarm deletes a room idle for 30 days", async () => {
    const { f, bridge, key } = await pairedPhone();
    const stub = roomStub(f.roomHex);
    bridge.ws.close(1000, "bye");
    await bridge.closed();
    await new Promise((r) => setTimeout(r, 100));
    await runInDurableObject(stub, (_o, state: DurableObjectState) => {
      for (const ws of state.getWebSockets()) ws.close(1000, "test");
      state.storage.sql.exec("UPDATE meta SET last_active = ? WHERE id = 1", Date.now() - 31 * 86_400_000);
    });
    // The room always has an alarm scheduled (here: last_active + 30 days). Run it now.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_o, state: DurableObjectState) => {
      const t = state.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray();
      expect(t.length).toBe(0);
    });
    const p = await admit(f.room, "phone", key);
    expect((await p.closed()).code).toBe(CLOSE.DENIED);
  });

  it("an expired pairing with no phone deletes the room", async () => {
    const { f, bridge } = await claimedRoom();
    const stub = roomStub(f.roomHex);
    await runInDurableObject(stub, (_o, state: DurableObjectState) => {
      state.storage.sql.exec("UPDATE meta SET pair_exp = ? WHERE id = 1", Math.floor(Date.now() / 1000) - 1);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await bridge.closed()).code).toBe(CLOSE.ROOM_GONE);
    expect(toHex(f.room)).toBe(f.roomHex);
  });
});
