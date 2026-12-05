// ROUND5 briefing over the wire: agent.brief.get, the agent.brief push, the "brief" feature, and
// old phones. The real BridgeServer dispatch (never started, never bound to a port) with a private
// PAJAMA_HOME, and the real Yap Lord briefer on a fake TerminalControl. No model, no iTerm2, no tmux.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-brief-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const { loadConfig } = await import("../src/config.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { createAgent: createEchoAgent } = await import("../src/agent/echo.ts");
const { YapLordAgent } = await import("../src/agent/yaplord.ts");
const { createYapLord, FakeTerminalControl } = await import("../../agent/src/index.ts");

const home = os.homedir();
const tree = () => ({
  groups: [],
  tabs: [
    { id: "tab-1", title: "claude", groupId: null, sessions: [{ id: "sess-1", title: "claude", cwd: `${home}/code/personal/phone-agent`, job: "2.1.327", claude: { status: "waiting" }, claudeVerified: true }] },
    { id: "tab-2", title: "✳ Hero image picker", groupId: null, sessions: [{ id: "sess-2", title: "claude", cwd: `${home}/code/personal/my-web`, job: "2.1.327", claude: { status: "working" }, claudeVerified: true }] },
    { id: "tab-3", title: "zsh", groupId: null, sessions: [{ id: "sess-3", title: "zsh", cwd: home, job: "zsh", claude: null }] },
  ],
});

/** A real BridgeServer whose agent is the real Yap Lord on a fake terminal, with a counted fake reader. */
function makeServer() {
  const terminals = new FakeTerminalControl(tree(), {
    "sess-1": "Bash command\n  npm test\nDo you want to proceed?\n❯ 1. Yes\n  2. No",
    "sess-2": "* Picking the hero image (esc to interrupt)",
  });
  const reads: string[] = [];
  const server = new BridgeServer({
    config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-brief-${process.pid}`, relistMs: 60_000 },
    agentFactory: (host) => new YapLordAgent(host, {
      terminals, auditLogPath: null, workDir: path.join(root, `yaplord-${Math.random().toString(36).slice(2, 8)}`),
      createYapLordFn: (o) => createYapLord({
        ...o,
        thread: false,
        screenCache: false,
        briefing: { pollMs: 30, debounceMs: 120, waitMs: 500 },
        queryFn: ((p: { prompt: AsyncIterable<unknown> }) => Object.assign((async function* () { for await (const _ of p.prompt) { /* never answers */ } })(), { close() {} })) as never,
        summarizer: async (screen: string) => {
          reads.push(screen);
          return screen.includes("npm test")
            ? { state: "claude_awaiting_approval", reason: "waiting_for_approval", subject: "npm test", summary: "x" }
            : { state: "claude_working", reason: "working", subject: "hero image", summary: "x" };
        },
        log: () => {},
      }),
    }),
  });
  const s = server as unknown as {
    dispatch(c: unknown, m: unknown): Promise<void>;
    conns: Set<unknown>;
    accountOf(sid: string, kind: string): { label: string } | null;
    agent: { stop?(): void };
  };
  // The tmux backend is not started here: pretend sess-1 and sess-2 are live panes and give sess-1 an account.
  server.iterm.findSession = ((sid: string) => (sid === "sess-1" || sid === "sess-2" ? { id: sid } : undefined)) as never;
  s.accountOf = (sid: string) => (sid === "sess-1" ? { label: "personal" } : null);
  return { server, s, terminals, reads };
}

function conn(name: string) {
  const sent: Record<string, unknown>[] = [];
  return { deviceId: name, authed: true, briefs: false, send: (o: unknown) => sent.push(JSON.parse(JSON.stringify(o))), sent };
}

// "reason" is ROUND7 (optional, waiting only). "evidence" is local and must never be on the wire.
const ITEM_KEYS = ["account", "doing", "folder", "needs", "reason", "sessionId", "status", "tabId", "task", "title", "updatedAt"];
const STATUSES = ["waiting", "working", "idle", "done", "gone"];

/** The docs/ROUND5.md section 2 contract, field by field. */
function assertContract(b: Record<string, any>) {
  assert.equal(typeof b.generatedAt, "number");
  assert.ok(b.generatedAt > 1_700_000_000_000, "ms epoch");
  assert.equal(typeof b.headline, "string");
  assert.ok(Array.isArray(b.items));
  for (const i of b.items) {
    for (const k of Object.keys(i)) assert.ok(ITEM_KEYS.includes(k), `unexpected item field ${k}`);
    assert.equal(typeof i.tabId, "string");
    assert.equal(typeof i.sessionId, "string");
    assert.equal(typeof i.title, "string");
    assert.equal(typeof i.folder, "string");
    if ("account" in i) assert.equal(typeof i.account, "string");
    if ("reason" in i) {
      assert.equal(i.status, "waiting", "a reason only on waiting items");
      assert.ok(["permission", "question", "review", "stalled", "takeover"].includes(i.reason), i.reason);
    }
    assert.ok(STATUSES.includes(i.status), i.status);
    if (i.task !== null) {
      assert.deepEqual(Object.keys(i.task).sort(), ["at", "from", "text"]);
      assert.equal(typeof i.task.text, "string");
      assert.ok(i.task.from === "yaplord" || i.task.from === "unknown");
      assert.equal(typeof i.task.at, "number");
    }
    assert.ok(i.needs === null || typeof i.needs === "string");
    assert.ok(i.doing === null || typeof i.doing === "string");
    assert.equal(typeof i.updatedAt, "number");
  }
}

test("agent.brief.get replies with the ROUND5 shape, ordered, with the account label and the machine", async (t) => {
  const { server, s } = makeServer();
  t.after(() => s.agent.stop?.());
  assert.ok(server.machine.features.includes("brief"), "hello.machine.features has brief");
  const phone = conn("PAJAMA-TEST-new");
  await s.dispatch(phone, { t: "agent.brief.get", id: "b1" });
  assert.equal(phone.sent.length, 1);
  const r = phone.sent[0] as Record<string, any>;
  assert.equal(r.t, "ok");
  assert.equal(r.id, "b1");
  assertContract(r);
  assert.deepEqual(r.machine, server.machineRef);
  assert.deepEqual(r.items.map((i: any) => i.sessionId), ["sess-1", "sess-2"], "Claude panes only, waiting first");
  assert.equal(r.items[0].status, "waiting");
  assert.equal(r.items[0].needs, "Approval for npm test");
  assert.equal(r.items[0].account, "personal");
  assert.equal(r.items[0].folder, "~/code/personal/phone-agent");
  assert.equal(r.items[1].account, undefined, "no account known: the field is left out");
  assert.equal(r.items[1].doing, "Working on hero image");
  assert.deepEqual(r.items[1].task?.text, "Hero image picker");
  assert.equal(r.items[1].task?.from, "unknown");
  assert.equal(r.headline, "1 Claude needs you: phone-agent wants approval for npm test. 1 working.");
});

test("agent.brief is pushed (debounced) only to phones that asked, an old phone that never asks gets nothing", async (t) => {
  const { s, terminals, reads } = makeServer();
  t.after(() => s.agent.stop?.());
  const oldPhone = conn("PAJAMA-TEST-old");
  const newPhone = conn("PAJAMA-TEST-new");
  const unauthed = { ...conn("PAJAMA-TEST-preauth"), authed: false, briefs: true };
  s.conns.add(oldPhone);
  s.conns.add(newPhone);
  s.conns.add(unauthed);
  await sleep(150);
  // Nobody asked yet: a state change builds nothing and reads nothing.
  terminals.tree.tabs[1].sessions[0].claude = { status: "idle" };
  await sleep(400);
  assert.equal(reads.length, 0, "no model call while no phone asked");
  assert.equal(oldPhone.sent.length + newPhone.sent.length + unauthed.sent.length, 0);

  await s.dispatch(newPhone, { t: "agent.brief.get", id: "b1" });
  const readsAfterGet = reads.length;
  newPhone.sent.length = 0;
  terminals.tree.tabs[0].sessions[0].claude = { status: "working" };
  await sleep(40);
  terminals.tree.tabs[1].sessions[0].claude = { status: "waiting" };
  await sleep(500);
  const pushes = newPhone.sent.filter((m) => m.t === "agent.brief");
  assert.equal(pushes.length, 1, "two changes inside the debounce window are one push");
  assertContract(pushes[0]);
  assert.deepEqual((pushes[0].items as any[]).map((i) => i.status), ["waiting", "working"]);
  assert.equal(oldPhone.sent.length, 0, "the old phone never asked and never gets agent.brief");
  assert.equal(unauthed.sent.length, 0, "an unauthenticated socket never gets one");
  assert.ok(reads.length - readsAfterGet <= 2, "at most one read per changed pane");
  // Nothing changes: no more pushes.
  await sleep(400);
  assert.equal(newPhone.sent.filter((m) => m.t === "agent.brief").length, 1);
});

test("an echo bridge has no brief feature and refuses agent.brief.get with a code, other requests are unchanged", async () => {
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-brief-echo-${process.pid}`, relistMs: 60_000 }, agentFactory: createEchoAgent });
  const s = server as unknown as { dispatch(c: unknown, m: unknown): Promise<void> };
  assert.ok(!server.machine.features.includes("brief"));
  assert.ok(server.machine.features.includes("resume"), "the older features stay");
  const phone = conn("PAJAMA-TEST-echo");
  await assert.rejects(s.dispatch(phone, { t: "agent.brief.get", id: "x" }), (e: Error & { code?: string }) => e.code === "E_NO_BRIEF");
  await s.dispatch(phone, { t: "ping", id: "p" });
  assert.deepEqual(phone.sent, [{ t: "ok", id: "p" }]);
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test("H6: agent.brief.get before auth closes the socket with 4401 and never builds a briefing", async (t) => {
  const { server, s } = makeServer();
  t.after(() => s.agent.stop?.());
  let built = 0;
  const agent = (server as unknown as { agent: { brief(): Promise<unknown> } }).agent;
  const real = agent.brief.bind(agent);
  agent.brief = async () => { built++; return real(); };
  const closes: Array<[number, string]> = [];
  const sent: unknown[] = [];
  const preauth = { authed: false, pairing: false, briefs: false, ip: "100.64.0.99", deviceId: null, wire: { close: (code: number, why: string) => closes.push([code, why]) }, send: (o: unknown) => sent.push(o) };
  await (server as unknown as { onMessage(c: unknown, m: unknown): Promise<void> }).onMessage(preauth, { t: "agent.brief.get", id: "x" });
  assert.deepEqual(closes, [[4401, "not authenticated"]]);
  assert.deepEqual(sent, []);
  assert.equal(built, 0);
  assert.equal(preauth.briefs, false, "a pre-auth socket is never subscribed");
});
