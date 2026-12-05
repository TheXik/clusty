// Takeover frames bridge to phone (ROUND7 Part B), made by the bridge's real TakeoverManager with a fake
// Clusty extension on a temp unix socket, the same way bridge/test/takeover.test.ts plays it. The Swift
// side decodes every one: takeover.offer (plain and with another debugger), takeover.origin, the binary
// frame, takeover.focus, takeover.end, the accept reply, and the APNs alert from the real PushManager.
// Never touches Chrome, ~/.pajama or port 7878.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-takeover-fixture-"));
process.env.PAJAMA_HOME = path.join(root, "home");
const { initLog } = await import("../../../bridge/src/log.ts");
initLog({ echo: false });
const cdp = await import("../../../bridge/src/takeover/cdp.ts");
const { TakeoverManager, END_REASONS, HARD_LIMIT_MS, takeoverMessage } = await import("../../../bridge/src/takeover/manager.ts");
const { fakeExtension } = await import("./takeover-fixture-ext.ts");
const { PushManager } = await import("../../../bridge/src/server/push.ts");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A tiny JPEG header (SOF0 64x40) plus filler: enough for the bridge's jpegSize and the phone's SOI check. */
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 40, 0, 64, 0x03]), Buffer.alloc(40, 7)]);

try {
  const sock = path.join(root, "t.sock");
  const tokenPath = path.join(root, "takeover", "bridge.token");
  const msgs: any[] = [];
  const frames: Buffer[] = [];
  const phone = { deviceId: "dev1", authed: true, ws: { readyState: 1, bufferedAmount: 0, send: (b: Buffer, _o: unknown, cb?: () => void) => { frames.push(b); cb?.(); } }, send: (o: unknown) => msgs.push(o) };
  const pushes: string[][] = [];
  const signed: string[] = [];
  const m = new TakeoverManager({ verifyAccept: (_v, message) => { signed.push(message); return true; }, eligible: (v) => v.authed, viewers: () => [phone], push: (k, t, b) => pushes.push([k, t, b]) },
    { sockPath: sock, tokenPath, focusDelayMs: 10, offersPerMin: 1000, checkPeer: async () => null });
  await m.start();
  let otherDebugger = false;
  const ext = await fakeExtension(sock, tokenPath, () => ({ tabId: 7, origin: "https://accounts.example.com", title: "Sign in‮ to Example", width: 800, height: 600, otherDebugger }));

  const o = await m.offer({ via: "cli", reason: "sign_in", allow: ["https://login.example.com"] });
  const accept = await m.handle(phone as never, { t: "takeover.accept", id: o.id, sig: "x" });
  ext.send({ t: "frame", sid: o.id, data: jpeg.toString("base64"), meta: { deviceWidth: 800, deviceHeight: 600, offsetTop: 12, pageScaleFactor: 1 } });
  await sleep(60);
  await m.handle(phone as never, { t: "takeover.done", id: o.id, ok: true });
  await sleep(10);
  const offer = msgs.find((x) => x.t === "takeover.offer");

  // A tab another debugger (Claude in Chrome) holds: the offer says so, and a plain accept is refused.
  otherDebugger = true;
  const sh = await m.offer({ via: "cli", reason: "two_factor" });
  const plain = await m.handle(phone as never, { t: "takeover.accept", id: sh.id, sig: "x" }).then(() => "accepted", (e: any) => e.code);
  const sharedOffer = msgs.filter((x) => x.t === "takeover.offer").at(-1);
  m.stop();
  ext.close();

  // The offer alert as APNs gets it (fake client), with this bridge's machine appended like every alert.
  const sent: any[] = [];
  const pm = new PushManager({ send: async (_t: string, x: { payload: unknown }) => { sent.push(x.payload); return { status: 200 }; }, close() {} } as never, path.join(root, "push.json"));
  pm.setMachine({ id: "5318aec52581d563", name: "Mac" });
  pm.register("dev1", "alert", "a".repeat(64));
  for (const [k, t, b] of pushes.slice(0, 1)) pm.alert(k, t, b);
  await sleep(50);

  console.log(JSON.stringify({
    offer, sharedOffer, plainAcceptOnShared: plain,
    accept: { t: "ok", id: o.id, ...accept },
    origin: msgs.find((x) => x.t === "takeover.origin"),
    focus: msgs.find((x) => x.t === "takeover.focus"),
    end: msgs.find((x) => x.t === "takeover.end"),
    signedPlain: signed[0] ?? null,
    messages: {
      plain: takeoverMessage("ID", "https://accounts.example.com", 7, 1795195819515, false),
      shared: takeoverMessage("ID", "https://accounts.example.com", 7, 1795195819515, true),
    },
    sites: Object.fromEntries(["https://accounts.google.com", "https://login.example.co.uk", "https://example.com:8443", "http://localhost:3000", "https://a.b.github.io"]
      .map((u) => [u, cdp.siteLabel(u)])),
    frameB64: frames[0]?.toString("base64") ?? null,
    jpegB64: jpeg.toString("base64"),
    push: sent[0] ?? null,
    keyNames: cdp.KEY_NAMES, focusKinds: cdp.FOCUS_KINDS, endReasons: END_REASONS, reasons: cdp.REASONS, maxText: cdp.MAX_TEXT, hardLimitMs: HARD_LIMIT_MS,
  }));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
