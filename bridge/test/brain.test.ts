// ROUND8 section C wire: agent.brain.get and agent.brain.set on a real BridgeServer with the real
// Yap Lord on a fake terminal. A settings change from an authenticated phone: no approval key.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
const { loadConfig } = await import("../src/config.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { YapLordAgent } = await import("../src/agent/yaplord.ts");
const { createYapLord, FakeTerminalControl } = await import("../../agent/src/index.ts");

const KEY = "sk-test-bridge-0123456789abcdefghijklmnop";

function makeServer() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-brain-"));
  fs.mkdirSync(path.join(root, "keys"), { mode: 0o700 });
  fs.writeFileSync(path.join(root, "keys", "openai"), `${KEY}\n`, { mode: 0o600 });
  // Claude runs only on an Anthropic API key, never the subscription login.
  fs.writeFileSync(path.join(root, "keys", "anthropic"), `${KEY}-ant\n`, { mode: 0o600 });
  const terminals = new FakeTerminalControl({ groups: [], tabs: [] }, {});
  const server = new BridgeServer({
    config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-brain-${process.pid}`, relistMs: 60_000 },
    agentFactory: (host) => new YapLordAgent(host, {
      terminals, auditLogPath: path.join(root, "agent-audit.log"), workDir: path.join(root, "yaplord"),
      createYapLordFn: (o) => createYapLord({
        ...o,
        screenCache: false,
        briefing: false,
        queryFn: ((p: { prompt: AsyncIterable<unknown> }) => Object.assign((async function* () { for await (const _ of p.prompt) { /* never answers */ } })(), { close() {} })) as never,
        summarizer: async () => ({ state: "idle", reason: "none", subject: "", summary: "x" }),
        log: () => {},
      }),
    }),
  });
  const s = server as unknown as { dispatch(c: unknown, m: unknown): Promise<void>; onMessage(c: unknown, m: unknown): Promise<void>; conns: Set<unknown>; agent: { stop?(): void } };
  return { server, s, root };
}

function conn(name: string) {
  const sent: Record<string, unknown>[] = [];
  return { deviceId: name, authed: true, briefs: false, send: (o: unknown) => sent.push(JSON.parse(JSON.stringify(o))), sent };
}

test("agent.brain.get: current brain and every choice with needsKey, never a key", async (t) => {
  const { s, root } = makeServer();
  t.after(() => { s.agent.stop?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const phone = conn("PAJAMA-TEST-brain");
  await s.dispatch(phone, { t: "agent.brain.get", id: "g" });
  const r = phone.sent[0] as { t: string; id: string; current: unknown; available: Array<{ provider: string; needsKey: boolean; keyFile?: string }> };
  assert.equal(r.t, "ok");
  assert.deepEqual(r.current, { provider: "claude", model: "claude-haiku-5-5" });
  assert.deepEqual(r.available.map((a) => [a.provider, a.needsKey]), [["claude", false], ["openai", false], ["gemini", true]]);
  assert.match(String(r.available.find((a) => a.provider === "gemini")!.keyFile), /keys\/gemini$/);
  assert.ok(!JSON.stringify(phone.sent).includes(KEY));
});

test("agent.brain.set: switches, the status carries the brain, a brain without a key is refused, before auth closes", async (t) => {
  const { s, root } = makeServer();
  t.after(() => { s.agent.stop?.(); fs.rmSync(root, { recursive: true, force: true }); });
  const watcher = conn("PAJAMA-TEST-other");
  s.conns.add(watcher);
  const phone = conn("PAJAMA-TEST-brain");
  await s.dispatch(phone, { t: "agent.brain.set", id: "s1", provider: "openai", model: "gpt-6.1-terra" });
  assert.deepEqual((phone.sent[0] as { current: unknown }).current, { provider: "openai", model: "gpt-6.1-terra" });
  const st = watcher.sent.filter((m) => m.t === "agent.status").at(-1) as { brain?: unknown };
  assert.deepEqual(st.brain, { provider: "openai", model: "gpt-6.1-terra" }, "every client sees the new brain");
  assert.equal(fs.statSync(path.join(root, "brain.json")).mode & 0o777, 0o600, "persisted 0600");
  await assert.rejects(s.dispatch(phone, { t: "agent.brain.set", id: "s2", provider: "gemini" }), (e: Error & { code?: string }) => e.code === "E_NEEDS_KEY");
  await assert.rejects(s.dispatch(phone, { t: "agent.brain.set", id: "s3", provider: "mistral" }), (e: Error & { code?: string }) => e.code === "E_UNKNOWN_BRAIN");
  assert.match(fs.readFileSync(path.join(root, "agent-audit.log"), "utf8"), /"ev":"brain.set","provider":"openai","model":"gpt-6.1-terra","ok":true/);
  const closes: Array<[number, string]> = [];
  const pre = { authed: false, pairing: false, ip: "100.64.0.98", deviceId: null, wire: { close: (code: number, why: string) => closes.push([code, why]) }, send: () => {} };
  await s.onMessage(pre, { t: "agent.brain.set", id: "x", provider: "claude" });
  assert.deepEqual(closes, [[4401, "not authenticated"]]);
  assert.ok(!JSON.stringify([phone.sent, watcher.sent]).includes(KEY));
});
