import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractFrames, ffmpegArgs, Uploads } from "../src/server/upload.ts";

const DEV = crypto.randomUUID();
/** Polls until cond() is true (or 5 s), so the tests do not depend on machine load. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
}
const files = (dir: string): string[] => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
};

async function serve(up: Uploads): Promise<{ port: number; close: () => void }> {
  const srv = http.createServer((req, res) => { void up.handle(req, res, String(req.headers["x-device"] ?? DEV)); });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { port: (srv.address() as net.AddressInfo).port, close: () => { srv.close(); srv.closeAllConnections(); } };
}

function post(port: number, body: Buffer | null, headers: Record<string, string | number> = {}): { req: http.ClientRequest; done: Promise<{ status: number; body: any }> } {
  const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/", agent: false, headers: { "x-filename": "a.txt", ...headers } });
  const done = new Promise<{ status: number; body: any }>((resolve, reject) => {
    req.on("response", (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b ? JSON.parse(b) : null }));
    });
    req.on("error", reject);
  });
  if (body) req.end(body);
  return { req, done };
}

test("uploads: per-device quota, one at a time, aborted bodies leave nothing", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-up-"));
  const up = new Uploads({ root, quota: 100, minFree: 0, ffmpeg: null });
  const s = await serve(up);
  t.after(s.close);

  const ok = await post(s.port, Buffer.alloc(60, 1), { "content-length": 60 }).done;
  assert.equal(ok.status, 200);
  assert.ok(ok.body.path.startsWith(path.join(root, DEV) + path.sep), "files live under the device folder");
  assert.equal((await post(s.port, Buffer.alloc(60, 1), { "content-length": 60 }).done).status, 507, "quota");
  // Chunked body without content-length is cut when it crosses the quota, partial file removed.
  const chunked = post(s.port, null, { "transfer-encoding": "chunked" });
  chunked.req.write(Buffer.alloc(30, 1));
  chunked.req.end(Buffer.alloc(30, 1));
  assert.equal((await chunked.done).status, 507, "the client gets the 507 reply, not a reset");
  assert.equal(files(root).length, 1);
  // Another device has its own quota.
  assert.equal((await post(s.port, Buffer.alloc(60, 1), { "content-length": 60, "x-device": crypto.randomUUID() }).done).status, 200);

  // One upload per device at a time.
  const dev2 = crypto.randomUUID();
  const slow = post(s.port, null, { "content-length": 10, "x-device": dev2 });
  slow.req.write(Buffer.alloc(5, 1));
  await until(() => files(path.join(root, dev2)).length === 1);
  assert.equal((await post(s.port, Buffer.alloc(5, 1), { "content-length": 5, "x-device": dev2 }).done).status, 429);
  // The client drops mid-body: no partial file.
  slow.req.destroy();
  slow.done.catch(() => {});
  await until(() => files(path.join(root, dev2)).length === 0);
  assert.equal(files(path.join(root, dev2)).length, 0, "aborted upload left a partial file");
  // And the device can upload again afterwards.
  assert.equal((await post(s.port, Buffer.alloc(5, 1), { "content-length": 5, "x-device": dev2 }).done).status, 200);
});

test("uploads: revoking a device aborts its running upload", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-up-"));
  const up = new Uploads({ root, minFree: 0, ffmpeg: null });
  const s = await serve(up);
  t.after(s.close);
  const p = post(s.port, null, { "content-length": 1000 });
  p.req.write(Buffer.alloc(100, 1));
  p.done.catch(() => {});
  p.req.on("error", () => {});
  await until(() => files(root).length === 1);
  up.abort(DEV);
  await until(() => files(root).length === 0);
  assert.equal(files(root).length, 0);
});

test("uploads: rejected uploads never leave zero-byte files (200 in a row)", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-up-"));
  const up = new Uploads({ root, quota: 10, minFree: 0, ffmpeg: null });
  const s = await serve(up);
  t.after(s.close);
  for (let i = 0; i < 200; i++) {
    const r = post(s.port, null, { "transfer-encoding": "chunked", "x-device": crypto.randomUUID() });
    r.req.end(Buffer.alloc(20, 1));
    assert.equal((await r.done).status, 507);
  }
  assert.equal(files(root).length, 0);
});

test("uploads: refused when the disk is nearly full, ids never become paths", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-up-"));
  const up = new Uploads({ root, minFree: Number.MAX_SAFE_INTEGER, ffmpeg: null });
  const s = await serve(up);
  t.after(s.close);
  assert.equal((await post(s.port, Buffer.alloc(5, 1), { "content-length": 5 }).done).status, 507);
  await assert.rejects(new Uploads({ root, minFree: 0 }).handle({ headers: {} } as any, {} as any, "../../etc"));
});

test("uploads: 7-day sweep removes old day folders, keeps recent ones", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-up-"));
  const now = Date.parse("2026-11-19T12:00:00Z");
  for (const d of [`${DEV}/2026-11-01`, `${DEV}/2026-11-18`, "2026-10-01", `${crypto.randomUUID()}/2026-11-02`]) {
    fs.mkdirSync(path.join(root, d), { recursive: true });
    fs.writeFileSync(path.join(root, d, "f"), "x");
  }
  assert.equal(new Uploads({ root }).sweep(now), 3);
  assert.deepEqual(files(root).map((f) => path.relative(root, f)), [`${DEV}/2026-11-18/f`]);
});

test("ffmpeg runs with a protocol and container whitelist", () => {
  const a = ffmpegArgs("/x/in.mp4", "/x/out_%03d.jpg");
  assert.ok(a.indexOf("-protocol_whitelist") < a.indexOf("-i"));
  assert.equal(a[a.indexOf("-protocol_whitelist") + 1], "file");
  assert.equal(a[a.indexOf("-format_whitelist") + 1], "mov,mp4,matroska,webm,avi");
});

const ffmpeg = ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find((p) => fs.existsSync(p));
test("ffmpeg refuses a playlist disguised as .mp4 but reads a real mp4", { skip: !ffmpeg && "ffmpeg not installed" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-ff-"));
  const real = path.join(dir, "real.mp4");
  execFileSync(ffmpeg!, ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=64x48:rate=5", "-pix_fmt", "yuv420p", real]);
  assert.ok((await extractFrames(ffmpeg!, real)).length >= 1);
  const hls = path.join(dir, "evil.mp4");
  fs.writeFileSync(hls, `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${real}\n#EXT-X-ENDLIST\n`);
  assert.deepEqual(await extractFrames(ffmpeg!, hls), []);
  // A relative concat entry passes ffmpeg's own safe mode, only the format whitelist stops it.
  const concat = path.join(dir, "evil2.mp4");
  fs.writeFileSync(concat, "ffconcat version 1.0\nfile 'real.mp4'\n");
  assert.deepEqual(await extractFrames(ffmpeg!, concat), []);
});
