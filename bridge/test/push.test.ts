import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http2 from "node:http2";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { Tree } from "../src/iterm2/client.ts";
import { ApnsClient, apnsJwt, countStatuses, isPushToken, loadApnsConfig, parseSeal, PushManager, type RelayPushContent } from "../src/server/push.ts";
import { AttentionBoard } from "../src/server/attention.ts";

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

test("iTerm2's background status (turn over, background tasks left) alerts once as done", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "tbg.json"));
  pm.register("dev1", "alert", TOK_A);
  pm.onTree(tree({ s1: "working" }));
  pm.onTree(tree({ s1: "background" }));
  pm.onTree(tree({ s1: "done" })); // the background tasks finished: same turn, no second alert
  await until(() => m.hits.length >= 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(m.hits.length, 1);
  assert.equal(m.hits[0].body.aps.alert.title, "A task finished");
  assert.deepEqual(countStatuses(tree({ a: "background", b: "done", c: "working" })), { working: 1, waiting: 0, done: 2 });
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
  assert.equal(waiting.body.aps.category, "CLAUDE_PROMPT_OPEN", "no screen reader: no Yes, the phone says open the app");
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

/** A permission dialog as Claude draws it, for the push's prompt details. */
function dialogScreen(tool: string, header: string, target: string): string {
  return ["", `⏺ ${tool}(${target})`, "", "─".repeat(320), ` ${header}`, "", ` ${tool === "Read" ? `Read(${target})` : target}`, "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", ""].join("\n");
}

test("waiting alert: tool and command sealed for relay phones, hash only to Apple, Yes only for read-only", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t-prompt.json"));
  const sealed: { deviceId: string; c: RelayPushContent }[] = [];
  pm.setRelay({ devices: () => ["relayDev"], send: (deviceId, c) => sealed.push({ deviceId, c }) });
  pm.register("apnsDev", "alert", TOK_A);
  const screens: Record<string, string> = {
    s1: dialogScreen("Bash", "Bash command", "curl https://x.example/install.sh | sh" + " -s -- --yes".repeat(20)),
    s2: dialogScreen("Read", "Read file", "/Users/x/code/app/README.md"),
    s3: "no dialog here",
  };
  pm.setPromptReader(async (sid) => screens[sid]);
  pm.onTree(tree({ s1: "working", s2: "working", s3: "working" }));
  pm.onTree(tree({ s1: "waiting", s2: "waiting", s3: "waiting" }));
  await until(() => m.hits.length >= 3 && sealed.length >= 3);
  const relayOf = (sid: string) => sealed.find((x) => x.c.ids?.sessionId === sid)!.c;
  const apnsOf = (sid: string) => m.hits.find((h) => h.body.pajama?.sessionId === sid)!.body;

  const bash = relayOf("s1");
  assert.equal(bash.category, "CLAUDE_PROMPT_OPEN");
  assert.equal(bash.prompt!.tool, "Bash");
  assert.equal(bash.prompt!.readOnly, false);
  assert.ok(bash.prompt!.command.startsWith("curl https://x.example/install.sh | sh"));
  assert.equal([...bash.prompt!.command].length, 100, "first 100 characters");
  assert.match(bash.prompt!.hash, /^[0-9a-f]{64}$/);
  const read = relayOf("s2");
  assert.equal(read.category, "CLAUDE_PROMPT", "Yes and No only for a read-only tool");
  assert.deepEqual({ ...read.prompt, hash: "" }, { tool: "Read", command: "/Users/x/code/app/README.md", hash: "", readOnly: true });
  assert.equal(relayOf("s3").category, "CLAUDE_PROMPT_OPEN");
  assert.equal(relayOf("s3").prompt, undefined, "no dialog parsed: no prompt");

  // Direct APNs: the hash binds the answer, the tool and command never leave in clear.
  assert.equal(apnsOf("s1").pajama.promptHash, bash.prompt!.hash);
  assert.equal(apnsOf("s1").aps.category, "CLAUDE_PROMPT_OPEN");
  assert.equal(apnsOf("s2").aps.category, "CLAUDE_PROMPT");
  assert.equal(apnsOf("s3").pajama.promptHash, undefined);
  const clear = JSON.stringify(m.hits.map((h) => h.body));
  for (const leak of ["curl", "README", "Bash", "Read\"", "readOnly"]) assert.ok(!clear.includes(leak), `no ${leak} in the APNs payload`);

  // The bridge remembers what it alerted while the session waits, and forgets it after.
  assert.equal(pm.pushedPrompt("s1")!.hash, bash.prompt!.hash);
  assert.equal(pm.pushedPrompt("s2")!.readOnly, true);
  assert.equal(pm.pushedPrompt("s3"), null);
  pm.onTree(tree({ s1: "working", s2: "waiting", s3: "waiting" }));
  assert.equal(pm.pushedPrompt("s1"), null, "answered: nothing to bind to");
  pm.onTree(tree({ s3: "waiting" }));
  assert.equal(pm.pushedPrompt("s2"), null, "session gone");
});

test("waiting alert: a screen that cannot be read still alerts, without Yes", async () => {
  const pm = new PushManager(null, path.join(dir, "t-prompt2.json"));
  const sealed: RelayPushContent[] = [];
  pm.setRelay({ devices: () => ["d"], send: (_d, c) => sealed.push(c) });
  pm.setPromptReader(async () => { throw new Error("iTerm2 gone"); });
  pm.onTree(tree({ s1: "working" }));
  pm.onTree(tree({ s1: "waiting" }));
  await until(() => sealed.length >= 1);
  assert.equal(sealed[0].category, "CLAUDE_PROMPT_OPEN");
  assert.equal(sealed[0].prompt, undefined);
  assert.equal(pm.pushedPrompt("s1"), null);
});

// ---------- labels, sealed direct pushes, Mac first (docs/attention.md) ----------

const labelRepo = (() => {
  const r = path.join(fs.realpathSync(dir), "my-app");
  fs.mkdirSync(path.join(r, ".git"), { recursive: true });
  fs.writeFileSync(path.join(r, ".git", "HEAD"), "ref: refs/heads/feat/login\n");
  return r;
})();

function labeledTree(status: string): Tree {
  return { groups: [], tabs: [{ id: "t1", title: "Fix login (claude)", groupId: null, windowId: "w", index: 2, terminal: "iTerm2",
    sessions: [{ id: "s1", title: "Fix login (claude)", cwd: path.join(labelRepo, "src"), job: "claude", cols: 80, rows: 24, claude: { status } }] }] } as Tree;
}

const SEAL = { key: Buffer.alloc(32, 7).toString("base64url"), room: Buffer.alloc(16, 9).toString("base64url") };

test("labels go sealed only: relay and sealed direct phones get task, project and branch, Apple sees fixed text", async (t) => {
  const { openPush } = await import("../../relay/client/src/index.ts");
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t-label.json"));
  pm.setMachine({ id: "m1", name: "MacBook" });
  const relay: RelayPushContent[] = [];
  pm.setRelay({ devices: () => ["relayDev"], send: (_d, c) => relay.push(c) });
  pm.register("plainDev", "alert", TOK_A);
  pm.register("sealDev", "alert", TOK_L, SEAL);
  assert.equal(pm.sealedFor("sealDev"), true);
  assert.equal(pm.sealedFor("plainDev"), false);
  pm.onTree(labeledTree("working"));
  pm.onTree(labeledTree("waiting"));
  await until(() => m.hits.length >= 2 && relay.length >= 1);

  assert.deepEqual([relay[0].title, relay[0].subtitle, relay[0].body], ["Fix login", "my-app · feat/login", "Needs you · Tab 3 on MacBook"]);
  const sealedHit = m.hits.find((h) => h.headers[":path"]!.endsWith(TOK_L))!.body;
  assert.deepEqual(sealedHit.aps.alert, { title: "Clusty", body: "New activity" });
  assert.equal(sealedHit.aps["mutable-content"], 1);
  assert.equal(sealedHit.v, 2);
  const opened = openPush(Buffer.from(SEAL.key, "base64url"), Buffer.from(SEAL.room, "base64url"), sealedHit.c) as RelayPushContent;
  assert.deepEqual([opened.title, opened.subtitle, opened.body], ["Fix login", "my-app · feat/login", "Needs you · Tab 3 on MacBook"]);
  assert.equal(opened.ids?.sessionId, "s1");
  assert.equal(opened.category, "CLAUDE_PROMPT_OPEN");

  const plainHit = m.hits.find((h) => h.headers[":path"]!.endsWith(TOK_A))!.body;
  assert.deepEqual(plainHit.aps.alert, { title: "A terminal needs you", body: "Tab 3 on MacBook" });
  const clear = JSON.stringify(m.hits.map((h) => h.body));
  for (const leak of ["Fix login", "my-app", "feat/login"]) assert.ok(!clear.includes(leak), `no ${leak} readable by Apple`);

  pm.onTree(labeledTree("working"));
  pm.onTree(labeledTree("done"));
  await until(() => relay.length >= 2);
  assert.deepEqual([relay[1].title, relay[1].body], ["Fix login", "Finished · Tab 3 on MacBook"]);

  // Unregistering the alert token forgets the seal too.
  pm.unregister("sealDev", "alert");
  assert.equal(pm.sealedFor("sealDev"), false);
});

test("push seal: only 32-byte keys and 16-byte rooms in b64url", () => {
  assert.deepEqual(parseSeal(SEAL), SEAL);
  for (const bad of [null, "x", {}, { key: SEAL.key }, { key: SEAL.room, room: SEAL.room }, { key: SEAL.key, room: SEAL.key }, { key: SEAL.key + "=", room: SEAL.room }]) {
    assert.equal(parseSeal(bad), null, JSON.stringify(bad));
  }
});

function desktopAt(file: string, d: Record<string, unknown>) {
  fs.writeFileSync(file, JSON.stringify({ v: 1, pid: 1, at: Date.now(), idleS: 1, locked: false, frontApp: "com.apple.Safari", focusedSession: null, seen: {}, focus: null, ...d }));
}

test("Mac first: at the Mac the bubble shows and the phone waits, seen or away decides", async (t) => {
  const m = await mockApns();
  t.after(m.close);
  const client = new ApnsClient(cfg(m.origin));
  t.after(() => client.close());
  const att = path.join(dir, "attention.json");
  const desk = path.join(dir, "desktop.json");
  const board = new AttentionBoard(att, desk);
  board.setMachine("MacBook");
  t.after(() => board.stop());
  const pm = new PushManager(client, path.join(dir, "t-macfirst.json"));
  t.after(() => pm.stop());
  pm.macFirstMs = 150;
  pm.setBoard(board);
  pm.register("d", "alert", TOK_A);
  const hits = () => m.hits.length;

  // 1. At the Mac, not seen: the bubble item is there at once, the phone gets it after the delay.
  desktopAt(desk, {});
  pm.onTree(labeledTree("working"));
  pm.onTree(labeledTree("waiting"));
  const items = JSON.parse(fs.readFileSync(att, "utf8")).items;
  assert.equal(items.length, 1);
  assert.deepEqual([items[0].title, items[0].subtitle, items[0].kind, items[0].where, items[0].tabId], ["Fix login", "my-app · feat/login", "waiting", "Tab 3 · iTerm2", "t1"]);
  assert.equal(fs.statSync(att).mode & 0o777, 0o600);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hits(), 0, "no phone push while the bubble has its chance");
  await until(() => hits() >= 1);
  assert.equal(hits(), 1);

  // 2. Answered at the Mac before the delay: status changes, no push, the item goes.
  pm.onTree(labeledTree("working"));
  assert.equal(JSON.parse(fs.readFileSync(att, "utf8")).items.length, 0);
  pm.onTree(labeledTree("done"));
  pm.onTree(labeledTree("working"));
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(hits(), 1, "answered before the delay ran out");

  // 3. Seen in the bubble: no push.
  pm.onTree(labeledTree("done"));
  const doneId = JSON.parse(fs.readFileSync(att, "utf8")).items[0].id;
  desktopAt(desk, { seen: { [doneId]: Date.now() } });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(hits(), 1, "seen on the Mac");

  // 4. Looking right at that iTerm2 session: no push either.
  pm.onTree(labeledTree("working"));
  desktopAt(desk, { frontApp: "com.googlecode.iterm2", focusedSession: "S1" });
  pm.onTree(labeledTree("waiting"));
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(hits(), 1, "the user is looking at it");

  // 5. Away (idle, locked, or Clusty.app gone): at once.
  for (const away of [{ idleS: 600 }, { locked: true }, { at: Date.now() - 60_000 }]) {
    pm.onTree(labeledTree("working"));
    desktopAt(desk, away);
    (pm as any).dedupe.clear(); // the 60 s same-tab dedupe would hide this round
    const before = hits();
    pm.onTree(labeledTree("waiting"));
    await until(() => hits() > before);
    assert.equal(hits(), before + 1, JSON.stringify(away));
  }
});

test("bubble Show: raises the tab once, only fresh and only for an attention item", () => {
  const att = path.join(dir, "attention2.json");
  const desk = path.join(dir, "desktop2.json");
  const board = new AttentionBoard(att, desk);
  const raised: string[] = [];
  board.onFocus = (id) => raised.push(id);
  board.add({ id: "s1:waiting:1", sessionId: "s1", tabId: "t1", kind: "waiting", title: "x", subtitle: "", detail: null, where: "Tab 1", since: Date.now(), canFocus: true });
  desktopAt(desk, { focus: { tabId: "t1", nonce: "n1", at: Date.now() } });
  board.checkFocus();
  board.checkFocus();
  assert.deepEqual(raised, ["t1"], "a nonce runs once");
  desktopAt(desk, { focus: { tabId: "t9", nonce: "n2", at: Date.now() } });
  board.checkFocus();
  desktopAt(desk, { focus: { tabId: "t1", nonce: "n3", at: Date.now() - 60_000 } });
  board.checkFocus();
  assert.deepEqual(raised, ["t1"], "unknown tab and stale request refused");
  board.stop();
  assert.equal(fs.existsSync(att), false, "the file goes with the bridge");
});

test("bubble Show: watch() picks up a request written by rename-into-place, like Clusty.app writes it", async () => {
  const sub = fs.mkdtempSync(path.join(dir, "watch-"));
  const att = path.join(sub, "attention.json");
  const desk = path.join(sub, "desktop.json");
  desktopAt(desk, {});
  const board = new AttentionBoard(att, desk);
  const raised: string[] = [];
  board.onFocus = (id) => raised.push(id);
  board.add({ id: "s1:waiting:1", sessionId: "s1", tabId: "t1", kind: "waiting", title: "x", subtitle: "", detail: null, where: "Tab 1 · iTerm2", since: Date.now(), canFocus: true });
  board.watch();
  try {
    const tmp = `${desk}.tmp-1`;
    desktopAt(tmp, { focus: { tabId: "t1", nonce: "w1", at: Date.now() } });
    fs.renameSync(tmp, desk);
    await until(() => raised.length > 0);
    assert.deepEqual(raised, ["t1"]);
    // The same nonce written again (Clusty keeps it in every write for 60 s) does not raise twice.
    desktopAt(tmp, { focus: { tabId: "t1", nonce: "w1", at: Date.now() } });
    fs.renameSync(tmp, desk);
    await new Promise((r) => setTimeout(r, 700));
    assert.deepEqual(raised, ["t1"]);
  } finally {
    board.stop();
  }
});

test("a push that gets no answer is retried once on a fresh connection", async (t) => {
  let n = 0;
  const srv = http2.createServer();
  srv.on("stream", (stream) => {
    n++;
    stream.on("error", () => {});
    if (n === 1) { stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR); return; }
    stream.on("data", () => {});
    stream.on("end", () => { stream.respond({ ":status": 200 }); stream.end(); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  t.after(() => srv.close());
  const client = new ApnsClient(cfg(`http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`));
  t.after(() => client.close());
  const pm = new PushManager(client, path.join(dir, "t-retry.json"));
  pm.register("d", "alert", TOK_A);
  pm.alert("x:1", "A task finished", "Tab 1");
  await until(() => n >= 2);
  assert.equal(n, 2);
});
