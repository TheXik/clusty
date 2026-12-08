// A bridge that dies must say why in bridge.log, not only on stderr (launchd and Clusty show just
// "code 1"). Child processes with a temp HOME and PAJAMA_HOME, never the real ~/.pajama or port 7878.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function tempHome(): { home: string; pajama: string; env: NodeJS.ProcessEnv } {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-fatal-")));
  const pajama = path.join(home, ".pajama");
  fs.mkdirSync(pajama, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PAJAMA_HOME: pajama, PAJAMA_AGENT: "echo", PAJAMA_PORT: "17999" };
  delete env.PAJAMA_BACKEND;
  delete env.PAJAMA_TMUX_SOCKET;
  return { home, pajama, env };
}

function lines(pajama: string): Record<string, unknown>[] {
  const f = path.join(pajama, "logs", "bridge.log");
  return fs.readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l));
}

test("a throwing startup exits 1 and leaves a fatal line in bridge.log (0600)", () => {
  const { home, pajama, env } = tempHome();
  try {
    // Fails in BridgeServer.start before anything listens: the relay is turned off and tailscale is not
    // where the config says, so a phone would have no way in.
    fs.writeFileSync(path.join(pajama, "config.json"), JSON.stringify({
      backend: "tmux", tmuxSocket: `pajama-test-${process.pid}-fatal`, tailscaleBin: path.join(home, "no-such-tailscale"), relay: { enabled: false },
    }));
    const r = spawnSync(process.execPath, [path.join(SRC, "cli.ts"), "serve"], { env, encoding: "utf8", timeout: 30_000 });
    assert.equal(r.status, 1, `exit code (stderr: ${r.stderr})`);
    assert.match(r.stderr, /\[fatal\] startup failed: .*no-such-tailscale/);
    const fatal = lines(pajama).filter((l) => l.level === "fatal");
    assert.equal(fatal.length, 1);
    assert.equal(fatal[0].msg, "startup failed");
    assert.match(String(fatal[0].err), /no-such-tailscale/);
    assert.ok(typeof fatal[0].ts === "string" && !Number.isNaN(Date.parse(String(fatal[0].ts))));
    assert.equal(fs.statSync(path.join(pajama, "logs", "bridge.log")).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("no Tailscale and no relay block: serve keeps running relay only, with a plain first-run line", async () => {
  const { home, pajama, env } = tempHome();
  // pty backend: no iTerm2, no tmux. No device and no pairing, so nothing dials the hosted relay.
  fs.writeFileSync(path.join(pajama, "config.json"), JSON.stringify({ backend: "pty", tailscaleBin: path.join(home, "no-such-tailscale") }));
  const srv = spawn(process.execPath, [path.join(SRC, "cli.ts"), "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  srv.stdout.on("data", (d) => { out += String(d); });
  srv.stderr.on("data", (d) => { out += String(d); });
  try {
    const end = Date.now() + 20_000;
    while (!/Clusty is running/.test(out) && srv.exitCode === null && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.equal(srv.exitCode, null, `serve exited:\n${out}`);
    assert.match(out, /phones connect through the relay/);
    assert.match(out, /relay mode on.*wss:\/\/relay\.clusty\.lukashellesch\.com/);
    assert.match(out, /Clusty is running\. Next: install the Clusty app on your phone, then run `clusty pair`/);
    assert.doesNotMatch(out, /tailscale|direct mode|warn|fatal/i, "no Tailscale jargon and no warning when Tailscale is simply absent");
    assert.doesNotMatch(out, /bridge listening/, "nothing binds a network port");
  } finally {
    srv.kill("SIGTERM");
    await new Promise((r) => srv.exitCode !== null ? r(null) : srv.once("exit", r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Tailscale up but no usable certificate: serve keeps running relay only", async () => {
  const { home, pajama, env } = tempHome();
  // A Tailscale that answers, and a certificate the bridge cannot use (the same path a missing
  // openssl takes). Direct mode goes off, the relay must stay up.
  const ts = path.join(home, "tailscale");
  fs.writeFileSync(ts, `#!/bin/sh\ncase "$1" in ip) echo 100.64.0.9 ;; status) echo '{"Self":{"DNSName":"t.example.ts.net.","UserID":1},"User":{"1":{"LoginName":"me@example.com"}}}' ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(pajama, "tls-cert.pem"), "not a certificate", { mode: 0o600 });
  fs.writeFileSync(path.join(pajama, "tls-key.pem"), "not a key", { mode: 0o600 });
  fs.writeFileSync(path.join(pajama, "config.json"), JSON.stringify({ backend: "pty", tailscaleBin: ts }));
  const srv = spawn(process.execPath, [path.join(SRC, "cli.ts"), "serve"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  srv.stdout.on("data", (d) => { out += String(d); });
  srv.stderr.on("data", (d) => { out += String(d); });
  try {
    const end = Date.now() + 20_000;
    while (!/Clusty is running/.test(out) && srv.exitCode === null && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.equal(srv.exitCode, null, `serve exited:\n${out}`);
    assert.match(out, /direct mode off \(no TLS certificate\), relay only/);
    assert.match(out, /relay mode on/);
    assert.doesNotMatch(out, /fatal|bridge listening/);
  } finally {
    srv.kill("SIGTERM");
    await new Promise((r) => srv.exitCode !== null ? r(null) : srv.once("exit", r));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ensureCert names the missing openssl in a sentence", async () => {
  const { home, pajama } = tempHome();
  const before = process.env.PAJAMA_HOME;
  process.env.PAJAMA_HOME = pajama;
  try {
    const { ensureCert, NO_OPENSSL } = await import("../src/server/tls.ts");
    assert.throws(() => ensureCert("h.example.ts.net", "100.64.0.9", path.join(home, "no-openssl")), (e: Error) => e.message === NO_OPENSSL);
    assert.match(NO_OPENSSL, /^The openssl command is missing\..*Install openssl/);
  } finally {
    if (before === undefined) delete process.env.PAJAMA_HOME; else process.env.PAJAMA_HOME = before;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("an unhandled rejection and an uncaught exception exit 1, keep the pending async lines and log fatal", () => {
  for (const [kind, crash, msg] of [
    ["rejection", `Promise.reject(new Error("boom-rejection"));`, "unhandled rejection"],
    ["exception", `setTimeout(() => { throw new Error("boom-exception"); }, 0);`, "uncaught exception"],
  ] as const) {
    const { home, pajama, env } = tempHome();
    try {
      const script = path.join(home, "crash.ts");
      fs.writeFileSync(script, [
        `import { initLog, installFatalHandlers, log } from ${JSON.stringify(path.join(SRC, "log.ts"))};`,
        `installFatalHandlers();`,
        `initLog({ echo: false });`,
        // Still in the async stream's buffer when the crash comes.
        `for (let i = 0; i < 500; i++) log.info("pending", { i });`,
        crash,
      ].join("\n"));
      const r = spawnSync(process.execPath, [script], { env, encoding: "utf8", timeout: 30_000 });
      assert.equal(r.status, 1, `${kind}: exit code (stderr: ${r.stderr})`);
      assert.match(r.stderr, new RegExp(`\\[fatal\\] ${msg}: .*boom-${kind}`));
      const all = lines(pajama);
      assert.equal(all.filter((l) => l.msg === "pending").length, 500, `${kind}: every pending line was flushed`);
      const fatal = all.filter((l) => l.level === "fatal");
      assert.equal(fatal.length, 1, kind);
      assert.equal(fatal[0].msg, msg);
      assert.match(String(fatal[0].err), new RegExp(`boom-${kind}`));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});
