// `clusty serve` against a fake iTerm2 API server on a unix socket (macOS only). The socket's path has
// a space, like iTerm2's own (~/Library/Application Support/iTerm2/private/socket). Checks that the
// bridge really dials the unix socket (the compiled binary runs on Bun, whose `ws` ignores
// createConnection), that it gets through the subscribe and list handshake, and that a server that
// goes away and comes back is retried, never a crash.
//   CLUSTY_TEST_BIN=../dist/clusty-<v>-darwin-arm64 node --test test/binary-iterm2.test.ts
// Without CLUSTY_TEST_BIN it runs the checkout (node src/cli.ts serve), the createConnection path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import protobuf from "protobufjs";
import { WebSocketServer } from "ws";

const BIN = process.env.CLUSTY_TEST_BIN;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROTO = path.join(HERE, "..", "vendor", "api.proto");
const skip = process.platform !== "darwin" ? "iTerm2 is macOS only" : !fs.existsSync(PROTO) ? "vendor/api.proto missing (npm run fetch-proto)" : false;

async function until<T>(f: () => T | undefined | null | false, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A free TCP port on localhost (closed again), for PAJAMA_PORT and a relay URL nobody answers. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => { const p = (s.address() as net.AddressInfo).port; s.close(() => resolve(p)); });
  });
}

/** The fake iTerm2: answers subscriptions and an empty session list, refuses anything else. */
function fakeITerm(sock: string) {
  const root = protobuf.parse(fs.readFileSync(PROTO, "utf8"), { keepCase: true }).root;
  const C = root.lookupType("iterm2.ClientOriginatedMessage");
  const S = root.lookupType("iterm2.ServerOriginatedMessage");
  const seen = { upgrades: [] as http.IncomingHttpHeaders[], requests: [] as string[] };
  const srv = http.createServer((_q, r) => r.writeHead(404).end());
  const wss = new WebSocketServer({ server: srv, handleProtocols: (p) => (p.has("api.iterm2.com") ? "api.iterm2.com" : false) });
  wss.on("headers", (h) => h.push("x-iterm2-protocol-version: 1.24"));
  srv.on("upgrade", (req) => seen.upgrades.push(req.headers));
  wss.on("connection", (ws) => {
    ws.on("message", (data: Buffer) => {
      const m = C.toObject(C.decode(data), { longs: Number, enums: String, oneofs: true, defaults: false }) as Record<string, any>;
      const kind = String(m.submessage);
      seen.requests.push(kind);
      const reply = kind === "notification_request" ? { id: m.id, notification_response: { status: "OK" } }
        : kind === "list_sessions_request" ? { id: m.id, list_sessions_response: {} }
        : { id: m.id, error: `fake iTerm2 does not do ${kind}` };
      ws.send(S.encode(S.fromObject(reply)).finish());
    });
  });
  return {
    seen,
    listen: () => new Promise<void>((r) => { try { fs.unlinkSync(sock); } catch { /* none */ } srv.listen(sock, () => r()); }),
    close: () => new Promise<void>((r) => { for (const c of wss.clients) c.terminate(); srv.close(() => r()); srv.closeAllConnections(); }),
  };
}

test("clusty serve dials iTerm2's unix socket, connects, survives the server going away", { skip, timeout: 120_000 }, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clusty-it2-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const sockDir = path.join(root, "App Support");
  fs.mkdirSync(sockDir);
  const sock = path.join(sockDir, "socket");
  const home = path.join(root, "home");
  const pj = path.join(root, ".pajama");
  fs.mkdirSync(home);
  fs.mkdirSync(pj, { mode: 0o700 });
  const relayPort = await freePort();
  // No Tailscale (direct mode off), a relay nobody answers, the fake iTerm2's socket.
  fs.writeFileSync(path.join(pj, "config.json"), JSON.stringify({
    iterm2Socket: sock, tailscaleBin: path.join(root, "no-tailscale"), relay: { url: `ws://127.0.0.1:${relayPort}` }, ptySource: false,
  }), { mode: 0o600 });

  const it2 = fakeITerm(sock);
  await it2.listen();
  t.after(() => it2.close());

  const cmd = BIN ? [BIN, "serve"] : [process.execPath, "--disable-warning=ExperimentalWarning", path.join(HERE, "..", "src", "cli.ts"), "serve"];
  let out = "";
  const srv = spawn(cmd[0], cmd.slice(1), {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PAJAMA_HOME: pj, PAJAMA_BACKEND: "iterm2", PAJAMA_PORT: String(await freePort()), PAJAMA_ITERM2_NO_COOKIE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  srv.stdout.on("data", (d) => { out += d; });
  srv.stderr.on("data", (d) => { out += d; });
  t.after(() => { if (srv.exitCode === null) srv.kill("SIGKILL"); });
  const alive = () => assert.equal(srv.exitCode, null, `serve exited:\n${out}`);

  await until(() => /iterm2 connected/.test(out) || srv.exitCode !== null, "iterm2 connected", 60_000).catch((e) => { throw new Error(`${e.message}\n${out}`); });
  alive();
  assert.equal(it2.seen.upgrades.length, 1, "one WebSocket upgrade on the unix socket");
  const h = it2.seen.upgrades[0];
  assert.equal(h["sec-websocket-protocol"], "api.iterm2.com");
  assert.equal(h.origin, "ws://localhost/");
  assert.equal(h["x-iterm2-advisory-name"], "Pajama");
  assert.equal(h["x-iterm2-cookie"], undefined, "no cookie in the test mode");
  await until(() => it2.seen.requests.includes("list_sessions_request"), "list_sessions after the subscriptions");
  assert.ok(it2.seen.requests.filter((r) => r === "notification_request").length >= 4, it2.seen.requests.join(","));
  // The temporary alias of the socket (Bun only) is gone once connected.
  if (fs.existsSync(path.join(pj, "run"))) assert.deepEqual(fs.readdirSync(path.join(pj, "run")).filter((n) => n.startsWith("it2-")), []);

  // iTerm2 quits: the bridge logs, retries, stays up. It comes back: a second connection.
  await it2.close();
  await until(() => /iterm2 connect failed|iTerm2 connection closed/.test(out), "reconnect attempt");
  await new Promise((r) => setTimeout(r, 2500)); // a couple of failed retries on a missing socket
  alive();
  await it2.listen();
  await until(() => it2.seen.upgrades.length >= 2, "reconnected after the server came back", 60_000).catch((e) => { throw new Error(`${e.message}\n${out}`); });
  await until(() => (out.match(/iterm2 connected/g) ?? []).length >= 2, "connected again");
  alive();
  srv.kill("SIGTERM");
});
