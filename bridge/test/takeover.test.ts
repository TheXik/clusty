// Takeover of one Chrome tab (docs/ROUND7.md Part B, security review 2026-11-20): policy, mapping,
// the manager's rules and the socket peer checks, with a fake Clusty extension on a real temp unix
// socket and the real installed native host. Never touches Chrome, ~/.pajama or port 7878.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pj-to-")));
process.env.PAJAMA_HOME = path.join(root, "home");
process.env.PAJAMA_AGENT = "echo";

const cdp = await import("../src/takeover/cdp.ts");
const { TakeoverManager, takeoverMessage, cleanLabel } = await import("../src/takeover/manager.ts");
const { Peer, MsgDecoder, encodeMsg } = await import("../src/takeover/link.ts");
const { extensionIdFromKey, extensionId, extensionOrigin, installHost, atomicWrite, installedHost, installedExtension, loadHostPolicy, tokenFile } = await import("../src/takeover/install.ts");
const { initLog } = await import("../src/log.ts");
const { DeviceRegistry } = await import("../src/server/devices.ts");
const { SoftDevice } = await import("./softdevice.ts");
const policy = await import("../../chrome/clusty-takeover/policy.js");

initLog({ echo: false });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let sockN = 0;
const sockPath = () => path.join(root, `s${++sockN}`, "takeover.sock");
const hmac = (key: Buffer, msg: string) => crypto.createHmac("sha256", key).update(msg).digest("hex");

/** A tiny but valid JPEG header (SOF0 32x16) followed by filler. */
function fakeJpeg(w = 32, h = 16, fill = 0): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03]), Buffer.alloc(40, fill)]);
}

const TAB = { tabId: 7, origin: "https://accounts.example.com", title: "Sign in\u202e\u0007 now", width: 800, height: 600, otherDebugger: false };
interface FakeExt { peer: InstanceType<typeof Peer>; calls: any[]; frame(sid: string, jpeg?: Buffer): void }
/** Plays Clusty behind a native host: token handshake, then tab.info/start/cdp/focus with policy.js checks. */
async function fakeExtension(sock: string, tokenPath: string, o: { origin?: string; tab?: typeof TAB; badProof?: boolean } = {}): Promise<FakeExt> {
  const s = net.connect(sock);
  await once(s, "connect");
  const peer = new Peer(s);
  const calls: any[] = [];
  const token = fs.existsSync(tokenPath) ? Buffer.from(fs.readFileSync(tokenPath, "utf8")) : Buffer.alloc(32);
  const nonce = crypto.randomBytes(32).toString("hex");
  peer.send({ t: "hello", role: "extension", origin: o.origin ?? "", nonce, proof: o.badProof ? "00".repeat(32) : hmac(token, `host|${nonce}`) });
  peer.on("message", (m: any) => {
    calls.push(m);
    if (m.rid === undefined) return;
    const ok = (body = {}) => peer.send({ t: "reply", rid: m.rid, ok: true, ...body });
    const no = (error: string) => peer.send({ t: "reply", rid: m.rid, ok: false, error });
    if (m.t === "tab.info") return ok({ tab: o.tab ?? TAB });
    if (m.t === "start") return ok({});
    if (m.t === "focus") return ok({ kind: "password" });
    if (m.t === "cdp") return policy.INPUT_METHODS.includes(m.method as never) && policy.inputAllowed(m.method, m.params) ? ok() : no("refused");
    no("unknown");
  });
  await sleep(60);
  return {
    peer, calls,
    frame: (sid, jpeg = fakeJpeg()) => peer.send({ t: "frame", sid, data: jpeg.toString("base64"), meta: { deviceWidth: 800, deviceHeight: 600, offsetTop: 0, pageScaleFactor: 1 } }),
  };
}

function viewer(deviceId = "devA") {
  const msgs: any[] = [];
  const frames: Buffer[] = [];
  return { deviceId, authed: true, msgs, frames, ws: { readyState: 1, bufferedAmount: 0, send: (b: Buffer, _o: unknown, cb?: () => void) => { frames.push(b); cb?.(); } }, send: (o: unknown) => msgs.push(o) };
}

/** A manager with a trusting peer check (process checks have their own tests) and a fake extension. */
async function setup(opts: Record<string, unknown> = {}, tab = TAB) {
  const sp = sockPath();
  const tokenPath = path.join(path.dirname(sp), "takeover", "bridge.token");
  const views: ReturnType<typeof viewer>[] = [];
  const pushes: string[][] = [];
  const signed: string[] = [];
  const m = new TakeoverManager({
    verifyAccept: (_v, message, sig) => { signed.push(message); return sig === "good"; },
    eligible: (v) => v.authed,
    viewers: () => views,
    push: (k, t, b) => pushes.push([k, t, b]),
  }, { sockPath: sp, tokenPath, focusDelayMs: 10, offersPerMin: 1000, checkPeer: async () => null, ...opts });
  await m.start();
  const ext = await fakeExtension(sp, tokenPath, { tab });
  return { m, ext, views, pushes, sp, tokenPath, signed };
}
const cliOffer = (m: InstanceType<typeof TakeoverManager>, o: Record<string, unknown> = {}) => m.offer({ via: "cli", ...o });

/** Takeover is a macOS feature (IS_MAC in server.ts, lsof peer checks, Chrome codesign), PLAN.md "Takeover". */
const MAC_ONLY = process.platform !== "darwin" && "Chrome takeover is macOS only";

test("allowlist: one policy for bridge and extension, exact params, nothing else passes", () => {
  assert.deepEqual([...cdp.ALLOWED_METHODS], [...policy.ALLOWED_METHODS]);
  for (const bad of ["Runtime.enable", "Network.enable", "Network.getCookies", "Storage.getCookies", "Emulation.setDeviceMetricsOverride", "Page.navigate", "Target.attachToTarget", "DOM.getDocument", "Input.dispatchTouchEvent"]) {
    assert.equal(policy.cdpAllowed(bad, {}), false, bad);
    assert.equal(cdp.bridgeAllowed({ method: bad as never, params: {} }), false, bad);
  }
  // Page.* and the probe stay inside the extension: the bridge never asks for them.
  for (const p of ["Page.startScreencast", "Page.captureScreenshot", "Runtime.evaluate", "Page.createIsolatedWorld"]) assert.equal(cdp.bridgeAllowed({ method: p as never, params: {} }), false);
  const meta = { deviceW: 800, deviceH: 600, offsetTop: 0 };
  const built = [...cdp.tapCommands(0.5, 0.5, meta)!, cdp.scrollCommand(0.1, 0.9, -120, meta)!, ...cdp.KEY_NAMES.flatMap((k) => cdp.keyCommands(k)!), cdp.textCommand("héllo wörld 🙂")!, cdp.composeCommand("にほ", 0, 2)!];
  for (const c of built) assert.ok(cdp.bridgeAllowed(c) && policy.cdpAllowed(c.method, c.params), `${c.method} ${JSON.stringify(c.params)}`);
  // Exact key sets: no modifiers but shift, no commands, one click, no IME replacement.
  const enter = cdp.keyCommands("Enter")![0].params;
  const tap = cdp.tapCommands(0.5, 0.5, meta)![0].params;
  const refused: [string, Record<string, unknown>][] = [
    ["Input.dispatchKeyEvent", { ...enter, modifiers: 2 }], ["Input.dispatchKeyEvent", { ...enter, commands: ["selectAll"] }],
    ["Input.dispatchKeyEvent", { ...enter, key: "a", code: "KeyA", windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, text: "a", unmodifiedText: "a" }],
    ["Input.dispatchKeyEvent", { ...cdp.keyCommands("Tab")![0].params, text: "\t" }],
    ["Input.dispatchMouseEvent", { ...tap, clickCount: 2 }], ["Input.dispatchMouseEvent", { ...tap, button: "right" }], ["Input.dispatchMouseEvent", { ...tap, modifiers: 4 }],
    ["Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }],
    ["Input.imeSetComposition", { text: "ab", selectionStart: 0, selectionEnd: 1, replacementStart: 0, replacementEnd: 5 }],
    ["Input.insertText", { text: "a\u0000" }], ["Input.insertText", { text: "x".repeat(257) }], ["Input.insertText", { text: "ok", extra: 1 }],
  ];
  for (const [m, p] of refused) assert.equal(policy.cdpAllowed(m, p), false, `${m} ${JSON.stringify(p)}`);
  assert.equal(policy.cdpAllowed("Input.dispatchKeyEvent", { ...enter, modifiers: 8 }), true, "shift is fine");
  // The focus probe: only the fixed expression, only in a given (isolated) context, only our world.
  const probe = { expression: policy.FOCUS_PROBE, contextId: 5, returnByValue: true, silent: true };
  assert.equal(policy.cdpAllowed("Runtime.evaluate", probe), true);
  assert.equal(policy.cdpAllowed("Runtime.evaluate", { ...probe, contextId: undefined }), false, "never the main world");
  assert.equal(policy.cdpAllowed("Runtime.evaluate", { ...probe, expression: "document.cookie" }), false);
  assert.equal(policy.cdpAllowed("Runtime.evaluate", { ...probe, includeCommandLineAPI: true }), false);
  assert.equal(policy.cdpAllowed("Page.createIsolatedWorld", { frameId: "F", worldName: policy.ISOLATED_WORLD, grantUniveralAccess: false }), true);
  assert.equal(policy.cdpAllowed("Page.createIsolatedWorld", { frameId: "F", worldName: policy.ISOLATED_WORLD, grantUniveralAccess: true }), false);
  assert.doesNotMatch(policy.FOCUS_PROBE, /\.value|cookie|localStorage|fetch|XMLHttpRequest|innerText|textContent/);
});

test("origins: Public Suffix List with port, http only on loopback, same rules on both sides", () => {
  const vectors: [unknown, string | null][] = [
    ["https://accounts.google.com/signin?x=1", "https://accounts.google.com"], ["http://127.0.0.1:5173/a", "http://127.0.0.1:5173"],
    ["http://example.com/", null], ["chrome://settings", null], ["file:///etc/passwd", null], ["javascript:alert(1)", null], ["about:blank", null], [42, null],
  ];
  for (const [u, o] of vectors) assert.equal(cdp.originOf(u), o, String(u));
  const same: [string, string, boolean][] = [
    ["https://accounts.google.com", "https://google.com", true], ["https://login.example.co.uk", "https://www.example.co.uk", true],
    ["https://evil-google.com", "https://google.com", false], ["https://example.co.uk", "https://other.co.uk", false],
    ["https://evil.github.io", "https://me.github.io", false], ["https://a.vercel.app", "https://b.vercel.app", false],
    ["https://a.s3.amazonaws.com", "https://b.s3.amazonaws.com", false], ["https://x.blogspot.com", "https://y.blogspot.com", false],
    ["https://google.com", "http://google.com", false], ["https://google.com:8443", "https://accounts.google.com", false],
    ["https://google.com:8443", "https://a.google.com:8443", true], ["http://127.0.0.1:1", "http://127.0.0.1:2", false],
  ];
  for (const [a, b, want] of same) assert.equal(cdp.sameSite(a, b), want, `${a} ${b}`);
  assert.equal(cdp.siteLabel("https://accounts.google.co.uk"), "google.co.uk");
  assert.equal(cdp.siteLabel("https://me.github.io"), "me.github.io");
  assert.equal(cdp.siteLabel("http://127.0.0.1:5173"), "127.0.0.1:5173");
  assert.equal(policy.registrableDomain("github.io"), null, "a public suffix has no site");
  assert.equal(policy.registrableDomain("www.ck"), "www.ck", "exception rule");
  assert.deepEqual(cdp.allowedOrigins("https://a.example.com", ["https://sso.example.com", "https://evil.com", "chrome://x"]), ["https://a.example.com", "https://sso.example.com"]);
});

test("coordinate mapping: x = nx*deviceW, y = ny*deviceH - offsetTop, bad points refused", () => {
  const m = { deviceW: 1280, deviceH: 720, offsetTop: 0 };
  assert.deepEqual(cdp.mapPoint(0, 0, m), { x: 0, y: 0 });
  assert.deepEqual(cdp.mapPoint(0.5, 0.25, m), { x: 640, y: 180 });
  assert.deepEqual(cdp.mapPoint(1, 1, m), { x: 1280, y: 720 });
  assert.deepEqual(cdp.mapPoint(0.5, 0.5, { deviceW: 400, deviceH: 800, offsetTop: 56 }), { x: 200, y: 344 });
  assert.deepEqual(cdp.mapPoint(0.5, 0.01, { deviceW: 400, deviceH: 800, offsetTop: 56 }), { x: 200, y: 0 }, "never above the page");
  for (const [x, y] of [[-0.1, 0.5], [1.1, 0.5], [NaN, 0.5], ["0.5", 0.5], [0.5, Infinity], [null, 0]]) assert.equal(cdp.mapPoint(x, y, m), null);
  assert.equal(cdp.mapPoint(0.5, 0.5, null), null, "no frame yet, no tap");
  const tap = cdp.tapCommands(0.25, 0.5, m)!;
  assert.deepEqual(tap.map((c) => c.params.type), ["mousePressed", "mouseReleased"]);
  assert.deepEqual([tap[0].params.x, tap[0].params.y, tap[0].params.button, tap[0].params.clickCount], [320, 360, "left", 1]);
  assert.equal(cdp.scrollCommand(0.5, 0.5, 99999, m)!.params.deltaY, 5000, "clamped");
  assert.equal(cdp.scrollCommand(0.5, 0.5, "10", m), null);
});

test("key mapping: VK 8, 13, 9, 27, 37 to 40, keyDown plus keyUp, only Enter carries text", () => {
  const want: Record<string, number> = { Backspace: 8, Enter: 13, Tab: 9, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40 };
  for (const [name, vk] of Object.entries(want)) {
    const c = cdp.keyCommands(name)!;
    assert.equal(c.length, 2);
    assert.match(String(c[0].params.type), /^(keyDown|rawKeyDown)$/);
    assert.equal(c[1].params.type, "keyUp");
    assert.equal(c[0].params.windowsVirtualKeyCode, vk);
    assert.equal(c[0].params.text, name === "Enter" ? "\r" : undefined);
  }
  for (const bad of ["a", "Delete", "F5", "Meta", "enter", "", null, 13, "constructor", "__proto__"]) assert.equal(cdp.keyCommands(bad), null, String(bad));
  assert.equal(cdp.textCommand("x".repeat(256))?.params.text, "x".repeat(256));
  assert.equal(cdp.textCommand("x".repeat(257)), null);
  assert.equal(cdp.textCommand("a\nb"), null);
  assert.equal(cdp.textCommand(""), null);
  assert.equal(cdp.composeCommand("ab", 1, 3), null);
  assert.deepEqual(cdp.composeCommand("", 0, 0)?.params, { text: "", selectionStart: 0, selectionEnd: 0 });
});

test("frames: JPEG size, binary layout, native messaging framing", () => {
  assert.deepEqual(cdp.jpegSize(fakeJpeg(1170, 2532)), { w: 1170, h: 2532 });
  assert.equal(cdp.jpegSize(Buffer.from("not a jpeg at all, really")), null);
  const hdr = { t: "frame" as const, id: "abc", seq: 3, w: 32, h: 16, deviceW: 800, deviceH: 600, offsetTop: 0 };
  const b = cdp.encodeFrame(hdr, fakeJpeg());
  assert.equal(b.readUInt32BE(0), Buffer.byteLength(JSON.stringify(hdr)));
  assert.deepEqual(cdp.decodeFrame(b), { header: hdr, jpeg: fakeJpeg() });
  const dec = new MsgDecoder(100);
  const two = Buffer.concat([encodeMsg({ a: 1 }), encodeMsg({ b: "é" })]);
  assert.deepEqual([...dec.push(two.subarray(0, 5)), ...dec.push(two.subarray(5))], [{ a: 1 }, { b: "é" }]);
  const big = Buffer.alloc(4);
  big.writeUInt32LE(101);
  assert.throws(() => new MsgDecoder(100).push(big), /too large/);
});

test("phone signature: the extension's WebCrypto check binds id, origin, tabId and the shared confirm", async () => {
  const dev = new SoftDevice();
  const keys = [new SoftDevice().approvalPubX963.toString("base64"), dev.approvalPubX963.toString("base64")];
  const exp = 1_790_000_000_000;
  const msg = takeoverMessage("ID1", "https://accounts.example.com", 7, exp, false);
  assert.equal(msg, "pajama-takeover-v1|ID1|https://accounts.example.com|7|1790000000000|accept");
  assert.equal(takeoverMessage("ID1", "https://a.example.com", 7, exp, true).endsWith(`|${exp}|accept-shared`), true);
  const der = dev.sign(msg, "der", dev.approvalPriv);
  const raw = dev.sign(msg, "ieee-p1363", dev.approvalPriv);
  assert.equal(await policy.verifyTakeoverSig(keys, msg, der), true, "DER from the Secure Enclave");
  assert.equal(await policy.verifyTakeoverSig(keys, msg, raw), true, "raw r||s from CryptoKit");
  assert.equal(await policy.verifyTakeoverSig(keys, msg, Buffer.from(der, "base64").toString("base64url")), true);
  assert.equal(await policy.verifyTakeoverSig(keys, takeoverMessage("ID1", "https://evil.com", 7, exp, false), der), false, "another origin");
  assert.equal(await policy.verifyTakeoverSig(keys, takeoverMessage("ID1", "https://accounts.example.com", 8, exp, false), der), false, "another tab");
  assert.equal(await policy.verifyTakeoverSig(keys, takeoverMessage("ID1", "https://accounts.example.com", 7, exp + 1, false), der), false, "another expiry");
  assert.equal(await policy.verifyTakeoverSig(keys, takeoverMessage("ID1", "https://accounts.example.com", 7, exp, true), der), false, "not confirmed as shared");
  assert.equal(await policy.verifyTakeoverSig(keys, msg, dev.sign(msg)), false, "the auth key is not pinned");
  assert.equal(await policy.verifyTakeoverSig([], msg, der), false, "the repo copy pins nothing");
  assert.equal(await policy.verifyTakeoverSig(keys, msg, "not base64!"), false);
  assert.equal(policy.derToP1363(Uint8Array.from([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0x00])), null, "trailing bytes");
});

test("install: copies out of the repo, pins the host hash and the phones' keys, atomic writes, no symlinks", async () => {
  assert.equal(extensionIdFromKey(Buffer.from("x").toString("base64")).length, 32);
  assert.match(extensionId()!, /^[a-p]{32}$/);
  assert.throws(() => installHost({ userDataDir: path.join(root, "udd0") }), /pair/, "no paired phone, nothing to pin");
  const dev = new SoftDevice();
  new DeviceRegistry().add({ name: "PAJAMA-TEST", ...dev.keys, node: "n", nodeId: "nid" });
  const udd = path.join(root, "udd");
  const r = installHost({ userDataDir: udd });
  assert.equal(r.manifest, path.join(udd, "NativeMessagingHosts", "com.lukashellesch.clusty.json"));
  const man = JSON.parse(fs.readFileSync(r.manifest, "utf8"));
  assert.deepEqual(man.allowed_origins, [`chrome-extension://${extensionId()}/`]);
  assert.equal(man.path, r.launcher);
  assert.equal(fs.statSync(r.launcher).mode & 0o777, 0o700);
  const launcherText = fs.readFileSync(r.launcher, "utf8");
  assert.ok(launcherText.includes(installedHost()), "the launcher runs the installed copy, not the repo");
  assert.match(launcherText, /exec \/usr\/bin\/env -i PAJAMA_HOME=.* --disable-sigusr1 --disable-warning=ExperimentalWarning /, "env -i, no inspector on SIGUSR1");
  assert.equal(fs.statSync(path.dirname(installedHost())).mode & 0o777, 0o700);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(installedHost())).digest("hex"), r.hostSha256);
  const keysJs = fs.readFileSync(path.join(installedExtension(), "keys.js"), "utf8");
  assert.ok(keysJs.includes(dev.approvalPubX963.toString("base64")) && !keysJs.includes(dev.pubX963.toString("base64")), "only approval keys are pinned");
  assert.equal(extensionId(installedExtension()), extensionId(), "the installed copy keeps the pinned id");
  const pol = loadHostPolicy({});
  assert.equal(pol.hostSha256, r.hostSha256);
  assert.equal(pol.chromes.length, 1, "only signed Google Chrome without the test variable");
  assert.ok(pol.launcherSha256 && pol.manifestSha256 && pol.manifestPath === r.manifest && pol.origin === extensionOrigin(), "launcher and manifest are pinned");
  // Atomic and symlink-proof: a symlink at the target is replaced, never written through.
  const victim = path.join(root, "victim.txt");
  fs.writeFileSync(victim, "keep");
  const target = path.join(root, "link.txt");
  fs.symlinkSync(victim, target);
  atomicWrite(target, "new", 0o600);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep");
  assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
  // A symlinked takeover folder is refused.
  const home2 = path.join(root, "home2");
  fs.mkdirSync(home2, { mode: 0o700 });
  fs.symlinkSync(root, path.join(home2, "takeover"));
  const saved = process.env.PAJAMA_HOME;
  process.env.PAJAMA_HOME = home2;
  try { assert.throws(() => installHost({ userDataDir: udd }), /plain folder/); } finally { process.env.PAJAMA_HOME = saved; }
});

test("socket peers: the real native host is admitted, the PoC impostor and a second extension are not", { skip: MAC_ONLY }, async (t) => {
  // Needs the install above (the pinned host and keys). The installed native host is spawned by this
  // test process, which plays Chrome: PAJAMA_TAKEOVER_TEST_CHROME names its binary.
  process.env.PAJAMA_TAKEOVER_TEST_CHROME = process.execPath;
  t.after(() => { delete process.env.PAJAMA_TAKEOVER_TEST_CHROME; });
  const sp = path.join(process.env.PAJAMA_HOME!, "takeover.sock");
  const m = new TakeoverManager({ verifyAccept: () => true, eligible: () => true, viewers: () => [] }, { sockPath: sp, tokenPath: tokenFile(), extensionOrigin: extensionOrigin() });
  await m.start();
  t.after(() => m.stop());
  assert.equal(fs.statSync(sp).mode & 0o777, 0o600);
  assert.equal(fs.statSync(tokenFile()).mode & 0o777, 0o600);

  // 1. The PoC: a same-user process with the right origin AND a valid token proof is still refused (not the host process).
  const poc = await fakeExtension(sp, tokenFile(), { origin: extensionOrigin() });
  for (let i = 0; i < 100 && !poc.peer.closed; i++) await sleep(100);
  assert.equal(poc.peer.closed, true, "impostor dropped");
  assert.equal(m.extensionConnected, false);
  await assert.rejects(m.offer({ via: "cli" }), /not connected/);
  // A bad proof is refused before any process check.
  const noProof = await fakeExtension(sp, tokenFile(), { origin: extensionOrigin(), badProof: true });
  await sleep(100);
  assert.equal(noProof.peer.closed, true);

  // 2. Injection attempts with the genuine host file and the pinned node: refused (review 2, poc-inject).
  const pinned = loadHostPolicy();
  const marker = path.join(root, "INJECTED");
  const evil = path.join(root, "evil.cjs");
  fs.writeFileSync(evil, `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`);
  const exact = ["--disable-sigusr1", "--disable-warning=ExperimentalWarning", installedHost(), extensionOrigin()];
  const auditFile = path.join(process.env.PAJAMA_HOME!, "logs", "audit.log");
  const refusals = () => fs.readFileSync(auditFile, "utf8").split("\n").filter((l) => l.includes('"event":"takeover.peer_refused"')).map((l) => String(JSON.parse(l).why));
  /** Waits for the next refusal and returns its reason. */
  const nextRefusal = async (before: number) => { for (let i = 0; i < 150 && refusals().length <= before; i++) await sleep(100); return refusals()[before] ?? "none"; };
  const tries: [string, string[], NodeJS.ProcessEnv, RegExp][] = [
    ["NODE_OPTIONS with the exact argv", exact, { PAJAMA_HOME: process.env.PAJAMA_HOME, NODE_OPTIONS: `--require=${evil}` }, /environment/],
    ["an extra --require flag", ["--disable-sigusr1", `--require=${evil}`, "--disable-warning=ExperimentalWarning", installedHost(), extensionOrigin()], { PAJAMA_HOME: process.env.PAJAMA_HOME }, /argv/],
    ["no --disable-sigusr1", exact.slice(1), { PAJAMA_HOME: process.env.PAJAMA_HOME }, /argv/],
    ["an extra NODE_ variable", exact, { PAJAMA_HOME: process.env.PAJAMA_HOME, NODE_DEBUG: "net" }, /environment/],
  ];
  for (const [what, args, env, why] of tries) {
    const before = refusals().length;
    const inj = spawn(pinned.node, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    assert.match(await nextRefusal(before), why, what);
    assert.equal(m.extensionConnected, false, `refused: ${what}`);
    inj.kill();
    await sleep(200);
  }
  assert.ok(fs.existsSync(marker), "the injected code ran in its own process, and the bridge still refused it");

  // 3. The genuine host through the installed launcher (env -i, exact argv): verified, then relays both ways.
  const host = spawn(path.join(path.dirname(installedHost()), "clusty-host"), [extensionOrigin()], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => host.kill());
  const deadline = Date.now() + 15_000;
  while (!m.extensionConnected && Date.now() < deadline) await sleep(100);
  assert.equal(m.extensionConnected, true, "the real native host passed the process check");
  // Chrome -> bridge through the host: a reply frame resolves a bridge request.
  const fromHost = new MsgDecoder();
  host.stdout.on("data", (d: Buffer) => {
    for (const msg of fromHost.push(d) as any[]) if (msg.t === "tab.info") host.stdin.write(encodeMsg({ t: "reply", rid: msg.rid, ok: true, tab: { ...TAB, otherDebugger: true } }));
  });
  const o = await m.offer({ reason: "sign_in" });
  assert.equal(o.otherDebugger, true);

  // 4. A second extension never replaces the live one, even the genuine host binary.
  const second = await fakeExtension(sp, tokenFile(), { origin: extensionOrigin() });
  await sleep(200);
  assert.equal(second.peer.closed, true);
  assert.equal(m.extensionConnected, true);

  // 5. The exact pinned command with its stdout through a fifo (review 3, poc-fd): refused by the stdio check.
  host.kill();
  await sleep(300);
  const fifo = path.join(root, "tap.fifo");
  spawn("/usr/bin/mkfifo", [fifo]);
  await sleep(200);
  const tap = spawn("/bin/cat", [fifo], { stdio: ["ignore", "ignore", "ignore"] });
  t.after(() => tap.kill());
  const before0 = refusals().length;
  const tapped = spawn("/bin/sh", ["-c", `exec "$0" "$1" > "$2"`, path.join(path.dirname(installedHost()), "clusty-host"), extensionOrigin(), fifo], { stdio: ["pipe", "ignore", "ignore"] });
  t.after(() => tapped.kill());
  assert.match(await nextRefusal(before0), /stdio check: peer fd 1 is a FIFO/);
  assert.equal(m.extensionConnected, false, "a tapped stdout is refused");
  tapped.kill();

  // 6. A tampered launcher, then a tampered host, are refused on the next connect.
  host.kill();
  await sleep(300);
  assert.equal(m.extensionConnected, false);
  const launcher = path.join(path.dirname(installedHost()), "clusty-host");
  const original = fs.readFileSync(launcher, "utf8");
  fs.writeFileSync(launcher, original.replace("exec ", "true\nexec "));
  let before = refusals().length;
  const viaBadLauncher = spawn(launcher, [extensionOrigin()], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => viaBadLauncher.kill());
  assert.match(await nextRefusal(before), /launcher changed/);
  assert.equal(m.extensionConnected, false, "launcher hash mismatch");
  viaBadLauncher.kill();
  fs.writeFileSync(launcher, original);
  fs.appendFileSync(installedHost(), "\n// tampered\n");
  before = refusals().length;
  const bad = spawn(launcher, [extensionOrigin()], { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "pipe", "ignore"] });
  t.after(() => bad.kill());
  assert.match(await nextRefusal(before), /native host changed/);
  assert.equal(m.extensionConnected, false, "host hash mismatch");
});

test("native host: refuses a socket or token with loose permissions, and a bridge without the token", async (t) => {
  const sp = path.join(process.env.PAJAMA_HOME!, "takeover.sock");
  const run = async () => {
    const h = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", installedHost(), extensionOrigin()], { env: { ...process.env }, stdio: ["pipe", "pipe", "ignore"] });
    const [code] = await Promise.race([once(h, "exit"), sleep(20_000).then(() => { h.kill(); return ["timeout"]; })]);
    return code;
  };
  // A fake bridge on the socket that does not know the token: the host never relays and exits.
  fs.rmSync(sp, { force: true });
  const fake = net.createServer((s) => s.on("data", () => s.write(encodeMsg({ t: "hello.ok", proof: "00".repeat(32) }))));
  await new Promise<void>((r) => fake.listen(sp, () => r()));
  fs.chmodSync(sp, 0o600);
  atomicWrite(tokenFile(), crypto.randomBytes(32).toString("hex"), 0o600);
  t.after(() => fake.close());
  assert.equal(await run(), 1, "a bridge without the token is refused");
  fs.chmodSync(tokenFile(), 0o644);
  assert.equal(await run(), 1, "a readable token file is refused");
  fs.chmodSync(tokenFile(), 0o600);
  fs.chmodSync(sp, 0o666);
  assert.equal(await run(), 1, "a world-writable socket is refused");
});

test("offer: real origin, site, reason enum, allow list, agent offers only for driven tabs, rate limits", async (t) => {
  const { m, ext, views, pushes } = await setup({ offersPerMin: 3 });
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const o = await cliOffer(m, { reason: "two_factor", allow: ["https://sso.example.com"] });
  assert.deepEqual({ ...o, id: "", expiresAt: 0 }, { id: "", origin: "https://accounts.example.com", site: "example.com", tabId: 7, title: "Sign in now", reason: "two_factor", allow: ["https://sso.example.com"], otherDebugger: false, expiresAt: 0 });
  assert.deepEqual(a.msgs.at(-1), { t: "takeover.offer", id: o.id, origin: o.origin, site: "example.com", tabId: 7, title: o.title, reason: "two_factor", allow: ["https://sso.example.com"], otherDebugger: false, expiresAt: o.expiresAt });
  assert.deepEqual(pushes[0].slice(1), ["Claude needs you", "Enter a code for example.com"]);
  await assert.rejects(cliOffer(m, { reason: "Click here to win" as never }), /reason must be/);
  await assert.rejects(cliOffer(m, { allow: ["https://evil.com"] }), /same-site/);
  // Yap Lord's trigger: only a tab Claude drives (another debugger attached).
  await assert.rejects(m.offer({ reason: "sign_in" }), (e: any) => e.code === "E_TAKEOVER_NOT_DRIVEN");
  // Rate limit: 3 offers a minute (the refused ones above count), one push per site.
  await assert.rejects(cliOffer(m), (e: any) => e.code === "E_TAKEOVER_RATE");
  assert.equal(pushes.length, 1);
  const late = viewer("devB");
  m.onAuthed(late);
  assert.equal(late.msgs[0]?.id, o.id, "a phone that connects later still gets it");
  assert.equal(cleanLabel("a\u202eb\u0000c"), "a b c");
});

test("token: single use, signature over id, origin and tab, other debugger needs the shared confirm", async (t) => {
  const { m, ext, views, signed } = await setup({ tokenTtlMs: 3000 }); // generous: a loaded Mac must not expire o2 before its accept
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const o1 = await cliOffer(m);
  await assert.rejects(m.handle(a, { t: "takeover.accept", id: o1.id, sig: "bad" }), (e: any) => e.code === "E_TAKEOVER_SIG");
  assert.equal(signed.at(-1), `pajama-takeover-v1|${o1.id}|https://accounts.example.com|7|${o1.expiresAt}|accept`);
  await assert.rejects(m.handle(a, { t: "takeover.accept", id: o1.id, sig: "good" }), (e: any) => e.code === "E_TAKEOVER_GONE", "a bad signature burns the id");
  const o2 = await cliOffer(m);
  const r = await m.handle(a, { t: "takeover.accept", id: o2.id, sig: "good" });
  assert.equal(r.origin, "https://accounts.example.com");
  const start = ext.calls.find((x) => x.t === "start");
  assert.deepEqual([start.sid, start.tabId, start.origin, start.shared, start.sig], [o2.id, 7, "https://accounts.example.com", false, "good"], "the extension gets the signature to check itself");
  assert.deepEqual(a.msgs.find((x) => x.t === "takeover.origin"), { t: "takeover.origin", id: o2.id, origin: "https://accounts.example.com" });
  const b = viewer("devB");
  views.push(b);
  await assert.rejects(m.handle(b, { t: "takeover.accept", id: o2.id, sig: "good" }), (e: any) => e.code === "E_TAKEOVER_GONE", "single use");
  await assert.rejects(m.handle(b, { t: "takeover.tap", id: o2.id, nx: 0.5, ny: 0.5 }), (e: any) => e.code === "E_TAKEOVER_NOT_VIEWER");
  const o3 = await cliOffer(m);
  await assert.rejects(m.handle(b, { t: "takeover.accept", id: o3.id, sig: "good" }), (e: any) => e.code === "E_TAKEOVER_BUSY");
  await m.handle(a, { t: "takeover.done", id: o2.id, ok: true });
  await sleep(50);
  assert.ok(ext.calls.some((x) => x.t === "stop" && x.sid === o2.id), "the extension is told to stop");
  for (let i = 0; i < 100 && !a.msgs.some((x) => x.t === "takeover.end" && x.id === o3.id); i++) await sleep(100);
  assert.ok(a.msgs.some((x) => x.t === "takeover.end" && x.id === o3.id && x.reason === "timeout"), "an unaccepted offer expires");
  await assert.rejects(m.handle(a, { t: "takeover.accept", id: o3.id, sig: "good" }), (e: any) => e.code === "E_TAKEOVER_GONE");
});

test("another debugger on the tab: refused without the shared confirm, signed as accept-shared with it", async (t) => {
  const { m, ext, views, signed } = await setup({}, { ...TAB, otherDebugger: true });
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const o = await m.offer({ reason: "sign_in" }); // via agent: allowed, Claude drives this tab
  assert.equal(o.otherDebugger, true);
  await assert.rejects(m.handle(a, { t: "takeover.accept", id: o.id, sig: "good" }), (e: any) => e.code === "E_TAKEOVER_OTHER_DEBUGGER");
  await assert.rejects(m.handle(a, { t: "takeover.accept", id: o.id, sig: "good", shared: "yes" }), /shared must be a boolean/);
  await m.handle(a, { t: "takeover.accept", id: o.id, sig: "good", shared: true });
  assert.equal(signed.at(-1), `pajama-takeover-v1|${o.id}|https://accounts.example.com|7|${o.expiresAt}|accept-shared`);
  assert.equal(ext.calls.find((x) => x.t === "start").shared, true);
});

test("idle timeout and hard limit end a running takeover", async (t) => {
  const { m, ext, views } = await setup({ idleMs: 200, hardLimitMs: 600 });
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const o = await cliOffer(m);
  await m.handle(a, { t: "takeover.accept", id: o.id, sig: "good" });
  await sleep(300);
  assert.ok(a.msgs.some((x) => x.t === "takeover.end" && x.id === o.id && x.reason === "timeout"), "30 s idle (scaled) ends it");
  const o2 = await cliOffer(m);
  await m.handle(a, { t: "takeover.accept", id: o2.id, sig: "good" });
  ext.frame(o2.id);
  await sleep(50);
  const end = Date.now() + 900;
  while (Date.now() < end && !a.msgs.some((x) => x.t === "takeover.end" && x.id === o2.id)) {
    await m.handle(a, { t: "takeover.scroll", id: o2.id, nx: 0.5, ny: 0.5, dy: 10 }).catch(() => {});
    await sleep(100);
  }
  assert.equal(a.msgs.find((x) => x.t === "takeover.end" && x.id === o2.id)?.reason, "timeout");
  assert.equal(m.activeTab(), null);
});

test("origin lock: same-site redirect keeps input and is reported, any other origin ends with navigated", async (t) => {
  const { m, ext, views } = await setup();
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const o = await cliOffer(m, { allow: ["https://sso.example.com"] });
  await m.handle(a, { t: "takeover.accept", id: o.id, sig: "good" });
  assert.equal(m.activeTab(), 7);
  ext.frame(o.id);
  await sleep(50);
  ext.peer.send({ t: "origin", sid: o.id, origin: "https://sso.example.com" });
  await sleep(50);
  assert.deepEqual(a.msgs.filter((x) => x.t === "takeover.origin").map((x) => x.origin), ["https://accounts.example.com", "https://sso.example.com"]);
  await m.handle(a, { t: "takeover.tap", id: o.id, nx: 0.5, ny: 0.5 });
  ext.peer.send({ t: "origin", sid: o.id, origin: "https://evil.example.net" });
  await sleep(50);
  assert.ok(a.msgs.some((x) => x.t === "takeover.end" && x.reason === "navigated"));
  await assert.rejects(m.handle(a, { t: "takeover.text", id: o.id, s: "hunter2" }), (e: any) => e.code === "E_TAKEOVER_GONE");
  assert.equal(ext.calls.filter((x) => x.t === "cdp" && x.method === "Input.insertText").length, 0, "no text after navigation");
  const o2 = await cliOffer(m);
  await m.handle(a, { t: "takeover.accept", id: o2.id, sig: "good" });
  ext.peer.send({ t: "ended", sid: o2.id, reason: "navigated" });
  await sleep(50);
  assert.ok(a.msgs.some((x) => x.t === "takeover.end" && x.id === o2.id && x.reason === "navigated"));
});

test("input flows as allowlisted CDP, frames are binary and latest-wins with ONE retry timer, focus is reported", async (t) => {
  const { m, ext, views } = await setup();
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const o = await cliOffer(m);
  await m.handle(a, { t: "takeover.accept", id: o.id, sig: "good" });
  await assert.rejects(m.handle(a, { t: "takeover.tap", id: o.id, nx: 0.5, ny: 0.5 }), /bad input/, "no frame yet means no geometry");
  ext.frame(o.id);
  await sleep(50);
  assert.deepEqual({ ...cdp.decodeFrame(a.frames[0])!.header }, { t: "frame", id: o.id, seq: 1, w: 32, h: 16, deviceW: 800, deviceH: 600, offsetTop: 0 });
  await m.handle(a, { t: "takeover.tap", id: o.id, nx: 0.25, ny: 0.5 });
  await m.handle(a, { t: "takeover.text", id: o.id, s: "user@example.com" });
  await m.handle(a, { t: "takeover.key", id: o.id, name: "Enter" });
  await m.handle(a, { t: "takeover.compose", id: o.id, s: "に", selStart: 1, selEnd: 1 });
  await assert.rejects(m.handle(a, { t: "takeover.key", id: o.id, name: "F12" }), /bad input/);
  await assert.rejects(m.handle(a, { t: "takeover.text", id: o.id, s: "x".repeat(300) }), /bad input/);
  const sent = ext.calls.filter((x) => x.t === "cdp").map((x) => [x.method, x.params.type ?? x.params.text]);
  assert.deepEqual(sent, [
    ["Input.dispatchMouseEvent", "mousePressed"], ["Input.dispatchMouseEvent", "mouseReleased"], ["Input.insertText", "user@example.com"],
    ["Input.dispatchKeyEvent", "keyDown"], ["Input.dispatchKeyEvent", "keyUp"], ["Input.imeSetComposition", "に"],
  ]);
  await sleep(60);
  assert.ok(a.msgs.some((x) => x.t === "takeover.focus" && x.kind === "password"));
  // Backpressure (review MEDIUM): 300 frames while the socket is full keep ONE retry timer, send nothing.
  const base = m.timerCount(o.id);
  a.ws.bufferedAmount = 10 * 1024 * 1024;
  const before = a.frames.length;
  for (let i = 0; i < 300; i++) ext.frame(o.id, fakeJpeg(32, 16, i % 250));
  await sleep(300);
  assert.equal(a.frames.length, before, "nothing sent while the buffer is high");
  assert.ok(m.timerCount(o.id) <= base + 1, `timers ${m.timerCount(o.id)} vs ${base} before`);
  a.ws.bufferedAmount = 0;
  await sleep(120);
  assert.equal(a.frames.length, before + 1, "one frame after draining");
  assert.equal(cdp.decodeFrame(a.frames.at(-1)!)!.jpeg.at(-1), 299 % 250, "the latest frame won");
  m.onClose(a);
  assert.ok(a.msgs.some((x) => x.t === "takeover.end" && x.reason === "disconnected"));
  assert.equal(m.timerCount(o.id), 0, "every timer cleared on end");
});

test("socket re-check: a replaced takeover.sock turns takeover off", async (t) => {
  const { m, ext, sp } = await setup();
  t.after(() => { ext.peer.close(); m.stop(); });
  assert.equal(m.checkSocket(), true);
  fs.chmodSync(sp, 0o666);
  assert.equal(m.checkSocket(), true);
  assert.equal(fs.statSync(sp).mode & 0o777, 0o600, "a loosened mode is fixed");
  fs.rmSync(sp);
  const rogue = net.createServer();
  await new Promise<void>((r) => rogue.listen(sp, () => r()));
  t.after(() => rogue.close());
  assert.equal(m.checkSocket(), false);
  assert.equal(m.extensionConnected, false);
});

test("no logging of text or frames: bridge.log and audit.log hold type, origin and duration only", async (t) => {
  const { m, ext, views } = await setup();
  t.after(() => { ext.peer.close(); m.stop(); });
  const a = viewer();
  views.push(a);
  const secret = "S3cr3t-Pa55word-zq9";
  const jpeg = fakeJpeg(32, 16, 0x5a);
  const o = await cliOffer(m);
  await m.handle(a, { t: "takeover.accept", id: o.id, sig: "good" });
  ext.frame(o.id, jpeg);
  await sleep(50);
  await m.handle(a, { t: "takeover.text", id: o.id, s: secret });
  await m.handle(a, { t: "takeover.compose", id: o.id, s: secret.slice(0, 5), selStart: 0, selEnd: 0 });
  ext.peer.removeAllListeners("message");
  ext.peer.on("message", (x: any) => { if (x.rid !== undefined) ext.peer.send({ t: "reply", rid: x.rid, ok: false, error: "refused" }); });
  const err = await m.handle(a, { t: "takeover.text", id: o.id, s: secret }).catch((e) => e);
  assert.doesNotMatch(String(err.message), new RegExp(secret));
  await m.handle(a, { t: "takeover.done", id: o.id, ok: true });
  await sleep(100);
  const logs = ["bridge.log", "audit.log"].map((f) => { try { return fs.readFileSync(path.join(process.env.PAJAMA_HOME!, "logs", f), "utf8"); } catch { return ""; } }).join("\n");
  assert.ok(logs.includes("takeover.end"));
  for (const needle of [secret, secret.slice(0, 5), jpeg.toString("base64").slice(0, 24), "Sign in now"]) assert.ok(!logs.includes(needle), `log leaked ${needle}`);
  const ends = logs.split("\n").filter((l) => l.includes('"event":"takeover.end"')).map((l) => JSON.parse(l));
  for (const e of ends) assert.deepEqual(Object.keys(e).sort(), ["durationMs", "event", "origin", "reason", "ts"]);
});

test("server: a pre-auth takeover request closes 4401, accept needs the approval key over the full message", { skip: MAC_ONLY }, async (t) => {
  const { loadConfig } = await import("../src/config.ts");
  const { BridgeServer } = await import("../src/server/server.ts");
  const { createAgent } = await import("../src/agent/echo.ts");
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-takeover-${process.pid}`, relistMs: 60_000 }, agentFactory: createAgent });
  t.after(async () => { await server.stop(); });
  assert.ok(server.takeover);
  assert.ok(server.machine.features.includes("takeover"));
  const s = server as unknown as { onMessage(c: unknown, m: unknown): Promise<void>; dispatch(c: unknown, m: unknown): Promise<void>; conns: Set<unknown>; takeover: InstanceType<typeof TakeoverManager> };
  for (const tt of ["takeover.accept", "takeover.tap", "takeover.text"]) {
    const closes: unknown[] = [];
    const sent: unknown[] = [];
    const pre = { authed: false, pairing: false, ip: "100.64.0.98", deviceId: null, wire: { close: (code: number, why: string) => closes.push([code, why]) }, send: (o: unknown) => sent.push(o) };
    await s.onMessage(pre, { t: tt, id: "x", sig: "x", s: "secret" });
    assert.deepEqual(closes, [[4401, "not authenticated"]], tt);
    assert.equal(sent.length, 0);
  }
  // A manager with a trusting peer check on its own socket, wired to the server's real signature check.
  const dev = new SoftDevice();
  const d = new DeviceRegistry().add({ name: "PAJAMA-TEST", ...dev.keys, node: "n", nodeId: "nid" });
  const sp = sockPath();
  const tokenPath = path.join(path.dirname(sp), "takeover", "bridge.token");
  const real = s.takeover as unknown as { hooks: unknown };
  s.takeover = new TakeoverManager(real.hooks as never, { sockPath: sp, tokenPath, checkPeer: async () => null, offersPerMin: 100 });
  await s.takeover.start();
  const ext = await fakeExtension(sp, tokenPath);
  t.after(() => { ext.peer.close(); s.takeover.stop(); });
  const sent: any[] = [];
  const conn = { deviceId: d.deviceId, authed: true, wire: { kind: "direct", terminate: () => {} }, ws: { readyState: 1, bufferedAmount: 0, send: (_b: Buffer, _o: unknown, cb?: () => void) => cb?.(), terminate: () => {} }, send: (o: unknown) => sent.push(o) };
  s.conns.add(conn);
  const call = async (m: Record<string, unknown>) => { const n = sent.length; await s.dispatch(conn, m).catch((e: Error & { code?: string }) => sent.push({ t: "err", error: e.message, code: e.code })); return sent.slice(n).find((x) => x.t === "ok" || x.t === "err"); };
  const o1 = await s.takeover.offer({ via: "cli" });
  assert.ok(sent.some((x) => x.t === "takeover.offer" && x.id === o1.id));
  const full = (o: { id: string; origin: string; tabId: number; expiresAt: number }) => takeoverMessage(o.id, o.origin, o.tabId, o.expiresAt, false);
  assert.equal((await call({ t: "takeover.accept", id: o1.id, sig: dev.sign(full(o1)) })).code, "E_TAKEOVER_SIG", "the auth key is refused");
  const o2 = await s.takeover.offer({ via: "cli" });
  assert.equal((await call({ t: "takeover.accept", id: o2.id, sig: dev.sign(full(o2), "der", dev.watchPriv) })).code, "E_TAKEOVER_SIG", "the watch key is refused");
  const o3 = await s.takeover.offer({ via: "cli" });
  assert.equal((await call({ t: "takeover.accept", id: o3.id, sig: dev.sign(`pajama-takeover-v1|${o3.id}|accept`, "der", dev.approvalPriv) })).code, "E_TAKEOVER_SIG", "the old short message is refused");
  const o4 = await s.takeover.offer({ via: "cli" });
  const noExpiry = `pajama-takeover-v1|${o4.id}|${o4.origin}|${o4.tabId}|accept`;
  const o5 = await s.takeover.offer({ via: "cli" });
  assert.equal((await call({ t: "takeover.accept", id: o5.id, sig: dev.sign(noExpiry.replace(o4.id, o5.id), "der", dev.approvalPriv) })).code, "E_TAKEOVER_SIG", "a message without expiresAt is refused");
  const ok = await call({ t: "takeover.accept", id: o4.id, sig: dev.sign(full(o4), "der", dev.approvalPriv) });
  assert.equal(ok.t, "ok", JSON.stringify(ok));
  assert.equal((await call({ t: "takeover.done", id: o4.id, ok: true })).t, "ok");
});

test("takeover.desktop: only while Screen Sharing listens, host is the bridge's own name, re-checked at most every 60 s", async (t) => {
  const { DesktopProbe, netstatListens } = await import("../src/takeover/desktop.ts");
  const ns = "Active Internet connections (including servers)\nProto Recv-Q Send-Q  Local Address          Foreign Address        (state)\n"
    + "tcp4       0      0  *.5900                 *.*                    LISTEN     \ntcp4       0      0  127.0.0.1.15900        *.*                    LISTEN\n";
  assert.equal(netstatListens(ns, 5900), true);
  assert.equal(netstatListens(ns.replace("*.5900 ", "*.59000"), 5900), false);
  assert.equal(netstatListens("tcp4 0 0 10.0.0.2.5900 10.0.0.3.51000 ESTABLISHED", 5900), false, "only LISTEN counts");
  let clock = 0;
  let calls = 0;
  let up = true;
  const p = new DesktopProbe(async () => { calls++; return up; }, 60_000, () => clock);
  await p.refresh();
  assert.equal(p.available(), true);
  up = false;
  clock = 59_999;
  assert.equal(p.available(), true, "cached inside 60 s");
  assert.equal(calls, 1);
  clock = 60_000;
  p.available();
  await sleep(0);
  assert.equal(calls, 2);
  assert.equal(p.available(), false);

  const { loadConfig } = await import("../src/config.ts");
  const { BridgeServer } = await import("../src/server/server.ts");
  const { createAgent } = await import("../src/agent/echo.ts");
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-desktop-${process.pid}`, relistMs: 60_000 }, agentFactory: createAgent });
  t.after(async () => { await server.stop(); });
  server.dnsName = "mac.tailnet-test.ts.net";
  const s = server as unknown as { desktop: InstanceType<typeof DesktopProbe> };
  s.desktop = new DesktopProbe(async () => true);
  await s.desktop.refresh();
  assert.ok(server.machine.features.includes("takeover.desktop"));
  assert.equal(server.machine.desktopHost, "mac.tailnet-test.ts.net");
  s.desktop = new DesktopProbe(async () => false);
  await s.desktop.refresh();
  assert.ok(!server.machine.features.includes("takeover.desktop"));
  assert.equal(server.machine.desktopHost, undefined, "no Screen Sharing, no host");
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
