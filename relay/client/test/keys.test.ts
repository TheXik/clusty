// Room id, derived keys, admission, QR, pairing payload, SAS and push sealing.
// The pinned values are the reference vectors in docs/relay-protocol.md section 12 (Swift and Kotlin
// clients must reproduce them). Independent cross checks use node:crypto.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  admitMessage, bridgeAdmitKey, buildPairPayload, buildPairUrl, collapseId, derive, fromB64, fromHex, keyPairFromSecret,
  openPairPayload, openPush, pairAdmitKey, pairMac, parsePairUrl, PUSH_PT_MAX, randomBytes, roomId, roomKeys, sas,
  sealPush, signAdmission, toB64, toB64url, toHex, utf8, verifyAdmission, authMessageV2, PUSH_CT_MAX,
} from "../src/index.ts";

const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const bridgeStatic = keyPairFromSecret(fill(32, 0x11));
const phoneStatic = keyPairFromSecret(fill(32, 0x22));
const pid = fill(16, 0x33);
const s = fill(32, 0x44);
const roomSecret = fill(32, 0x55);
const room = roomId(bridgeStatic.publicKey, pid);
const keys = roomKeys(roomSecret, room);
const nonce = fill(32, 0x66);
const inputs = {
  name: "Test iPhone",
  pubkey: Uint8Array.from([4, ...fill(64, 1)]),
  approvalPubkey: Uint8Array.from([4, ...fill(64, 2)]),
  watchApprovalPubkey: Uint8Array.from([4, ...fill(64, 4)]),
  roomSecret,
};

test("reference vectors (docs/relay-protocol.md section 12)", () => {
  assert.equal(toHex(bridgeStatic.publicKey), "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13");
  assert.equal(toHex(phoneStatic.publicKey), "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20");
  assert.equal(toHex(room), "c8e4afa0c918d56531344ae6ea1a7779d33380c839003811a559b3aa980b3566");
  assert.equal(toHex(bridgeAdmitKey(bridgeStatic.secretKey, room).publicKey), "4cfc93c46ddcd414aee58ac612bd1dda73fcb7fe994bb44354ce4c068560b425");
  assert.equal(toHex(pairAdmitKey(s, room).publicKey), "6b156e643a9853398b76fa839e476c05bd06776cedaac0878133e4cd2a4830e4");
  assert.equal(toHex(keys.phoneAdmit.publicKey), "0b6fb49df1715544714279dd1437a08bebc98fc3143f966e306e57bac542a045");
  assert.equal(toHex(keys.pushEncKey), "1184af6bead076d89bebe5ced27e547176be5e69386e7c9eee9d7c51643ea08a");
  assert.equal(toHex(keys.collapseKey), "37f2b0363e4fd5e375032c4007dc62b9a27f7e9dd4cf6a4f55e15eb71e5fa3ff");
  assert.equal(toHex(admitMessage("phone", nonce, room)),
    "000f636c757374792f76322061646d6974000570686f6e65002066666666666666666666666666666666666666666666666666666666666666660020c8e4afa0c918d56531344ae6ea1a7779d33380c839003811a559b3aa980b3566");
  assert.equal(toHex(signAdmission(keys.phoneAdmit, "phone", nonce, room)),
    "00dfffb1ca72d94f5a4cfbfd7e241cc9c5f89af4fd98a2394223ca180b4cfa63e5db48c2cb49e57e4730a551c31be456456bd9799a1ba82ae8b0b1bf7f0f4f09");
  assert.equal(toB64(pairMac(s, pid, bridgeStatic.publicKey, phoneStatic.publicKey, inputs)), "FOkmVcECbDu0zZoM0a6jUdPR7k7wMpSz4NfyNrstkgg=");
  assert.equal(sas(fill(32, 0x77)), "715799");
  assert.equal(sealPush(keys.pushEncKey, room, { title: "A terminal needs you", body: "Tab 2" }, fill(12, 0x88)),
    "AoiIiIiIiIiIiIiIiD8NgynK6AtcDZjhHtIxCh9oscpUKmEOJ7n1hiJDxvjfMuFy5JS-Br2JQEdAXSIFx8u8fbR1_e-vDU0V3xvlrQ");
  assert.equal(collapseId(keys.collapseKey, "done:session-1"), "BwnpkIjTECj8yAnui3szoA");
});

test("room id cross check with node:crypto sha256 and the length-prefix layout", () => {
  const lp = (b: Uint8Array) => Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), Buffer.from(b)]);
  const want = crypto.createHash("sha256").update(Buffer.concat([lp(utf8("clusty-room")), lp(bridgeStatic.publicKey), lp(pid)])).digest("hex");
  assert.equal(toHex(room), want);
});

test("HKDF cross check with node:crypto.hkdfSync", () => {
  const want = Buffer.from(crypto.hkdfSync("sha256", roomSecret, room, "clusty/v2 push-enc", 32)).toString("hex");
  assert.equal(toHex(derive(roomSecret, room, "clusty/v2 push-enc")), want);
});

test("Ed25519 admission signature verifies with node:crypto, and only for its role, nonce and room", () => {
  const sig = signAdmission(keys.phoneAdmit, "phone", nonce, room);
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(keys.phoneAdmit.publicKey)]);
  const pub = crypto.createPublicKey({ key: spki, format: "der", type: "spki" });
  assert.ok(crypto.verify(null, admitMessage("phone", nonce, room), pub, sig));
  assert.ok(verifyAdmission(keys.phoneAdmit.publicKey, "phone", nonce, room, sig));
  assert.ok(!verifyAdmission(keys.phoneAdmit.publicKey, "bridge", nonce, room, sig));
  assert.ok(!verifyAdmission(keys.phoneAdmit.publicKey, "phone", randomBytes(32), room, sig));
  assert.ok(!verifyAdmission(keys.phoneAdmit.publicKey, "phone", nonce, randomBytes(32), sig));
});

test("QR v2 round trip and refusals", () => {
  const now = 1_800_000_000;
  const q = { relay: "wss://relay.example.com", rs: bridgeStatic.publicKey, pid, s, exp: now + 300 };
  const url = buildPairUrl(q);
  assert.ok(url.startsWith("clusty://pair?v=2&relay="));
  const p = parsePairUrl(url, now);
  assert.equal(p.relay, q.relay);
  assert.equal(toHex(p.rs), toHex(q.rs));
  assert.equal(toHex(p.pid), toHex(pid));
  assert.equal(toHex(p.s), toHex(s));
  assert.equal(p.exp, q.exp);
  assert.throws(() => parsePairUrl(url, now + 301), /expired/);
  assert.throws(() => parsePairUrl(url, now - 400), /too far/);
  assert.throws(() => buildPairUrl({ ...q, relay: "https://relay.example.com" }));
  assert.throws(() => buildPairUrl({ ...q, relay: "ws://relay.example.com" }));
  assert.doesNotThrow(() => buildPairUrl({ ...q, relay: "ws://127.0.0.1:8787" }));
  assert.throws(() => parsePairUrl(url.replace("v=2", "v=1"), now));
  assert.throws(() => parsePairUrl(url.replace(`pid=${toB64url(pid)}`, `pid=${toB64url(fill(15, 1))}`), now));
  assert.throws(() => parsePairUrl(`${url}&s=${toB64url(s)}`, now), /repeated/);
  assert.throws(() => parsePairUrl(url.replace("clusty://", "pajama://"), now));
});

test("pairing payload: opens with the right secret and phone static only", () => {
  const qr = { relay: "wss://r.example", rs: bridgeStatic.publicKey, pid, s, exp: 0 };
  const payload = buildPairPayload(qr, phoneStatic.publicKey, inputs);
  const k = openPairPayload(payload, s, pid, bridgeStatic.publicKey, phoneStatic.publicKey);
  assert.equal(k.name, "Test iPhone");
  assert.equal(toHex(k.roomSecret), toHex(roomSecret));
  assert.throws(() => openPairPayload(payload, fill(32, 9), pid, bridgeStatic.publicKey, phoneStatic.publicKey), /mac/);
  assert.throws(() => openPairPayload(payload, s, pid, bridgeStatic.publicKey, fill(32, 9)), /mac/);
  assert.throws(() => buildPairPayload(qr, phoneStatic.publicKey, { ...inputs, approvalPubkey: inputs.pubkey }), /differ/);
  assert.throws(() => buildPairPayload(qr, phoneStatic.publicKey, { ...inputs, name: "" }));
});

test("SAS is 6 digits and follows the handshake hash", () => {
  assert.match(sas(randomBytes(32)), /^\d{6}$/);
  assert.notEqual(sas(fill(32, 1)), sas(fill(32, 2)));
});

test("v2 auth string binds the handshake hash", () => {
  assert.equal(authMessageV2("n0", fill(32, 0xab), "dev1"), `clusty-auth-v2|n0|${"ab".repeat(32)}|dev1`);
});

test("push seal: opens, cross-checks with node:crypto, binds the room, refuses oversize", () => {
  const content = { title: "A task finished", body: "Tab 3 on Mac", ids: { sessionId: "s1", tabId: "t1" } };
  const sealed = sealPush(keys.pushEncKey, room, content);
  assert.deepEqual(openPush(keys.pushEncKey, room, sealed), content);
  assert.throws(() => openPush(keys.pushEncKey, randomBytes(32), sealed));
  const b = fromB64(sealed);
  const d = crypto.createDecipheriv("chacha20-poly1305", keys.pushEncKey, b.subarray(1, 13), { authTagLength: 16 });
  const lp = (x: Uint8Array) => Buffer.concat([Buffer.from([x.length >> 8, x.length & 255]), Buffer.from(x)]);
  const ct = b.subarray(13, b.length - 16);
  d.setAAD(Buffer.concat([lp(utf8("clusty/v2 push")), lp(room)]), { plaintextLength: ct.length });
  d.setAuthTag(b.subarray(b.length - 16));
  assert.deepEqual(JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString()), content);
  const max = sealPush(keys.pushEncKey, room, { title: "", body: "x".repeat(PUSH_PT_MAX - JSON.stringify({ title: "", body: "" }).length) });
  assert.ok(max.length <= PUSH_CT_MAX);
  assert.throws(() => sealPush(keys.pushEncKey, room, { title: "", body: "x".repeat(PUSH_PT_MAX) }), /too large/);
  assert.equal(collapseId(keys.collapseKey, "k").length, 22);
});
