import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkPairMac } from "../src/server/auth.ts";
import { DeviceRegistry } from "../src/server/devices.ts";
import { activePairingSecret, codeMatches, consumePairing, createPairing, PAIR_TTL_S } from "../src/server/pairing.ts";
import { SoftDevice } from "./softdevice.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-test-"));
const target = { host: "mac.example.ts.net", ip: "100.64.0.1", port: 7878, fp: "ab".repeat(32) };

test("pair URL carries every PLAN field and a 32-byte secret", () => {
  const file = path.join(tmp, "p1.json");
  const now = 1_700_000_000;
  const { url, exp } = createPairing(target, file, now);
  const u = new URL(url);
  assert.equal(u.protocol, "pajama:");
  assert.equal(u.host, "pair");
  assert.equal(u.searchParams.get("h"), target.host);
  assert.equal(u.searchParams.get("ip"), target.ip);
  assert.equal(u.searchParams.get("p"), "7878");
  assert.equal(u.searchParams.get("fp"), target.fp);
  assert.equal(Number(u.searchParams.get("exp")), now + PAIR_TTL_S);
  assert.equal(exp, now + 300);
  const s = Buffer.from(u.searchParams.get("s")!, "base64url");
  assert.equal(s.length, 32);
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
});

test("secret in the file matches the QR and verifies a device HMAC", () => {
  const file = path.join(tmp, "p2.json");
  const now = Math.floor(Date.now() / 1000);
  const { url } = createPairing(target, file, now);
  const secret = Buffer.from(new URL(url).searchParams.get("s")!, "base64url");
  const active = activePairingSecret(file, now);
  assert.ok(active && active.equals(secret));
  const d = new SoftDevice();
  assert.ok(checkPairMac(active!, d.keys, d.pairMac(secret)));
});

test("pairing expires after 5 minutes and is single use", () => {
  const file = path.join(tmp, "p3.json");
  const now = 1_700_000_000;
  createPairing(target, file, now);
  assert.ok(activePairingSecret(file, now + 299));
  assert.equal(activePairingSecret(file, now + 301), null);
  assert.equal(fs.existsSync(file), false);
  createPairing(target, file, now);
  consumePairing(file);
  assert.equal(activePairingSecret(file, now), null);
});

test("device registry adds, finds and revokes, file stays 0600", () => {
  const file = path.join(tmp, "devices.json");
  const reg = new DeviceRegistry(file);
  const d = new SoftDevice();
  const dev = reg.add({ name: "Lukas iPhone\n", ...d.keys, node: "iphone.ts.net", nodeId: "nTEST" });
  assert.equal(dev.name, "Lukas iPhone");
  assert.equal(Buffer.from(dev.pubkey, "base64").length, 65);
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
  assert.ok(new DeviceRegistry(file).get(dev.deviceId));
  assert.equal(reg.remove("does-not-exist"), null);
  assert.equal(reg.remove(dev.deviceId.slice(0, 8))?.deviceId, dev.deviceId);
  assert.equal(new DeviceRegistry(file).get(dev.deviceId), undefined);
});

test("the Mac user must type the phone's 6 digits, a stray y or Enter never confirms", () => {
  assert.ok(codeMatches("778606", "778606"));
  assert.ok(codeMatches("778 606", "778606"));
  assert.ok(codeMatches(" 778606\n", "778606"));
  for (const t of ["y", "yes", "", "\n", "y778606", "77860", "7786066", "778607", "１２３４５６"]) assert.equal(codeMatches(t, "778606"), false, JSON.stringify(t));
  assert.equal(codeMatches("123456", "12345"), false);
});
