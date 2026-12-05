import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isFullLogin, WHOIS_CACHE_MS, WhoisChecker } from "../src/server/tailscale.ts";

// Fake tailscale binary: prints the whois JSON stored in $FAKE_WHOIS and counts calls.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-ts-"));
const bin = path.join(dir, "tailscale");
const answer = path.join(dir, "whois.json");
const calls = path.join(dir, "calls");
fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${calls}"\ncat "${answer}"\n`, { mode: 0o755 });
function setWhois(login: string, opts: { tags?: string[]; stable?: string } = {}): void {
  fs.writeFileSync(answer, JSON.stringify({
    Node: { Name: "iphone.tail.ts.net.", StableID: opts.stable ?? "nSTABLE", Tags: opts.tags ?? [] },
    UserProfile: { LoginName: login },
  }));
}
const callCount = () => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0);

test("owner must be a full login", () => {
  assert.ok(isFullLogin("someone@example.com"));
  assert.equal(isFullLogin("someone@"), false);
  assert.equal(isFullLogin("someone"), false);
  assert.equal(isFullLogin(""), false);
  assert.equal(isFullLogin("o\u212aner@example.com"), false, "non-ASCII is refused");
});

test("whois compares the full login exactly, case-insensitive", async () => {
  let now = 0;
  const w = new WhoisChecker(bin, "Owner@Example.com", () => now);
  setWhois("owner@example.com");
  assert.equal((await w.allowed("100.64.0.2"))?.nodeId, "nSTABLE");
  for (const login of ["owner@example.com.evil.io", "owner@example.co", "owner@example.comx",
    "owner@example.com\u0000", " owner@example.com"]) {
    now += WHOIS_CACHE_MS;
    setWhois(login);
    assert.equal(await w.allowed("100.64.0.2"), null, login);
  }
  now += WHOIS_CACHE_MS;
  setWhois("owner@example.com", { tags: ["tag:server"] });
  assert.equal(await w.allowed("100.64.0.2"), null, "tagged nodes are refused");
  now += WHOIS_CACHE_MS;
  setWhois("owner@example.com", { stable: "" });
  assert.equal(await w.allowed("100.64.0.2"), null, "a node without StableID is refused");
});

test("Unicode case folding cannot fake the owner (U+212A KELVIN SIGN)", async () => {
  let now = 0;
  const w = new WhoisChecker(bin, "kate@example.com", () => now);
  assert.equal("\u212a".toLowerCase(), "k", "the trap this guards against");
  setWhois("\u212aate@example.com");
  assert.equal(await w.allowed("100.64.0.4"), null);
  now += WHOIS_CACHE_MS;
  setWhois("KATE@example.com");
  assert.ok(await w.allowed("100.64.0.4"), "ASCII case still folds");
});

test("a partial owner allows nobody", async () => {
  setWhois("owner@example.com");
  assert.equal(await new WhoisChecker(bin, "owner@").allowed("100.64.0.3"), null);
  assert.equal(await new WhoisChecker(bin, "").allowed("100.64.0.3"), null);
});

test("whois results are cached for 5 s only", async () => {
  let now = 1_000_000;
  const w = new WhoisChecker(bin, "owner@example.com", () => now);
  setWhois("owner@example.com");
  const c0 = callCount();
  await w.allowed("100.64.0.9");
  await w.allowed("100.64.0.9");
  assert.equal(callCount() - c0, 1);
  now += WHOIS_CACHE_MS;
  setWhois("someone-else@example.com");
  assert.equal(await w.allowed("100.64.0.9"), null, "a changed owner is seen after 5 s");
  assert.equal(callCount() - c0, 2);
});
