import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { COOKIE_TTL_S, filterSetCookie, PreviewManager, sameOrigin, stripHopByHop, stripPreviewCookies } from "../src/server/preview.ts";
import { WhoisChecker } from "../src/server/tailscale.ts";

// Fake tailscale: every peer is the owner's node "nPHONE".
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-pv-"));
const bin = path.join(dir, "tailscale");
fs.writeFileSync(bin, `#!/bin/sh\necho '{"Node":{"Name":"phone.","StableID":"nPHONE","Tags":[]},"UserProfile":{"LoginName":"owner@example.com"}}'\n`, { mode: 0o755 });

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string; setCookie?: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, { headers, agent: false }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: b, setCookie: res.headers["set-cookie"]?.[0] }));
    }).on("error", reject);
  });
}

test("preview: cookie bound to device + node, 1 h TTL, revocation, stripped cookies and hop-by-hop headers", async (t) => {
  // Upstream echoes the headers it got. It also accepts websocket-style upgrades.
  const upstream = http.createServer((req, res) => res.end(JSON.stringify(req.headers)));
  upstream.on("upgrade", (_req, sock) => { sock.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n"); });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const target = (upstream.address() as net.AddressInfo).port;

  const paired = new Map([["devA", "nPHONE"], ["devB", "nOTHER"]]);
  const pm = new PreviewManager("127.0.0.1", new WhoisChecker(bin, "owner@example.com"), (id, peer) => paired.get(id) === peer.nodeId, async () => [111]);
  t.after(() => { pm.stop(); upstream.close(); upstream.closeAllConnections(); });

  const url = await pm.open(target, "devA", "127.0.0.1", [111]);
  const first = await get(url);
  assert.equal(first.status, 302);
  assert.match(first.setCookie!, new RegExp(`Max-Age=${COOKIE_TTL_S}`));
  assert.ok(COOKIE_TTL_S <= 3600);
  const cookie = first.setCookie!.split(";")[0];
  const root = new URL("/", url).toString();

  const page = await get(root, {
    cookie: `${cookie}; pajama_preview_9999=other; app=1`,
    "keep-alive": "timeout=5", "x-drop-me": "1", connection: "x-drop-me", te: "trailers", "proxy-authorization": "Basic Zm9vOmJhcg==",
  });
  assert.equal(page.status, 200);
  const seen = JSON.parse(page.body);
  assert.equal(seen.cookie, "app=1", "every pajama_preview_* cookie is stripped");
  for (const h of ["keep-alive", "x-drop-me", "te", "proxy-authorization"]) assert.equal(seen[h], undefined, h);
  assert.equal(seen.host, `localhost:${target}`);

  // A token minted for a device whose paired node is not the peer is refused.
  assert.equal((await get(await pm.open(target, "devB", "127.0.0.1", [111]))).status, 403);

  // Live upgrade socket, then revoke devA: cookie stops working and the socket is cut.
  const sock = net.connect(Number(new URL(url).port), "127.0.0.1");
  await new Promise<void>((r) => sock.once("connect", () => r()));
  sock.write(`GET /ws HTTP/1.1\r\nHost: x\r\nOrigin: ${new URL(url).origin}\r\nConnection: Upgrade\r\nUpgrade: test\r\nCookie: ${cookie}\r\n\r\n`);
  await new Promise<void>((r) => sock.once("data", () => r()));
  const closed = new Promise<void>((r) => sock.once("close", () => r()));
  paired.delete("devA");
  pm.revokeDevice("devA");
  await closed;
  assert.equal((await get(root, { cookie })).status, 401);
});

test("preview: a malformed request gets 400 and never crashes the bridge", async (t) => {
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => res.end(JSON.stringify({ url: req.url, body, cl: req.headers["content-length"] ?? null })));
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const target = (upstream.address() as net.AddressInfo).port;
  const pm = new PreviewManager("127.0.0.1", new WhoisChecker(bin, "owner@example.com"), () => true, async () => [111]);
  t.after(() => { pm.stop(); upstream.close(); upstream.closeAllConnections(); });
  const url = await pm.open(target, "devA", "127.0.0.1", [111]);
  const cookie = (await get(url)).setCookie!.split(";")[0];
  const port = Number(new URL(url).port);
  const raw = (text: string) => new Promise<string>((resolve) => {
    const sk = net.connect(port, "127.0.0.1", () => sk.write(text));
    let out = "";
    sk.on("data", (d) => (out += d));
    sk.on("close", () => resolve(out));
    sk.on("error", () => resolve(out));
    setTimeout(() => sk.destroy(), 2000);
  });
  assert.match(await raw("GET http://[/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 400/);
  assert.match(await raw(`GET http://[/ HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n`), /^$|^HTTP\/1\.1 4/);
  // Still alive: a normal request works.
  assert.equal((await get(new URL("/", url).toString(), { cookie })).status, 200);

  // U2: "Connection: content-length" must not strip framing, so a GET body never becomes a smuggled request.
  const smug = await raw(`GET /a HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nConnection: content-length, close\r\nContent-Length: 28\r\n\r\nGET /smuggled HTTP/1.1\r\nH: x\r\n`);
  const body = JSON.parse(smug.slice(smug.indexOf("\r\n\r\n") + 4));
  assert.equal(body.url, "/a");
  assert.equal(body.cl, "28");
  assert.ok(!smug.includes("/smuggled\""), "no second upstream request");
  // A chunked body on GET is refused outright.
  assert.match(await raw(`GET /b HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\n`), /^HTTP\/1\.1 400/);
});

test("preview: a port taken over by another process is refused on every new connection", async (t) => {
  const upstream = http.createServer((_q, r) => r.end("dev"));
  upstream.on("upgrade", (_q, sock) => sock.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const target = (upstream.address() as net.AddressInfo).port;
  let pids = [111];
  let lookups = 0;
  const pm = new PreviewManager("127.0.0.1", new WhoisChecker(bin, "owner@example.com"), () => true, async () => { lookups++; return pids; });
  t.after(() => { pm.stop(); upstream.close(); upstream.closeAllConnections(); });
  const url = await pm.open(target, "devA", "127.0.0.1", [111]);
  const cookie = (await get(url)).setCookie!.split(";")[0];
  const root = new URL("/", url).toString();
  assert.equal((await get(root, { cookie })).status, 200);
  pids = [222]; // the dev server died and something else bound the port
  await new Promise((r) => setTimeout(r, 1100)); // past the 1 s per-proxy check cache
  const r = await get(root, { cookie });
  assert.equal(r.status, 502);
  assert.match(r.body, /different process/);
  const up = await new Promise<string>((resolve) => {
    const sk = net.connect(Number(new URL(url).port), "127.0.0.1", () => sk.write(`GET /ws HTTP/1.1\r\nHost: x\r\nOrigin: ${new URL(url).origin}\r\nConnection: Upgrade\r\nUpgrade: x\r\nCookie: ${cookie}\r\n\r\n`));
    let out = "";
    sk.on("data", (d) => (out += d));
    sk.on("close", () => resolve(out));
    sk.on("error", () => resolve(out));
  });
  assert.equal(up, "", "websocket upgrade to the new process is dropped");
  pids = [];
  assert.equal((await get(root, { cookie })).status, 502, "nobody listening is refused too");
  // Reopening from the app re-checks and accepts the new listener.
  pids = [222];
  const url2 = await pm.open(target, "devA", "127.0.0.1", [222]);
  const cookie2 = (await get(url2)).setCookie!.split(";")[0];
  assert.equal((await get(root, { cookie: cookie2 })).status, 200);
  assert.ok(lookups >= 3, "re-checked per dial, cached 1 s per proxy");
});

test("preview: a keep-alive socket cannot keep dialing after the port changes, the whole proxy is cut", async (t) => {
  let served = 0;
  const upstream = http.createServer((_q, r) => { served++; r.end("dev"); });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const target = (upstream.address() as net.AddressInfo).port;
  let pids = [111];
  const pm = new PreviewManager("127.0.0.1", new WhoisChecker(bin, "owner@example.com"), () => true, async () => pids);
  t.after(() => { pm.stop(); upstream.close(); upstream.closeAllConnections(); });
  const url = await pm.open(target, "devA", "127.0.0.1", [111]);
  const cookie = (await get(url)).setCookie!.split(";")[0];
  const port = Number(new URL(url).port);

  // One raw keep-alive connection, plus a second idle one that must be cut too.
  const open = () => new Promise<net.Socket>((r) => { const s = net.connect(port, "127.0.0.1", () => r(s)); s.on("error", () => {}); });
  const ka = await open();
  const other = await open();
  let kaData = "";
  ka.on("data", (d) => (kaData += d));
  const kaClosed = new Promise<void>((r) => ka.on("close", () => r()));
  const otherClosed = new Promise<void>((r) => other.on("close", () => r()));
  let otherData = "";
  other.on("data", (d) => (otherData += d));
  const reqText = `GET / HTTP/1.1\r\nHost: x\r\nCookie: ${cookie}\r\n\r\n`;
  other.write(reqText);
  ka.write(reqText);
  for (let i = 0; i < 250 && !(kaData.includes("dev") && otherData.includes("dev")); i++) await new Promise((r) => setTimeout(r, 20));
  assert.match(kaData, /^HTTP\/1\.1 200/);
  assert.match(otherData, /^HTTP\/1\.1 200/, "both sockets are live keep-alive connections");
  const servedBefore = served;

  pids = [222];
  await new Promise((r) => setTimeout(r, 1100));
  kaData = "";
  ka.write(reqText); // same socket, second request
  await Promise.race([kaClosed, new Promise((r) => setTimeout(r, 3000))]);
  assert.match(kaData, /^HTTP\/1\.1 502/, "the second request on the kept-alive socket is refused");
  assert.equal(served, servedBefore, "nothing reached the new process");
  await Promise.race([otherClosed, new Promise((_, rej) => setTimeout(() => rej(new Error(`other socket not cut: ${JSON.stringify(otherData.slice(0, 80))}`)), 3000))]);

  // Even if the original listener comes back, the proxy stays closed until the app reopens it.
  pids = [111];
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await get(new URL("/", url).toString(), { cookie })).status, 502);
  await pm.open(target, "devA", "127.0.0.1", [111]);
  assert.equal((await get(new URL("/", url).toString(), { cookie })).status, 200, "reopen re-pins");
});

test("preview: upstream cannot set pajama_preview_* cookies", () => {
  assert.deepEqual(filterSetCookie(["pajama_preview_80=x; Path=/", "a=1", " PAJAMA_PREVIEW_1=y"]), ["a=1"]);
  assert.equal(filterSetCookie("pajama_preview_80=x"), undefined);
});

test("hop-by-hop helper keeps Upgrade only when asked", () => {
  const h = { connection: "Upgrade, x-a", upgrade: "websocket", "x-a": "1", "x-b": "2", "transfer-encoding": "chunked" };
  assert.deepEqual(stripHopByHop(h), { "x-b": "2" });
  assert.deepEqual(stripHopByHop(h, true), { connection: "Upgrade, x-a", upgrade: "websocket", "x-b": "2" });
  assert.equal(stripPreviewCookies("pajama_preview_1=a; b=2; pajama_preview_3000=c"), "b=2");
});

test("preview: a WebSocket upgrade needs the proxy's own Origin", async (t) => {
  const upstream = http.createServer((_q, r) => r.end("dev"));
  upstream.on("upgrade", (_q, sock) => sock.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n"));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const target = (upstream.address() as net.AddressInfo).port;
  const pm = new PreviewManager("127.0.0.1", new WhoisChecker(bin, "owner@example.com"), () => true, async () => [111]);
  t.after(() => { pm.stop(); upstream.close(); upstream.closeAllConnections(); });
  const url = await pm.open(target, "devA", "127.0.0.1", [111]);
  const cookie = (await get(url)).setCookie!.split(";")[0];
  const port = Number(new URL(url).port);
  const upgrade = (origin: string | null) => new Promise<string>((resolve) => {
    const sk = net.connect(port, "127.0.0.1", () => sk.write(`GET /ws HTTP/1.1\r\nHost: x\r\n${origin === null ? "" : `Origin: ${origin}\r\n`}Connection: Upgrade\r\nUpgrade: x\r\nCookie: ${cookie}\r\n\r\n`));
    let out = "";
    sk.on("data", (d) => (out += d));
    sk.on("close", () => resolve(out));
    sk.on("error", () => resolve(out));
  });
  assert.match(await upgrade(`http://127.0.0.1:${port}`), /^HTTP\/1\.1 101/, "own origin passes");
  for (const o of [null, "https://evil.example", `http://127.0.0.1:${port + 1}`, `https://127.0.0.1:${port}`, `http://localhost:${port}`, "null"]) {
    assert.equal(await upgrade(o), "", `refused: ${o}`);
  }
  assert.equal(sameOrigin(`http://127.0.0.1:${port}`, "127.0.0.1", port), true);
  assert.equal(sameOrigin(["a", "b"], "127.0.0.1", port), false);
  assert.equal(sameOrigin("http://[fd7a:115c::1]:8080", "fd7a:115c::1", 8080), true, "IPv6 tailnet address");
  assert.equal(sameOrigin(`http://127.0.0.1:${port}/x`, "127.0.0.1", port), false);
});
