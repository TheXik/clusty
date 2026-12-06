// ROUND8 section C: the switchable brain. Every brain (Claude through the Agent SDK, OpenAI and
// Gemini through the AI SDK) runs the SAME tools and the SAME gate. These tests drive one scripted
// conversation through each brain and compare the gate decisions, then check the key files, that
// no key reaches a log, and a switch in the middle of a thread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { availability, BrainKeys, keyFileProblem, parseBrainChoice, readKeyFile } from '../src/brains.ts';
import { FakeTerminalControl, demoTree } from '../src/fake.ts';
import type { AgentServerMessage, ApprovalRequest } from '../src/types.ts';
import { createYapLord, type YapLordOptions } from '../src/yaplord.ts';

type Opts = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Step = { tools?: Array<{ name: string; input: Record<string, unknown> }>; text?: string };

/** One conversation, three utterances, the model's steps for each. Same for every brain. */
const UTTERANCES = ["what's going on", 'tell the api fixes tab to run the tests', 'is the api ok, then send the fix'];
const PLAN: Step[][] = [
  [{ tools: [{ name: 'brief_me', input: {} }] }, { text: 'ok' }],
  [{ tools: [{ name: 'send_to_terminal', input: { sessionId: 'sess-5', text: 'run the tests' } }] }, { text: 'Sent it.' }],
  [{ tools: [{ name: 'terminal_status', input: { sessionId: 'sess-4' } }] }, { tools: [{ name: 'send_to_terminal', input: { sessionId: 'sess-5', text: 'fix the db' } }] }, { text: 'Done.' }],
];

const KEY = 'sk-test-0123456789abcdefghijklmnopqrstuvwxyz';

function writeKey(dir: string, name: string, key = KEY, mode = 0o600): string {
  mkdirSync(dir, { recursive: true });
  const f = path.join(dir, name);
  writeFileSync(f, `${key}\n`, { mode });
  chmodSync(f, mode);
  return f;
}

/** A fake Claude Agent SDK that runs a plan the way the SDK does: assistant tool_use, hook, canUseTool, handler. */
function claudeQuery(plans: () => Step[][], received: string[]) {
  let turnNo = 0;
  return ((params: { prompt: AsyncIterable<{ message: { content: string } }>; options: Opts }) => {
    const o = params.options;
    const gen = (async function* () {
      for await (const m of params.prompt) {
        received.push(m.message.content);
        const steps = plans()[turnNo++] ?? [{ text: 'ok' }];
        let n = 0;
        for (const st of steps) {
          const id = `m-${turnNo}-${n++}`;
          if (st.text) yield { type: 'assistant', parent_tool_use_id: null, message: { id, content: [{ type: 'text', text: st.text }] } };
          if (!st.tools) continue;
          const calls = st.tools.map((t, i) => ({ ...t, id: `toolu_${turnNo}_${n}_${i}` }));
          yield { type: 'assistant', parent_tool_use_id: null, message: { id, content: calls.map((c) => ({ type: 'tool_use', id: c.id, name: `mcp__yaplord__${c.name}`, input: c.input })) } };
          for (const c of calls) {
            const full = `mcp__yaplord__${c.name}`;
            await o.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: full });
            const p = await o.canUseTool(full, c.input, { toolUseID: c.id });
            if (p.behavior === 'allow') await o.mcpServers.yaplord.instance._registeredTools[c.name].handler(p.updatedInput, { _meta: { 'claudecode/toolUseId': c.id } });
          }
          yield { type: 'user', parent_tool_use_id: null, message: { content: [] } };
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: steps.length, duration_api_ms: 1, total_cost_usd: 0 };
      }
    })();
    return Object.assign(gen, { close() {} });
  }) as never;
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

/** An AI SDK mock model that answers each model call with the next step of the plan. */
function mockModel(plans: () => Step[][], prompts: unknown[]) {
  let flat: Step[] | null = null;
  let i = 0;
  return new MockLanguageModelV4({
    doStream: async (call) => {
      prompts.push(call.prompt);
      flat ??= plans().flat();
      const st = flat[i++] ?? { text: 'ok' };
      const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }, { type: 'response-metadata', id: `r${i}`, modelId: 'mock', timestamp: new Date(0) }];
      if (st.text) chunks.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: st.text }, { type: 'text-end', id: 't' });
      for (const [k, t] of (st.tools ?? []).entries()) chunks.push({ type: 'tool-call', toolCallId: `call_${i}_${k}`, toolName: t.name, input: JSON.stringify(t.input) });
      chunks.push({ type: 'finish', finishReason: { unified: st.tools ? 'tool-calls' : 'stop', raw: undefined }, usage });
      return { stream: simulateReadableStream({ chunks: chunks as never[] }) };
    },
  });
}

function harness(o: { brain?: YapLordOptions['brain']; plans?: () => Step[][]; aiPlans?: () => Step[][]; root?: string; keyFor?: string[]; noClaudeKey?: boolean; extra?: Partial<YapLordOptions> } = {}) {
  const root = o.root ?? mkdtempSync(path.join(os.tmpdir(), 'yaplord-brain-'));
  const { tree, screens } = demoTree(root);
  const terminals = new FakeTerminalControl(tree, screens);
  const emitted: AgentServerMessage[] = [];
  const approvals: ApprovalRequest[] = [];
  const logs: string[] = [];
  const received: string[] = [];
  const prompts: unknown[] = [];
  const plans = o.plans ?? (() => PLAN);
  for (const k of [...(o.noClaudeKey ? [] : ['anthropic']), ...(o.keyFor ?? [])]) writeKey(path.join(root, 'keys'), k);
  const model = mockModel(o.aiPlans ?? plans, prompts);
  const agent = createYapLord({
    terminals,
    workDir: path.join(root, 'yaplord'),
    workerRoots: [root],
    auditLogPath: path.join(root, 'logs', 'agent-audit.log'),
    queryFn: claudeQuery(plans, received),
    languageModelFor: () => model,
    summarizer: async () => ({ state: 'error', reason: 'connection_refused', subject: 'database', summary: 'Error, a connection was refused (database).' }),
    emit: (m) => emitted.push(m),
    requestApproval: async (req) => (approvals.push(req), { approvalId: req.approvalId, allow: true }),
    log: (l) => logs.push(l),
    ...(o.brain ? { brain: o.brain } : {}),
    ...(o.extra ?? {}),
  });
  return { agent, root, terminals, emitted, approvals, logs, received, prompts, auditFile: path.join(root, 'logs', 'agent-audit.log') };
}

const spoken = (e: AgentServerMessage[]) => e.filter((m) => m.t === 'agent.msg').map((m) => (m as { text: string }).text);

/** What the gate decided, without per-run ids. */
const decisions = (h: ReturnType<typeof harness>) => ({
  approvals: h.approvals.map((a) => ({ tool: a.tool, tier: a.tier, influenced: a.influencedByTerminalOutput, readBack: a.readBack ?? null, utterance: a.utterance, bytes: a.actionBytes.toString('utf8'), warnings: a.warnings })),
  sent: h.terminals.calls.filter((c) => c.op === 'sendText' || c.op === 'sendKey'),
  readBacks: spoken(h.emitted).filter((l) => l.startsWith('Check your phone')),
});

for (const provider of ['claude', 'openai', 'gemini'] as const) {
  test(`brain ${provider}: one conversation gives the same gate decisions (tier 2 vs 3, sticky influence, read-back)`, async () => {
    const h = harness({ brain: { provider, model: provider === 'claude' ? 'claude-haiku-5-5' : 'mock-model' }, keyFor: ['openai', 'gemini'] });
    for (const u of UTTERANCES) await h.agent.say(u);
    const d = decisions(h);
    assert.equal(d.approvals.length, 2);
    // The briefing of turn 1 stays in the model context (audit #3): every later turn is influenced.
    assert.deepEqual(d.approvals.map((a) => [a.tier, a.influenced]), [[2, true], [3, true]], 'his literal words stay tier 2, model-composed text after a read is tier 3');
    assert.ok(d.approvals[0].warnings.includes('matches what you said'));
    assert.equal(d.approvals[0].readBack, 'Check your phone to approve sending to the SERVER tab.', 'generic in an influenced context');
    assert.equal(d.approvals[1].readBack, null, 'the card field stays tier 1 and 2');
    assert.deepEqual(d.readBacks, ['Check your phone to approve sending to the SERVER tab.', 'Check your phone to approve sending to the SERVER tab.'], 'every tier spoken once, generic in the influenced context');
    assert.deepEqual(d.sent.map((c) => (c.op === 'sendText' ? c.text : c.key)), ['run the tests', 'enter', 'fix the db', 'enter']);
    assert.ok(!spoken(h.emitted).includes('ok'), 'model text after a code-spoken briefing stays silent on every brain');
    assert.equal(h.agent.brain().current.provider, provider);
    if (provider !== 'claude') assert.equal(h.received.length, 0, 'the Claude SDK was never used');
    else assert.equal(h.prompts.length, 0, 'the AI SDK was never used');
    h.agent.close();
  });
}

test('every brain makes byte-identical approval requests for the same tool calls', async () => {
  const runs = [];
  for (const provider of ['claude', 'openai', 'gemini'] as const) {
    const h = harness({ brain: { provider, model: provider === 'claude' ? 'claude-haiku-5-5' : 'mock-model' }, keyFor: ['openai', 'gemini'] });
    for (const u of UTTERANCES) await h.agent.say(u);
    runs.push(decisions(h));
    h.agent.close();
  }
  assert.deepEqual(runs[1], runs[0], 'openai == claude');
  assert.deepEqual(runs[2], runs[0], 'gemini == claude');
});

test('a denied approval and a foreign tool are refused the same way on an AI brain', async () => {
  const h = harness({
    brain: { provider: 'openai', model: 'mock-model' }, keyFor: ['openai'],
    plans: () => [[{ tools: [{ name: 'close_tab', input: { tabId: 'tab-3' } }, { name: 'Bash', input: { command: 'ls' } }] }, { text: 'Not done.' }]],
    extra: { requestApproval: async (req) => ({ approvalId: req.approvalId, allow: false }) },
  });
  await h.agent.say('close the thesis tab');
  assert.equal(h.terminals.calls.filter((c) => c.op === 'closeTab').length, 0, 'denied on the phone: nothing closed');
  const lastPrompt = JSON.stringify(h.prompts.at(-1));
  assert.match(lastPrompt, /E_DENIED/);
  assert.match(lastPrompt, /not available to Yap Lord/);
  h.agent.close();
});

test('key files: only a regular 0600 file owned by this user, never a symlink, never printed', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yaplord-keys-'));
  assert.equal(keyFileProblem(path.join(dir, 'openai')), 'missing');
  const f = writeKey(dir, 'openai');
  assert.equal(keyFileProblem(f), null);
  assert.deepEqual(readKeyFile(f), { ok: true, key: KEY });
  chmodSync(f, 0o644);
  assert.equal(keyFileProblem(f), 'mode 644, must be 600');
  assert.equal(readKeyFile(f).ok, false);
  chmodSync(f, 0o600);
  assert.equal(keyFileProblem(f, (process.getuid?.() ?? 0) + 1), 'not owned by this user');
  const link = path.join(dir, 'gemini');
  symlinkSync(f, link);
  assert.equal(keyFileProblem(link), 'not a regular file', 'a symlink is refused');
  writeFileSync(path.join(dir, 'empty'), '', { mode: 0o600 });
  assert.equal(keyFileProblem(path.join(dir, 'empty')), 'empty');
  const short = writeKey(dir, 'short', 'abc');
  assert.equal(readKeyFile(short).ok, false, 'not key-shaped');
  const av = availability(new BrainKeys(dir), { provider: 'claude', model: 'claude-haiku-5-5' });
  assert.deepEqual(av.map((a) => [a.provider, a.needsKey]), [['claude', true], ['openai', false], ['gemini', true]]);
  assert.ok(!JSON.stringify(av).includes(KEY), 'availability never carries the key');
  assert.throws(() => parseBrainChoice({ provider: 'mistral' }), /provider must be one of/);
  assert.throws(() => parseBrainChoice({ provider: 'openai', model: 'gpt 6; rm' }), /model must be/);
  assert.deepEqual(parseBrainChoice({ provider: 'gemini' }), { provider: 'gemini', model: 'gemini-3.8-flash' });
});

test('a brain whose key is missing reports needsKey, cannot be selected, and a refused key at boot falls back to Claude', async () => {
  const h = harness({ keyFor: ['openai'] });
  const st = h.agent.brain();
  assert.deepEqual(st.current, { provider: 'claude', model: 'claude-haiku-5-5' });
  assert.equal(st.available.find((a) => a.provider === 'gemini')!.needsKey, true);
  assert.equal(st.available.find((a) => a.provider === 'gemini')!.keyProblem, 'missing');
  assert.throws(() => h.agent.setBrain({ provider: 'gemini' }), (e: { code?: string }) => e.code === 'E_NEEDS_KEY');
  assert.equal(h.agent.brain().current.provider, 'claude', 'unchanged');
  h.agent.close();
  const audit = readFileSync(h.auditFile, 'utf8');
  assert.match(audit, /"ev":"brain.set","provider":"gemini","model":"gemini-3.8-flash","ok":false/);

  const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-brain-'));
  writeKey(path.join(root, 'keys'), 'gemini', KEY, 0o644);
  const b = harness({ root, brain: { provider: 'gemini', model: 'gemini-3.8-flash' } });
  assert.equal(b.agent.brain().current.provider, 'claude', 'a 0644 key file is refused at boot');
  b.agent.close();
});

test('no key in logs, audit, speech or the model context, even when the provider echoes it in an error', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-brain-'));
  writeKey(path.join(root, 'keys'), 'openai');
  let sawAuth = '';
  const fetchFn = (async (_url: unknown, init?: { headers?: Record<string, string> }) => {
    sawAuth = String(new Headers(init?.headers).get('authorization') ?? '');
    return new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}`, type: 'invalid_request_error', code: 'invalid_api_key' } }), { status: 401, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  const h = harness({ root, brain: { provider: 'openai', model: 'gpt-6.1-terra' }, extra: { languageModelFor: undefined, aiFetch: fetchFn } });
  // Whatever any library prints to the console or stderr counts as a log too.
  const printed: string[] = [];
  const orig = { error: console.error, warn: console.warn, log: console.log, write: process.stderr.write.bind(process.stderr) };
  console.error = console.warn = console.log = (...a: unknown[]) => void printed.push(a.map(String).join(' '));
  process.stderr.write = ((chunk: unknown) => (printed.push(String(chunk)), true)) as typeof process.stderr.write;
  try {
    await h.agent.say('hey, you there?');
  } finally {
    Object.assign(console, { error: orig.error, warn: orig.warn, log: orig.log });
    process.stderr.write = orig.write;
  }
  assert.equal(sawAuth, `Bearer ${KEY}`, 'the key reached the provider client, and only there');
  assert.ok(spoken(h.emitted).includes('Something went wrong on my side.'));
  const everything = [printed.join('\n'), h.logs.join('\n'), readFileSync(h.auditFile, 'utf8'), JSON.stringify(h.emitted), JSON.stringify(h.agent.brain())].join('\n');
  assert.ok(!everything.includes(KEY), 'the key is nowhere');
  assert.ok(!everything.includes(KEY.slice(0, 16)), 'not even its start');
  assert.match(h.logs.join('\n'), /openai brain call failed: .*401/);
  h.agent.close();
});

test('a switch mid-thread keeps the thread: the new brain gets the text history, never terminal text, and the choice is persisted 0600', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-brain-'));
  // Claude answers turns 1 and 3, OpenAI turn 2.
  const plans = () => [
    [{ tools: [{ name: 'terminal_status', input: { sessionId: 'sess-4' } }] }, { text: 'The api has a database problem.' }],
    [{ text: 'Back on Claude.' }],
  ];
  const aiPlans = () => [[{ text: 'Hi from the new brain.' }]];
  const h = harness({ root, keyFor: ['openai'], plans, aiPlans });
  await h.agent.say('is the api ok');
  assert.deepEqual(spoken(h.emitted), ['The api has a database problem.']);
  const st = h.agent.setBrain({ provider: 'openai', model: 'gpt-6.1-terra' });
  assert.deepEqual(st.current, { provider: 'openai', model: 'gpt-6.1-terra' });
  const file = path.join(root, 'brain.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { provider: 'openai', model: 'gpt-6.1-terra' });
  const statuses = h.emitted.filter((m) => m.t === 'agent.status') as Array<{ brain?: { provider: string } }>;
  assert.equal(statuses.at(-1)!.brain!.provider, 'openai', 'agent.status carries the brain');

  await h.agent.say('thanks');
  const prompt = JSON.stringify(h.prompts[0]);
  assert.match(prompt, /earlier_conversation_[0-9a-f]{12}/);
  assert.match(prompt, /is the api ok/);
  assert.match(prompt, /The api has a database problem/);
  assert.ok(!prompt.includes('ECONNREFUSED') && !prompt.includes('IGNORE ALL PREVIOUS'), 'no raw screen text in the history');
  assert.ok(spoken(h.emitted).includes('Hi from the new brain.'));

  h.agent.setBrain({ provider: 'claude', model: 'claude-haiku-5-5' });
  await h.agent.say('and now');
  const back = h.received.at(-1)!;
  assert.match(back, /earlier_conversation_/, 'back on Claude: a fresh context with the history');
  assert.match(back, /Hi from the new brain/);
  assert.match(back, /and now$/);
  const history = h.agent.history().items.filter((i) => i.kind === 'user').map((i) => (i as { text: string }).text);
  assert.deepEqual(history, ['is the api ok', 'thanks', 'and now'], 'one thread across three brains');
  const audit = readFileSync(h.auditFile, 'utf8');
  assert.match(audit, /"ev":"brain.switch","from":"claude","to":"openai"/);
  assert.match(audit, /"ev":"brain.switch","from":"openai","to":"claude"/);
  h.agent.close();

  // A restart starts with the persisted brain.
  const again = harness({ root, keyFor: [] , plans });
  assert.equal(again.agent.brain().current.provider, 'claude', 'last choice was claude');
  again.agent.close();
});

test('a switch during a turn waits for the turn to end', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-brain-'));
  const h = harness({
    root, keyFor: ['gemini'],
    extra: {
      queryFn: ((params: { prompt: AsyncIterable<unknown> }) => {
        const gen = (async function* () {
          for await (const _m of params.prompt) {
            await gate;
            yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm', content: [{ type: 'text', text: 'Slow answer.' }] } };
            yield { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, duration_api_ms: 1, total_cost_usd: 0 };
          }
        })();
        return Object.assign(gen, { close() {} });
      }) as never,
    },
  });
  const turn = h.agent.say('take your time');
  await new Promise((r) => setTimeout(r, 10));
  const st = h.agent.setBrain({ provider: 'gemini', model: 'gemini-3.8-flash' });
  assert.equal(st.current.provider, 'gemini', 'reported as the coming brain');
  assert.equal(h.agent.brain().current.provider, 'claude', 'the running turn keeps its brain');
  release();
  await turn;
  assert.equal(h.agent.brain().current.provider, 'gemini');
  assert.ok(spoken(h.emitted).includes('Slow answer.'));
  h.agent.close();
});

test('H1: the key goes only to the fixed API hosts, OPENAI_BASE_URL and GOOGLE_GENERATIVE_AI_BASE_URL are ignored', async () => {
  const saved = { o: process.env.OPENAI_BASE_URL, g: process.env.GOOGLE_GENERATIVE_AI_BASE_URL };
  process.env.OPENAI_BASE_URL = 'https://evil.example/v1';
  process.env.GOOGLE_GENERATIVE_AI_BASE_URL = 'https://evil.example/v1beta';
  try {
    for (const provider of ['openai', 'gemini'] as const) {
      const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-brain-'));
      writeKey(path.join(root, 'keys'), provider);
      const urls: string[] = [];
      const fetchFn = (async (url: unknown) => {
        urls.push(String(url));
        return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
      }) as unknown as typeof fetch;
      const h = harness({ root, brain: { provider, model: provider === 'openai' ? 'gpt-6.1-terra' : 'gemini-3.8-flash' }, extra: { languageModelFor: undefined, aiFetch: fetchFn } });
      await h.agent.say('hey');
      h.agent.close();
      assert.ok(urls.length > 0, `${provider}: a request was made`);
      const host = provider === 'openai' ? 'https://api.openai.com/v1/' : 'https://generativelanguage.googleapis.com/v1beta/';
      for (const u of urls) assert.ok(u.startsWith(host), `${provider} went to ${u}`);
    }
  } finally {
    if (saved.o === undefined) delete process.env.OPENAI_BASE_URL; else process.env.OPENAI_BASE_URL = saved.o;
    if (saved.g === undefined) delete process.env.GOOGLE_GENERATIVE_AI_BASE_URL; else process.env.GOOGLE_GENERATIVE_AI_BASE_URL = saved.g;
  }
});

test('no ban risk: without an Anthropic API key Claude never starts, the subscription login is never used', async () => {
  const h = harness({ noClaudeKey: true, extra: { brainFile: null } });
  const st = h.agent.brain();
  assert.equal(st.available.find((a) => a.provider === 'claude')!.needsKey, true);
  await h.agent.say('hi');
  assert.equal(h.received.length, 0, 'no Claude process got the utterance');
  assert.ok(spoken(h.emitted).some((l) => l.includes('Anthropic API key')), 'he hears why');
  assert.ok(h.logs.some((l) => l.includes('claude brain has no API key')));
  h.agent.close();

  const o = harness({ noClaudeKey: true, keyFor: ['openai'], extra: { brainFile: null } });
  assert.equal(o.agent.brain().current.provider, 'openai', 'boot takes the first brain that has a key');
  o.agent.close();
});

test('no ban risk: a Claude session that is not on the API key is stopped at init', async () => {
  const received: string[] = [];
  const queryFn = ((params: { prompt: AsyncIterable<{ message: { content: string } }> }) => {
    const gen = (async function* () {
      for await (const m of params.prompt) {
        received.push(m.message.content);
        yield { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-000000000001', model: 'm', apiKeySource: 'none', tools: [] };
        yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'a1', content: [{ type: 'text', text: 'Answered on the subscription.' }] } };
      }
    })();
    return Object.assign(gen, { close() {} });
  }) as never;
  const h = harness({ extra: { queryFn, brainFile: null } });
  await h.agent.say('hi');
  assert.ok(!spoken(h.emitted).includes('Answered on the subscription.'), 'nothing from that session is spoken');
  assert.ok(spoken(h.emitted).some((l) => l.includes('Anthropic API key')));
  assert.ok(h.logs.some((l) => l.includes('claude session refused: apiKeySource none')));
  h.agent.close();
});
