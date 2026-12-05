import { test } from "node:test";
import assert from "node:assert/strict";
import type { ApprovalAnswer, ApprovalRequest, YapLordOptions } from "../../agent/src/index.ts";
import { defaultAgentFactory, YapLordAgent } from "../src/agent/yaplord.ts";
import { EchoAgent } from "../src/agent/echo.ts";
import type { AgentApproval, AgentApprovalCancel } from "../src/agent/types.ts";

function make() {
  let captured: YapLordOptions | null = null;
  const calls: string[] = [];
  const agent = new YapLordAgent({ tree: () => ({ groups: [], tabs: [] }) }, {
    terminals: {} as YapLordOptions["terminals"],
    auditLogPath: null,
    workDir: "/tmp/pajama-yaplord-agent-test",
    createYapLordFn: (o) => {
      captured = o;
      return {
        say: async (t: string) => void calls.push(`say:${t}`),
        ready: async () => {},
        markActive: () => void calls.push("active"),
        reset: () => void calls.push("reset"),
        history: () => ({ threadId: "th-1", items: [], more: false }),
        brief: async () => ({ generatedAt: 1, headline: "No Claude sessions are open.", items: [] }),
        hookEvent: (e: { event: string }) => void calls.push(`hook:${e.event}`),
        brain: () => ({ current: { provider: "claude" as const, model: "claude-haiku-5-5" }, available: [] }),
        setBrain: (c: { provider: unknown }) => (calls.push(`brain:${String(c.provider)}`), { current: { provider: "openai" as const, model: "gpt-6.1-terra" }, available: [] }),
        close: () => void calls.push("close"),
      };
    },
  });
  return { agent, opts: () => captured!, calls };
}

function req(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    approvalId: "a1", tool: "close_tab", args: { tabId: "t1", jobs: ["zsh"] },
    actionBytes: Buffer.from('pajama-action-v1\nclose_tab\n{"jobs":["zsh"],"tabId":"t1"}'),
    summary: "Close tab", tier: 3, warnings: ["closes the tab"], utterance: "close it", influencedByTerminalOutput: false,
    expiresAt: Date.now() + 60_000, signal: new AbortController().signal, ...over,
  };
}

test("approval request goes out as an approval event with every v1 field, resolveApproval answers it", async () => {
  const { agent, opts } = make();
  const seen: AgentApproval[] = [];
  agent.on("approval", (a) => seen.push(a));
  const answer = opts().requestApproval(req());
  assert.equal(seen.length, 1);
  assert.deepEqual({ ...seen[0], actionBytes: seen[0].actionBytes.toString() }, {
    approvalId: "a1", summary: "Close tab", action: { tool: "close_tab", args: { tabId: "t1", jobs: ["zsh"] } },
    actionBytes: 'pajama-action-v1\nclose_tab\n{"jobs":["zsh"],"tabId":"t1"}', expiresAt: seen[0].expiresAt,
    tier: 3, warnings: ["closes the tab"], utterance: "close it", influencedByTerminalOutput: false,
  });
  agent.resolveApproval("someone-else", true);
  agent.resolveApproval("a1", true);
  assert.deepEqual(await answer, { approvalId: "a1", allow: true } satisfies ApprovalAnswer);
});

test("an aborted request resolves as deny, a cancel from the agent becomes approvalCancel", async () => {
  const { agent, opts } = make();
  const cancels: AgentApprovalCancel[] = [];
  agent.on("approvalCancel", (c) => cancels.push(c));
  const ac = new AbortController();
  const answer = opts().requestApproval(req({ signal: ac.signal }));
  opts().emit({ t: "agent.approval.cancel", approvalId: "a1", reason: "timeout" });
  ac.abort();
  assert.deepEqual(await answer, { approvalId: "a1", allow: false });
  assert.deepEqual(cancels, [{ approvalId: "a1", reason: "timeout" }]);
  agent.resolveApproval("a1", true); // late, ignored
  const pre = new AbortController();
  pre.abort();
  assert.deepEqual(await opts().requestApproval(req({ approvalId: "a2", signal: pre.signal })), { approvalId: "a2", allow: false });
});

test("msg and status events pass through, stop denies open requests", async () => {
  const { agent, opts, calls } = make();
  const events: unknown[] = [];
  agent.on("msg", (m) => events.push(m));
  agent.on("status", (s) => events.push(s));
  opts().emit({ t: "agent.msg", role: "agent", text: "Hi.", speak: true });
  opts().emit({ t: "agent.status", state: "acting", detail: "list_terminals" });
  assert.deepEqual(events, [{ role: "agent", text: "Hi.", speak: true }, { state: "acting", detail: "list_terminals" }]);
  await agent.say("hello", "watch");
  const open = opts().requestApproval(req({ approvalId: "a3" }));
  agent.stop();
  assert.deepEqual(await open, { approvalId: "a3", allow: false });
  assert.deepEqual(calls, ["say:hello", "close"]);
});

test("defaultAgentFactory: PAJAMA_AGENT=echo keeps the echo stub, no iTerm2 falls back to echo", () => {
  const host = { tree: () => ({ groups: [], tabs: [] }) };
  assert.ok(defaultAgentFactory({ PAJAMA_AGENT: "echo" })(host) instanceof EchoAgent);
  assert.ok(defaultAgentFactory({})(host) instanceof EchoAgent, "no iterm in host");
});

test("agent.item and agent.msg seq are forwarded, history passes through", () => {
  const { agent, opts } = make();
  const items: unknown[] = [];
  const msgs: unknown[] = [];
  agent.on("item", (x) => items.push(x));
  agent.on("msg", (x) => msgs.push(x));
  opts().emit({ t: "agent.item", threadId: "th-1", item: { seq: 3, at: 1, kind: "user", text: "hi", source: "phone" } });
  opts().emit({ t: "agent.msg", role: "agent", text: "Ok.", speak: true, seq: 4 });
  assert.deepEqual(items, [{ threadId: "th-1", item: { seq: 3, at: 1, kind: "user", text: "hi", source: "phone" } }]);
  assert.deepEqual(msgs, [{ role: "agent", text: "Ok.", speak: true, seq: 4 }]);
  // Security review M: the terminal-derived mark rides along to the voice service.
  opts().emit({ t: "agent.msg", role: "agent", text: "api: idle.", speak: true, seq: 5, terminalDerived: true });
  assert.deepEqual(msgs[1], { role: "agent", text: "api: idle.", speak: true, seq: 5, terminalDerived: true });
  assert.deepEqual(agent.history(undefined, 10), { threadId: "th-1", items: [], more: false });
});

test("ROUND8 C: the brain rides on status, brain() and setBrain() pass through", () => {
  const { agent, opts, calls } = make();
  const events: unknown[] = [];
  agent.on("status", (st) => events.push(st));
  opts().emit({ t: "agent.status", state: "idle", brain: { provider: "gemini", model: "gemini-3.8-flash" } });
  assert.deepEqual(events, [{ state: "idle", brain: { provider: "gemini", model: "gemini-3.8-flash" } }]);
  assert.deepEqual(agent.brain().current, { provider: "claude", model: "claude-haiku-5-5" });
  assert.equal(agent.setBrain({ provider: "openai" }).current.provider, "openai");
  assert.ok(calls.includes("brain:openai"));
});
