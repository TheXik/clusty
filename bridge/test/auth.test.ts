import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import {
  approveMessage, authMessage, checkPairMac, fromB64, pairingSas, pairMac, verifyApproval, newNonce, RateLimiter, sha256hex, TokenStore, verifyP256, x963ToKey,
} from "../src/server/auth.ts";
import { SoftDevice } from "./softdevice.ts";

const FP = "ab".repeat(32);

test("auth message format matches PLAN", () => {
  assert.equal(authMessage("N", FP, "D"), `pajama-auth-v1|N|${FP}|D`);
});

test("valid DER signature verifies", () => {
  const d = new SoftDevice();
  const nonce = newNonce();
  assert.ok(verifyP256(d.pubX963, authMessage(nonce, FP, "dev1"), d.authSig(nonce, FP, "dev1", "der")));
});

test("valid raw r||s signature verifies", () => {
  const d = new SoftDevice();
  const nonce = newNonce();
  const sig = d.authSig(nonce, FP, "dev1", "ieee-p1363");
  assert.equal(fromB64(sig).length, 64);
  assert.ok(verifyP256(d.pubX963, authMessage(nonce, FP, "dev1"), sig));
});

test("url-safe base64 signature verifies", () => {
  const d = new SoftDevice();
  const sig = Buffer.from(d.sign("hello"), "base64").toString("base64url");
  assert.ok(verifyP256(d.pubX963, "hello", sig));
});

test("signature over a different nonce, fp or device id fails", () => {
  const d = new SoftDevice();
  const sig = d.authSig("n1", FP, "dev1");
  assert.equal(verifyP256(d.pubX963, authMessage("n2", FP, "dev1"), sig), false);
  assert.equal(verifyP256(d.pubX963, authMessage("n1", "cd".repeat(32), "dev1"), sig), false);
  assert.equal(verifyP256(d.pubX963, authMessage("n1", FP, "dev2"), sig), false);
});

test("signature from another key fails", () => {
  const a = new SoftDevice();
  const b = new SoftDevice();
  assert.equal(verifyP256(a.pubX963, "m", b.sign("m")), false);
});

test("garbage signatures and keys fail closed", () => {
  const d = new SoftDevice();
  assert.equal(verifyP256(d.pubX963, "m", "!!!"), false);
  assert.equal(verifyP256(d.pubX963, "m", ""), false);
  assert.equal(verifyP256(d.pubX963, "m", Buffer.alloc(64).toString("base64")), false);
  assert.equal(verifyP256(Buffer.alloc(65, 4), "m", d.sign("m")), false);
  assert.throws(() => x963ToKey(Buffer.alloc(33)));
  const bad = Buffer.from(d.pubX963);
  bad[64] ^= 1; // point no longer on the curve
  assert.throws(() => x963ToKey(bad));
});

test("pairing HMAC covers all three keys in order", () => {
  const d = new SoftDevice();
  const o = new SoftDevice();
  const secret = crypto.randomBytes(32);
  const mac = d.pairMac(secret);
  assert.ok(checkPairMac(secret, d.keys, mac));
  assert.equal(checkPairMac(crypto.randomBytes(32), d.keys, mac), false);
  assert.equal(checkPairMac(secret, { ...d.keys, pubkey: o.pubX963 }, mac), false);
  assert.equal(checkPairMac(secret, { ...d.keys, approvalPubkey: o.approvalPubX963 }, mac), false);
  assert.equal(checkPairMac(secret, { ...d.keys, watchApprovalPubkey: o.watchPubX963 }, mac), false);
  assert.equal(checkPairMac(secret, { ...d.keys, pubkey: d.approvalPubX963, approvalPubkey: d.pubX963 }, mac), false, "order matters");
  assert.equal(checkPairMac(secret, d.keys, "short"), false);
  const old = crypto.createHmac("sha256", secret).update(d.pubX963).digest("base64");
  assert.equal(checkPairMac(secret, d.keys, old), false, "old single-key MAC is refused");
  const two = crypto.createHmac("sha256", secret).update(Buffer.concat([d.pubX963, d.approvalPubX963])).digest("base64");
  assert.equal(checkPairMac(secret, d.keys, two), false, "two-key MAC is refused");
});

test("SAS: 6 digits, defined exactly as in PLAN, changes with every input", () => {
  const d = new SoftDevice();
  const o = new SoftDevice();
  const secret = crypto.randomBytes(32);
  const sas = pairingSas(FP, d.keys, secret);
  assert.match(sas, /^\d{6}$/);
  const b = (x: Buffer) => x.toString("base64");
  const msg = `pajama-sas-v1|${FP}|${b(d.pubX963)}|${b(d.approvalPubX963)}|${b(d.watchPubX963)}|${secret.toString("base64url")}`;
  const h = crypto.createHash("sha256").update(msg).digest();
  assert.equal(sas, String(h.readUInt32BE(0) % 1_000_000).padStart(6, "0"));
  assert.equal(d.sas(FP, secret), sas);
  // Each variant collides with probability 1e-6, fine for a test.
  for (const v of [
    pairingSas("cd".repeat(32), d.keys, secret),
    pairingSas(FP, { ...d.keys, pubkey: o.pubX963 }, secret),
    pairingSas(FP, { ...d.keys, approvalPubkey: o.approvalPubX963 }, secret),
    pairingSas(FP, { ...d.keys, watchApprovalPubkey: o.watchPubX963 }, secret),
    pairingSas(FP, d.keys, crypto.randomBytes(32)),
  ]) assert.notEqual(v, sas);
});

test("fixed MAC and SAS vector for the iOS implementation (PLAN)", () => {
  const k = {
    pubkey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]),
    approvalPubkey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 2)]),
    watchApprovalPubkey: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 4)]),
  };
  const secret = Buffer.alloc(32, 3);
  assert.equal(pairMac(secret, k).toString("base64"), "UPzOrsMfWUb5+3hs03yuOhIEGk+0rFxZaUu84JWz6P4=");
  assert.equal(pairingSas("ab".repeat(32), k, secret), "778606");
});

test("approval message binds id, sha256 of action bytes and decision", () => {
  const bytes = Buffer.from('{"tool":"send_to_terminal","args":{"text":"ls"}}');
  assert.equal(approveMessage("a1", bytes, true), `pajama-approve-v1|a1|${sha256hex(bytes)}|true`);
  const d = new SoftDevice();
  const sig = d.approveSig("a1", bytes, true);
  assert.ok(verifyP256(d.approvalPubX963, approveMessage("a1", bytes, true), sig));
  assert.equal(verifyP256(d.approvalPubX963, approveMessage("a1", bytes, false), sig), false);
  assert.equal(verifyP256(d.approvalPubX963, approveMessage("a1", Buffer.from("rm -rf /"), true), sig), false);
  // The two keys are separate: an approval signed with the auth key fails against the approval key.
  assert.equal(verifyP256(d.approvalPubX963, approveMessage("a1", bytes, true), d.approveSig("a1", bytes, true, d.priv)), false);
});

test("verifyApproval: approval key any tier, watch key only tier <= 2, auth key never", () => {
  const d = new SoftDevice();
  const dev = { approvalPubkey: d.approvalPubX963.toString("base64"), watchApprovalPubkey: d.watchPubX963.toString("base64") };
  const bytes = Buffer.from("pajama-action-v1\nsend_to_terminal\n{}");
  const sig = (key: crypto.KeyObject, allow = true) => d.sign(approveMessage("a1", bytes, allow), "der", key);
  for (const tier of [1, 2, 3, undefined]) assert.ok(verifyApproval(dev, "approval", tier, "a1", bytes, true, sig(d.approvalPriv)), `approval tier ${tier}`);
  assert.ok(verifyApproval(dev, "watch", 1, "a1", bytes, true, sig(d.watchPriv)));
  assert.ok(verifyApproval(dev, "watch", 2, "a1", bytes, true, sig(d.watchPriv)));
  assert.equal(verifyApproval(dev, "watch", 3, "a1", bytes, true, sig(d.watchPriv)), false, "tier 3 needs the phone");
  assert.equal(verifyApproval(dev, "watch", undefined, "a1", bytes, true, sig(d.watchPriv)), false, "unknown tier is phone-only");
  assert.equal(verifyApproval(dev, "watch", 0, "a1", bytes, true, sig(d.watchPriv)), false);
  assert.equal(verifyApproval(dev, "approval", 1, "a1", bytes, true, sig(d.watchPriv)), false, "watch sig is not an approval sig");
  assert.equal(verifyApproval(dev, "watch", 1, "a1", bytes, true, sig(d.approvalPriv)), false, "kind and key must match");
  assert.equal(verifyApproval(dev, "approval", 1, "a1", bytes, true, sig(d.priv)), false, "auth key never approves");
  assert.equal(verifyApproval(dev, "approval", 1, "a1", bytes, false, sig(d.approvalPriv, true)), false, "allow is signed");
  assert.equal(verifyApproval({}, "approval", 1, "a1", bytes, true, sig(d.approvalPriv)), false, "legacy device");
  assert.equal(verifyApproval(dev, "approval", 1, "a1", bytes, true, 42), false);
});

test("rate limiter blocks after 5 failures per minute per ip", () => {
  let now = 0;
  const rl = new RateLimiter(5, 60_000, () => now);
  for (let i = 0; i < 4; i++) rl.fail("1.1.1.1");
  assert.equal(rl.blocked("1.1.1.1"), false);
  rl.fail("1.1.1.1");
  assert.equal(rl.blocked("1.1.1.1"), true);
  assert.equal(rl.blocked("2.2.2.2"), false);
  now = 60_001;
  assert.equal(rl.blocked("1.1.1.1"), false);
});

test("session tokens expire after 10 minutes and can be revoked", () => {
  let now = 1000;
  const ts = new TokenStore(10 * 60_000, () => now);
  const { token, expiresAt } = ts.issue("dev1");
  assert.equal(expiresAt, 1000 + 600_000);
  assert.equal(ts.check(token)?.deviceId, "dev1");
  assert.equal(ts.check("nope"), null);
  now += 600_000;
  assert.equal(ts.check(token), null);
  const t2 = ts.issue("dev2").token;
  ts.revokeDevice("dev2");
  assert.equal(ts.check(t2), null);
  // token.refresh: the old token gets a 30 s grace, then dies. revoke() without grace kills at once.
  const t3 = ts.issue("dev3").token;
  ts.revoke(t3, 30_000);
  assert.ok(ts.check(t3));
  now += 30_000;
  assert.equal(ts.check(t3), null);
  const t4 = ts.issue("dev3").token;
  ts.revoke(t4);
  assert.equal(ts.check(t4), null);
});

test("mac challenges: approval key only, single use, 30 s, bound to device and action", async () => {
  const { MacChallenges, macMessage } = await import("../src/server/auth.ts");
  let now = 1_000_000;
  const mc = new MacChallenges(() => now);
  const d = new SoftDevice();
  const dev = { approvalPubkey: d.approvalPubX963.toString("base64") };
  const sign = (id: string, nonce: string, action: "clipboard.get" | "screenshot", key = d.approvalPriv) => d.sign(macMessage(id, nonce, action), "der", key);
  assert.equal(macMessage("C", "N", "screenshot"), "pajama-mac-v1|C|N|screenshot");

  const a = mc.issue("dev1", "screenshot");
  assert.equal(a.expiresAt, now + 30_000);
  assert.ok(mc.verify(dev, "dev1", "screenshot", a.challengeId, sign(a.challengeId, a.nonce, "screenshot")));
  assert.equal(mc.verify(dev, "dev1", "screenshot", a.challengeId, sign(a.challengeId, a.nonce, "screenshot")), false, "single use");

  const b = mc.issue("dev1", "screenshot");
  assert.equal(mc.verify(dev, "dev1", "screenshot", b.challengeId, sign(b.challengeId, b.nonce, "screenshot", d.watchPriv)), false, "watch key never");
  assert.equal(mc.verify(dev, "dev1", "screenshot", b.challengeId, sign(b.challengeId, b.nonce, "screenshot")), false, "a failed try burns the challenge");
  const e = mc.issue("dev1", "screenshot");
  assert.equal(mc.verify(dev, "dev1", "screenshot", e.challengeId, sign(e.challengeId, e.nonce, "screenshot", d.priv)), false, "auth key never");

  const f = mc.issue("dev1", "clipboard.get");
  assert.equal(mc.verify(dev, "dev1", "screenshot", f.challengeId, sign(f.challengeId, f.nonce, "screenshot")), false, "action bound");
  const g = mc.issue("dev1", "clipboard.get");
  assert.equal(mc.verify(dev, "dev2", "clipboard.get", g.challengeId, sign(g.challengeId, g.nonce, "clipboard.get")), false, "device bound");
  const h = mc.issue("dev1", "clipboard.get");
  now += 30_000;
  assert.equal(mc.verify(dev, "dev1", "clipboard.get", h.challengeId, sign(h.challengeId, h.nonce, "clipboard.get")), false, "expires after 30 s");
  const i = mc.issue("dev1", "clipboard.get");
  mc.revokeDevice("dev1");
  assert.equal(mc.verify(dev, "dev1", "clipboard.get", i.challengeId, sign(i.challengeId, i.nonce, "clipboard.get")), false, "revoke drops open challenges");
  assert.equal(mc.verify({}, "dev1", "clipboard.get", "x", "y"), false, "legacy device without approval key");
});

test("approvals: single use, expire, cancel and sweep", async () => {
  const { ApprovalBook } = await import("../src/server/auth.ts");
  let now = 1_000;
  const book = new ApprovalBook(() => now);
  const bytes = Buffer.from("pajama-action-v1\nclose_tab\n{}");
  book.add("a1", { bytes, expiresAt: 61_000, tier: 3 });
  assert.equal(book.peek("a1")?.tier, 3);
  book.consume("a1");
  assert.equal(book.peek("a1"), null, "replaying an approved id finds nothing");
  book.add("a2", { bytes, expiresAt: 61_000 });
  now = 61_001;
  assert.equal(book.peek("a2"), null, "expired");
  assert.equal(book.size, 0, "an expired approval is dropped on lookup");
  book.add("a3", { bytes, expiresAt: 100_000 });
  book.cancel("a3");
  assert.equal(book.peek("a3"), null, "cancelled by the agent");
  book.add("a4", { bytes, expiresAt: 70_000 });
  book.add("a5", { bytes, expiresAt: 200_000 });
  now = 80_000;
  book.sweep();
  assert.equal(book.size, 1);
  assert.ok(book.peek("a5"));
});
