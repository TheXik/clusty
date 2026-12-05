import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Tree } from "../src/iterm2/client.ts";
import { ApnsClient, apnsJwt, isPushToken, loadApnsConfig, PushManager } from "../src/server/push.ts";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-push-"));
const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
const p8 = path.join(dir, "AuthKey_TEST.p8");
fs.writeFileSync(p8, privateKey.export({ type: "pkcs8", format: "pem" }));
const TOK_A = "a".repeat(64);
const TOK_L = "b".repeat(64);

interface Hit { headers: http2.IncomingHttpHeaders; body: any }

/** h2c mock of api.push.apple.com. `answer` picks the status/reason per request. */
async function mockApns(answer: (h: Hit) => { status: number; reason?: string } = () => ({ status: 200 })) {
  const hits: Hit[] = [];
  const srv = http2.createServer();
  srv.on("stream", (stream, headers) => {
    let b = "";
    stream.on("data", (d) => (b += d));
    stream.on("end", () => {
      const hit = { headers, body: JSON.parse(b) };
      hits.push(hit);
      const a = answer(hit);
      stream.respond({ ":status": a.status, "content-type": "application/json" });
      stream.end(a.reason ? JSON.stringify({ reason: a.reason }) : "");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
  return { hits, origin, close: () => srv.close() };
}

const cfg = (origin: string) => ({ keyId: "ABCDE12345", teamId: "Y2JC2VK9VP", p8Path: p8, bundleId: "com.lukashellesch.pajama", env: "development" as const, origin });
const until = async (cond: () => boolean) => { for (let i = 0; i < 250 && !cond(); i++) await new Promise((r) => setTimeout(r, 10)); };

function tree(statuses: Record<string, string | null>): Tree {
  return {
    groups: [],
    tabs: Object.entries(statuses).map(([sid, st], i) => ({
      id: String(i), title: `tab ${sid}\u0007`, groupId: null, windowId: "w", index: i,
      sessions: [{ id: sid, title: "s", cwd: null, job: "claude", cols: 80, rows: 24, claude: st ? { status: st as any } : null }],
    })),
  };
}

test("JWT is ES256 with kid and iss, and verifies with the key's public half", () => {
  const jwt = apnsJwt("ABCDE12345", "Y2JC2VK9VP", privateKey, 1_700_000_000);
  const [h, b, s] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "ES256", kid: "ABCDE12345" });
  assert.deepEqual(JSON.parse(Buffer.from(b, "base64url").toString()), { iss: "Y2JC2VK9VP", iat: 1_700_000_000 });
  assert.ok(crypto.verify("sha256", Buffer.from(`${h}.${b}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url")));
});

test("missing or invalid apns.json disables push without throwing", () => {
  assert.equal(loadApnsConfig(path.join(dir, "nope.json")), null);
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, JSON.stringify({ keyId: "x", teamId: "Y2JC2VK9VP", p8Path: p8, bundleId: "b", env: "development" }));
  assert.equal(loadApnsConfig(bad), null);
  const nokey = path.join(dir, "nokey.json");
  fs.writeFileSync(nokey, JSON.stringify({ keyId: "ABCDE12345", teamId: "Y2JC2VK9VP", p8Path: path.join(dir, "missing.p8"), bundleId: "com.x", env: "development" }));
  assert.equal(loadApnsConfig(nokey), null);
  const good = path.join(dir, "good.json");
  fs.writeFileSync(good, JSON.stringify({ keyId: "ABCDE12345", teamId: "Y2JC2VK9VP", p8Path: p8, bundleId: "com.lukashellesch.pajama", env: "development", origin: "http://evil" }));
  assert.equal(loadApnsConfig(good)?.origin, undefined, "the APNs host cannot be redirected from the config file");
  const off = new PushManager(null, path.join(dir, "t0.json"));
  off.register("d", "alert", TOK_A);
  off.onTree(tree({ s1: "working" }));
  off.onTree(tree({ s1: "waiting" }));
  assert.equal(off.enabled, false);
  assert.ok(isPushToken(TOK_A) && !isPushToken("zz") && !isPushToken("a".repeat(63)));
});

test("working->waiting and working->done alert with the tab title only, first tree never alerts", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t1.json"));
  pm.register("dev1", "alert", TOK_A);
  pm.onTree(tree({ s1: "working", s2: "working", s3: "idle" })); // primes, no alert even though s1 works
  pm.onTree(tree({ s1: "waiting", s2: "done", s3: "waiting" })); // s3 was idle -> no alert
  await until(() => m.hits.length >= 2);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(m.hits.length, 2);
  const waiting = m.hits.find((h) => h.body.aps.alert.title === "A terminal needs you")!;
  assert.equal(waiting.headers[":path"], `/3/device/${TOK_A}`);
  assert.equal(waiting.headers["apns-topic"], "com.lukashellesch.pajama");
  assert.equal(waiting.headers["apns-push-type"], "alert");
  assert.match(String(waiting.headers.authorization), /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.equal(waiting.body.aps.alert.body, "Tab 1", "fixed text, never the program-set tab title");
  assert.deepEqual(waiting.body.pajama, { sessionId: "s1", tabId: "0" });
  assert.equal(waiting.body.aps.category, "CLAUDE_PROMPT", "the phone adds Yes and No buttons");
  const done = m.hits.find((h) => h.body.aps.alert.title === "A task finished")!;
  assert.equal(done.body.aps.category, undefined, "a finished task has no buttons");
  assert.equal(done.headers["apns-collapse-id"], "pajama-done");
  assert.ok(!JSON.stringify(m.hits.map((h) => h.body)).includes("tab s"), "no tab title anywhere in the payload");
});

test("machine label: fixed wording plus the bridge's own name, ids in the payload", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t-machine.json"));
  pm.setMachine({ id: "ab12cd34ef56ab12", name: "Devbox" });
  pm.register("dev1", "alert", TOK_A);
  pm.onTree(tree({ s1: "working" }));
  pm.onTree(tree({ s1: "waiting" }));
  pm.onApprovalPending("ap-1", 0);
  await until(() => m.hits.length >= 2);
  const waiting = m.hits.find((h) => h.body.aps.alert.title === "A terminal needs you")!;
  assert.equal(waiting.body.aps.alert.body, "Tab 1 on Devbox");
  assert.deepEqual(waiting.body.pajama, { sessionId: "s1", tabId: "0", machineId: "ab12cd34ef56ab12", machineName: "Devbox" });
  const ap = m.hits.find((h) => h.body.aps.alert.title === "Yap Lord on Devbox needs your OK")!;
  assert.deepEqual(ap.body.pajama, { machineId: "ab12cd34ef56ab12", machineName: "Devbox" });
});

test("per-device rate limit and de-duplication, dead tokens dropped, revoke clears everything", async (t) => {
  const m = await mockApns((h) => (h.headers[":path"] === `/3/device/${"c".repeat(64)}` ? { status: 410, reason: "Unregistered" } : { status: 200 }));
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const file = path.join(dir, "t2.json");
  const pm = new PushManager(client, file);
  pm.register("dev1", "alert", TOK_A);
  for (let i = 0; i < 10; i++) pm.alert(`waiting:s${i}`, "A terminal needs you", "x");
  pm.alert("waiting:s0", "dup", "x"); // same key inside 60 s
  await until(() => m.hits.length >= 6);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(m.hits.length, 6, "6 alerts per device per minute");

  pm.register("dev2", "alert", "c".repeat(64));
  pm.alert("approval:a1", "Yap Lord needs your OK", "x");
  await until(() => !JSON.parse(fs.readFileSync(file, "utf8")).dev2);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).dev2, undefined, "410 Unregistered removes the token");

  pm.revokeDevice("dev1");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("approval alert only when no phone is connected", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t3.json"));
  pm.register("dev1", "alert", TOK_A);
  pm.onApprovalPending("a1", 1);
  pm.onApprovalPending("a2", 0);
  await until(() => m.hits.length >= 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(m.hits.length, 1);
  assert.equal(m.hits[0].body.aps.alert.title, "Yap Lord needs your OK");
  assert.ok(!JSON.stringify(m.hits[0].body).includes("a2"), "no approval content in the push");
});

test("Live Activity: counts pushed on change, coalesced to one per 10 s", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t4.json"));
  t.after(() => pm.stop());
  pm.register("dev1", "liveactivity", TOK_L);
  pm.onTree(tree({ s1: "working", s2: "waiting" }));
  pm.onTree(tree({ s1: "working", s2: "working" }));
  pm.onTree(tree({ s1: "done", s2: "working" }));
  await until(() => m.hits.length >= 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(m.hits.length, 1, "later changes wait for the 10 s window");
  const h = m.hits[0];
  assert.equal(h.headers["apns-push-type"], "liveactivity");
  assert.equal(h.headers["apns-topic"], "com.lukashellesch.pajama.push-type.liveactivity");
  assert.equal(h.headers["apns-priority"], "5");
  assert.equal(h.body.aps.event, "update");
  assert.deepEqual(h.body.aps["content-state"], { working: 1, waiting: 1, done: 0 });
});
