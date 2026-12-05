// Noise XK: the cacophony test vector, cross checks against node:crypto, transport framing and rekey.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  CipherState, MAX_CHUNK_DATA, NoiseTransport, REKEY_INTERVAL, TYPE_JSON, TransportError, XKHandshake,
  clustyPrologue, dh, fromHex, generateKeyPair, hkdf2, keyPairFromSecret, randomBytes, toHex, utf8, type HandshakeResult,
} from "../src/index.ts";

// Noise_XK_25519_ChaChaPoly_SHA256 from cacophony (haskell-cryptography/cacophony, vectors/cacophony.txt).
// Messages alternate initiator, responder, initiator, ... for the whole list.
const V = {
  init_prologue: "4a6f686e2047616c74",
  init_static: "e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1",
  init_ephemeral: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
  init_remote_static: "31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62",
  resp_static: "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
  resp_ephemeral: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
  handshake_hash: "cefffc5d1074126cc980ebfe902587ff36ba61dc77d4447ebe0f96dc22ae59d7",
  messages: [
    ["4c756477696720766f6e204d69736573", "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944a3785af283c991bab613473804356ef6931f83acf64f99c274b93570857cfc5e"],
    ["4d757272617920526f746862617264", "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088433a4534805fa9fe4eb8343ace6609160c767ad9b832e8eea1d9b7a2111818dd"],
    ["462e20412e20486179656b", "5d8e67b9c1b8e36f5dc674bc5cd2ce243fb5d1710fa57de0370da7cc979015398eaad94603b05498ba9a613d2fd923dcaa6fd4288dfd8d70f419bf737efb4cd37f5da37ebb728849318c82"],
    ["4361726c204d656e676572", "3205e1265f809505e6edc092839d3156745d2abafbfd946b261e41"],
    ["4a65616e2d426170746973746520536179", "470bcb1ae099555ff0d729500df550418d6ee5149d9e40bd2f4c6b3d263cc818d5"],
    ["457567656e2042f6686d20766f6e2042617765726b", "d7187ed9d217ba6e91cf596e4871012ccedf7b5bed0d4cb8f7affb020fa17a95a23371e0f6"],
  ],
};

test("cacophony XK vector: handshake, handshake hash and transport", () => {
  const ini = new XKHandshake({
    initiator: true, prologue: fromHex(V.init_prologue), s: keyPairFromSecret(fromHex(V.init_static)),
    e: keyPairFromSecret(fromHex(V.init_ephemeral)), rs: fromHex(V.init_remote_static),
  });
  const res = new XKHandshake({
    initiator: false, prologue: fromHex(V.init_prologue), s: keyPairFromSecret(fromHex(V.resp_static)),
    e: keyPairFromSecret(fromHex(V.resp_ephemeral)),
  });
  assert.equal(toHex(keyPairFromSecret(fromHex(V.resp_static)).publicKey), V.init_remote_static);
  for (let i = 0; i < 3; i++) {
    const [pl, ct] = V.messages[i];
    const [w, r] = i % 2 === 0 ? [ini, res] : [res, ini];
    const out = w.writeMessage(fromHex(pl));
    assert.equal(toHex(out), ct, `handshake message ${i}`);
    assert.equal(toHex(r.readMessage(out)), pl);
  }
  const a = ini.finish();
  const b = res.finish();
  assert.equal(toHex(a.handshakeHash), V.handshake_hash);
  assert.equal(toHex(b.handshakeHash), V.handshake_hash);
  assert.equal(toHex(b.remoteStatic), toHex(keyPairFromSecret(fromHex(V.init_static)).publicKey));
  for (let i = 3; i < V.messages.length; i++) {
    const [pl, ct] = V.messages[i];
    const [w, r] = i % 2 === 0 ? [a, b] : [b, a];
    const out = w.send.encryptWithAd(new Uint8Array(0), fromHex(pl));
    assert.equal(toHex(out), ct, `transport message ${i}`);
    assert.equal(toHex(r.recv.decryptWithAd(new Uint8Array(0), out)), pl);
  }
});

test("x25519 matches node:crypto and rejects low-order keys", () => {
  const a = generateKeyPair();
  const b = generateKeyPair();
  const b64u = (x: Uint8Array) => Buffer.from(x).toString("base64url");
  const priv = crypto.createPrivateKey({ key: { kty: "OKP", crv: "X25519", d: b64u(a.secretKey), x: b64u(a.publicKey) }, format: "jwk" });
  const pub = crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64u(b.publicKey) }, format: "jwk" });
  assert.equal(toHex(dh(a, b.publicKey)), crypto.diffieHellman({ privateKey: priv, publicKey: pub }).toString("hex"));
  assert.throws(() => dh(a, new Uint8Array(32)));
  const order8 = fromHex("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800");
  assert.throws(() => dh(a, order8));
});

test("Noise HKDF equals HMAC-based definition via node:crypto", () => {
  const ck = randomBytes(32);
  const ikm = randomBytes(32);
  const temp = crypto.createHmac("sha256", ck).update(ikm).digest();
  const o1 = crypto.createHmac("sha256", temp).update(Buffer.from([1])).digest();
  const o2 = crypto.createHmac("sha256", temp).update(Buffer.concat([o1, Buffer.from([2])])).digest();
  const [a, b] = hkdf2(ck, ikm);
  assert.equal(toHex(a), o1.toString("hex"));
  assert.equal(toHex(b), o2.toString("hex"));
});

test("CipherState output decrypts with node:crypto chacha20-poly1305 (nonce = 4 zero bytes || u64le n)", () => {
  const k = randomBytes(32);
  const cs = new CipherState(k);
  cs.encryptWithAd(new Uint8Array(0), utf8("skip"));
  const ad = utf8("ad");
  const ct = cs.encryptWithAd(ad, utf8("hello noise"));
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64LE(1n, 4);
  const d = crypto.createDecipheriv("chacha20-poly1305", k, nonce, { authTagLength: 16 });
  d.setAAD(ad, { plaintextLength: ct.length - 16 });
  d.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(pt.toString(), "hello noise");
});

function pair(prologue = clustyPrologue(randomBytes(16))): { i: HandshakeResult; r: HandshakeResult; payload: Uint8Array } {
  const bs = generateKeyPair();
  const ps = generateKeyPair();
  const ini = new XKHandshake({ initiator: true, prologue, s: ps, rs: bs.publicKey });
  const res = new XKHandshake({ initiator: false, prologue, s: bs });
  res.readMessage(ini.writeMessage());
  ini.readMessage(res.writeMessage());
  const payload = res.readMessage(ini.writeMessage(utf8("m3")));
  return { i: ini.finish(), r: res.finish(), payload };
}

test("random keys: both sides agree, message 3 payload arrives, responder learns the phone static", () => {
  const { i, r, payload } = pair();
  assert.equal(toHex(i.handshakeHash), toHex(r.handshakeHash));
  assert.equal(new TextDecoder().decode(payload), "m3");
  assert.equal(r.remoteStatic.length, 32);
});

test("wrong responder static or different prologue fails the handshake", () => {
  const bs = generateKeyPair();
  const other = generateKeyPair();
  const pr = clustyPrologue(randomBytes(16));
  const ini = new XKHandshake({ initiator: true, prologue: pr, s: generateKeyPair(), rs: other.publicKey });
  const res = new XKHandshake({ initiator: false, prologue: pr, s: bs });
  assert.throws(() => res.readMessage(ini.writeMessage()));
  const ini2 = new XKHandshake({ initiator: true, prologue: clustyPrologue(randomBytes(16)), s: generateKeyPair(), rs: bs.publicKey });
  const res2 = new XKHandshake({ initiator: false, prologue: pr, s: bs });
  assert.throws(() => res2.readMessage(ini2.writeMessage()));
});

test("transport: chunking, reassembly, tamper and unknown type", () => {
  const { i, r } = pair();
  const a = new NoiseTransport(i);
  const b = new NoiseTransport(r);
  const big = JSON.stringify({ t: "frame", ansi: "x".repeat(200_000) });
  const chunks = a.encodeJson(big);
  assert.equal(chunks.length, Math.ceil(utf8(big).length / MAX_CHUNK_DATA));
  for (const c of chunks) assert.ok(c.length <= 65535);
  let got: unknown = null;
  for (const c of chunks) got = b.decodeJson(c) ?? got;
  assert.deepEqual(got, JSON.parse(big));
  // empty message still makes one chunk
  assert.equal(a.encodeJson("").length, 1);
  assert.throws(() => b.decodeJson(a.encodeJson("")[0]), TransportError); // "" is not valid JSON
  const t = a.encodeJson("{\"t\":\"ping\"}")[0];
  t[3] ^= 1;
  assert.throws(() => b.decode(t), TransportError);
});

test("transport: unknown type is refused", () => {
  const { i, r } = pair();
  const a = new NoiseTransport(i);
  const b = new NoiseTransport(r);
  assert.throws(() => b.decode(a.encode(0x05, utf8("x"))[0]), TransportError);
  assert.equal(TYPE_JSON, 1);
});

test("transport: both directions stay in sync across several rekeys", () => {
  const { i, r } = pair();
  const a = new NoiseTransport(i, { chunkSize: 64 });
  const b = new NoiseTransport(r, { chunkSize: 64 });
  const n = REKEY_INTERVAL * 2 + 7;
  for (let k = 0; k < n; k++) {
    const [c] = a.encodeJson(JSON.stringify({ k }));
    assert.deepEqual(b.decodeJson(c), { k });
  }
  for (let k = 0; k < 10; k++) {
    for (const c of b.encodeJson(JSON.stringify({ back: k, pad: "y".repeat(150) }))) {
      const m = a.decodeJson(c);
      if (m) assert.equal((m as { back: number }).back, k);
    }
  }
});

test("rekey changes the key: a receiver that skips it cannot decrypt", () => {
  const k = randomBytes(32);
  const s1 = new CipherState(k);
  const s2 = new CipherState(k);
  s1.rekey();
  const ct = s1.encryptWithAd(new Uint8Array(0), utf8("x"));
  assert.throws(() => s2.decryptWithAd(new Uint8Array(0), ct));
});
