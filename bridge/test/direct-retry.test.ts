// Tailscale coming up after the bridge: direct mode turns itself on, no restart needed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-direct-retry-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");

const { loadConfig } = await import("../src/config.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createAgent } = await import("../src/agent/echo.ts");

type Direct = {
  tls: object | null; fp: string; ip: string; directRetryMs: number; directRetry: object | null; stopped: boolean;
  preview: { stop(): void } | null;
  listenDirect(tls: object): Promise<void>; prepareDirect(): Promise<void>; scheduleDirectRetry(): void;
};

async function until(f: () => boolean, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A tailscale CLI that answers only while `up` exists. */
function fakeTailscale(name: string): { bin: string; up: string } {
  const up = path.join(root, `${name}-up`);
  const bin = path.join(root, `${name}-tailscale`);
  fs.writeFileSync(bin, `#!/bin/sh\n[ -e "${up}" ] || { echo "no current Tailscale IPs; state: Stopped" >&2; exit 1; }\ncase "$1" in ip) echo 100.64.0.9 ;; status) echo '{"Self":{"DNSName":"t.example.ts.net.","UserID":1},"User":{"1":{"LoginName":"me@example.com"}}}' ;; *) exit 1 ;; esac\n`, { mode: 0o755 });
  return { bin, up };
}

function bridge(bin: string): Direct {
  const s = new BridgeServer({
    config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-direct-${process.pid}`, tailscaleBin: bin, relay: { url: "ws://127.0.0.1:9" } },
    agentFactory: createAgent,
  }) as unknown as Direct;
  s.directRetryMs = 20;
  return s;
}

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test("direct mode turns on once Tailscale is up, also after a failed listen", async () => {
  const { bin, up } = fakeTailscale("late");
  const s = bridge(bin);
  let listens = 0;
  s.listenDirect = async () => { if (++listens === 1) throw new Error("listen EADDRNOTAVAIL"); };

  await s.prepareDirect();
  assert.equal(s.tls, null, "Tailscale down: direct mode off");
  s.scheduleDirectRetry();
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(listens, 0, "nothing listens while Tailscale is down");

  fs.writeFileSync(up, "");
  await until(() => listens === 2 && s.directRetry === null, "direct mode on");
  assert.ok(s.tls);
  assert.equal(s.ip, "100.64.0.9");
  assert.match(s.fp, /^[0-9a-f]{64}$/);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(listens, 2, "no more retries once it listens");
  s.preview?.stop();
});

test("a stopped bridge never starts listening", async () => {
  const { bin, up } = fakeTailscale("stopped");
  const s = bridge(bin);
  let listens = 0;
  s.listenDirect = async () => { listens++; };
  await s.prepareDirect();
  s.scheduleDirectRetry();
  s.stopped = true;
  fs.writeFileSync(up, "");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(listens, 0);
  s.preview?.stop();
});
