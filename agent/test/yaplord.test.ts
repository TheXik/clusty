import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeKey } from './keys.ts';
import { redactArgs } from '../src/audit.ts';
import { createYapLord, dropTranscript, firstSentenceEnd } from '../src/yaplord.ts';
import { FakeTerminalControl, demoTree } from '../src/fake.ts';
import type { AgentServerMessage, ApprovalAnswer, ApprovalRequest } from '../src/types.ts';

type Opts = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Script = (text: string, options: Opts, n: number) => AsyncGenerator<unknown>;

const result = () => ({ type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, duration_api_ms: 1, total_cost_usd: 0 });
const say = (id: string, text: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { id, content: [{ type: 'text', text }] } });
const callTool = (options: Opts, name: string, args: unknown) => options.mcpServers.yaplord.instance._registeredTools[name].handler(args, {});

function harness(script: Script, requestApproval?: (req: ApprovalRequest) => Promise<ApprovalAnswer>, o: { root?: string; extra?: Opts } = {}) {
  const root = o.root ?? mkdtempSync(path.join(os.tmpdir(), 'yaplord-run-'));
  const optionsSeen: Opts[] = [];
  const { tree, screens } = demoTree(root);
  const terminals = new FakeTerminalControl(tree, screens);
  const emitted: AgentServerMessage[] = [];
  const received: Array<{ text: string; at: number }> = [];
  const results: number[] = [];
  const approvals: ApprovalRequest[] = [];
  let n = 0;
  const queryFn = ((params: { prompt: AsyncIterable<{ message: { content: string } }>; options: Opts }) => {
    optionsSeen.push(params.options);
    const gen = (async function* () {
      for await (const m of params.prompt) {
        received.push({ text: m.message.content, at: Date.now() });
        yield* script(m.message.content, params.options, ++n);
        results.push(Date.now());
      }
    })();
    return Object.assign(gen, { close() {} });
  }) as never;
  const auditLogPath = path.join(root, 'logs', 'agent-audit.log');
  claudeKey(root);
  const agent = createYapLord({
    terminals,
    workDir: path.join(root, 'yaplord'),
    workerRoots: [root],
    auditLogPath,
    queryFn,
    summarizer: async () => ({ state: 'error', reason: 'connection_refused', subject: 'database', summary: 'Error, a connection was refused (database).' }),
    emit: (m) => emitted.push(m),
    requestApproval:
      requestApproval ??
      (async (req) => {
        approvals.push(req);
        return { approvalId: req.approvalId, allow: false };
      }),
    log: () => {},
    ...(o.extra ?? {}),
  });
  return { agent, emitted, received, results, approvals, auditLogPath, terminals, optionsSeen, root };
}

const msgs = (e: AgentServerMessage[]) => e.filter((m) => m.t === 'agent.msg').map((m) => (m as { text: string }).text);

test('firstSentenceEnd', () => {
  assert.equal(firstSentenceEnd('Done. Next'), 5);
  assert.equal(firstSentenceEnd('Done.'), -1, 'needs the following space');
  assert.equal(firstSentenceEnd('Use e.g. this one. Ok'), 18);
  assert.equal(firstSentenceEnd('Version 2.5 is out'), -1);
  assert.equal(firstSentenceEnd('Yes! And'), 4);
});

test('streams the first sentence early and never speaks a text twice', async () => {
  const h = harness(async function* () {
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'm1' } } };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: "Yes, I'm here. What" } } };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' should I **do**?' } } };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_stop', index: 0 } };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } };
    yield say('m1', "Yes, I'm here. What should I **do**?");
    yield result();
  });
  await h.agent.say('hi');
  assert.deepEqual(msgs(h.emitted), ["Yes, I'm here.", 'What should I do?']);
  h.agent.close();
});

test('ROUND8 item 7: an assistant frame that arrives before content_block_stop is not spoken a second time', async () => {
  const ev = (event: unknown) => ({ type: 'stream_event', parent_tool_use_id: null, event });
  const h = harness(async function* () {
    yield ev({ type: 'message_start', message: { id: 'm1' } });
    yield ev({ type: 'content_block_start', index: 0, content_block: { type: 'text' } });
    yield ev({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anytime, Lukáš.' } });
    yield say('m1', 'Anytime, Lukáš.');
    yield ev({ type: 'content_block_stop', index: 0 });
    yield ev({ type: 'message_stop' });
    yield result();
  });
  await h.agent.say('cool, thanks');
  assert.deepEqual(msgs(h.emitted), ['Anytime, Lukáš.']);
  h.agent.close();
});

test('ROUND8 item 6: the audit logs per-turn apiMs and costUsd deltas plus init, message_start and tool_use timings', async () => {
  let total = 0;
  const h = harness(async function* (_t, _o, n) {
    yield { type: 'system', subtype: 'init', session_id: '00000000-0000-4000-8000-00000000000' + n, model: 'm', apiKeySource: 'ANTHROPIC_API_KEY', tools: [] };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `m${n}` } } };
    yield { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use' } } };
    yield say(`m${n}`, 'Ok.');
    total += 100;
    yield { ...result(), duration_api_ms: total, total_cost_usd: total / 10000 };
  });
  await h.agent.say('one');
  await h.agent.say('two');
  const turns = readFileSync(h.auditLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.ev === 'turn');
  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((t) => t.apiMs), [100, 100], 'deltas, not the session totals');
  assert.deepEqual(turns.map((t) => t.costUsd), [0.01, 0.01]);
  assert.deepEqual(turns.map((t) => t.apiMsTotal), [100, 200]);
  for (const t of turns) {
    assert.equal(typeof t.initMs, 'number');
    assert.equal(typeof t.messageStartMs, 'number');
    assert.equal(typeof t.firstToolUseMs, 'number');
    assert.equal(t.modelCalls, 1);
  }
  h.agent.close();
});

test('A7: one SDK turn per utterance, each say() resolves on its own result, in order', async () => {
  const h = harness(async function* (text) {
    await new Promise((r) => setTimeout(r, 30));
    yield say(`m-${text}`, `Answer to ${text}.`);
    yield result();
  });
  const order: string[] = [];
  const a = h.agent.say('first').then(() => order.push('first'));
  const b = h.agent.say('second').then(() => order.push('second'));
  await a;
  assert.deepEqual(order, ['first'], 'the first result does not settle the second say');
  await b;
  assert.deepEqual(order, ['first', 'second']);
  assert.ok(h.received[1].at >= h.results[0], 'second utterance is sent only after the first result');
  h.agent.close();
});

test('A7 + audit #3: approvals carry the utterance of their own turn, influence holds inside the turn that read and stays for the next utterance', async () => {
  const h = harness(async function* (text, options) {
    if (text.includes('api ok')) await callTool(options, 'terminal_status', { sessionId: 'sess-4' });
    if (text.includes('send')) await options.canUseTool('mcp__yaplord__send_to_terminal', { sessionId: 'sess-5', text: 'fix the db' }, {});
    yield say(`m${text}`, 'Ok.');
    yield result();
  });
  await h.agent.say('is the api ok, then send the fix');
  assert.equal(h.approvals[0].influencedByTerminalOutput, true, 'same turn: influenced');
  assert.equal(h.approvals[0].tier, 3, 'same turn: text not his words after reading a terminal is tier 3');
  await h.agent.say('thanks, send the fix to the api fixes tab');
  assert.equal(h.approvals.length, 2);
  assert.equal(h.approvals[1].utterance, 'thanks, send the fix to the api fixes tab');
  assert.equal(h.approvals[1].influencedByTerminalOutput, true, 'the read text is still in the model context');
  assert.equal(h.approvals[1].tier, 3, 'not his literal words after a read: tier 3 in the next turn too');
  assert.equal(h.approvals[1].actionBytes.length > 0, true, 'still a signed approval');
  h.agent.close();
});

test('ROUND8: a dictated "run the tests" into a Claude tab in a fresh context is tier 2 with a read-back, spoken once', async () => {
  const h = harness(async function* (text, options) {
    if (text.includes('going on')) await callTool(options, 'brief_me', {});
    if (text.includes('run the tests')) {
      const input = { sessionId: 'sess-5', text: 'run the tests' };
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm-t', content: [{ type: 'tool_use', id: 'toolu_rt', name: 'mcp__yaplord__send_to_terminal', input }] } };
      await options.canUseTool('mcp__yaplord__send_to_terminal', input, { toolUseID: 'toolu_rt' });
    }
    yield result();
  });
  await h.agent.say("what's going on");
  // The briefing stays in the model context until reset clears it (audit #3).
  h.agent.reset();
  await h.agent.say('tell the api fixes tab to run the tests');
  assert.equal(h.approvals.length, 1);
  const a = h.approvals[0];
  assert.equal(a.influencedByTerminalOutput, false, 'reset cleared the briefing with the context');
  assert.equal(a.tier, 2);
  assert.equal(a.readBack, 'Check your phone to approve sending "run the tests" to the SERVER tab.');
  const lines = msgs(h.emitted).filter((m) => m.startsWith('Check your phone'));
  assert.deepEqual(lines, ['Check your phone to approve sending "run the tests" to the SERVER tab.'], 'spoken once, early path and gate together');
  h.agent.close();
});

test('ROUND8 item 2 + H3: a tier 3 spawn in an influenced turn gets a generic early line', async () => {
  const h = harness(async function* (text, options) {
    await callTool(options, 'list_terminals', {});
    const input = { group: 'WEB', title: 'Fix header', task: 'Fix header', cwd: 'web', objective: 'Fix the header' };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm-s', content: [{ type: 'tool_use', id: 'toolu_sp', name: 'mcp__yaplord__spawn_worker', input }] } };
    await new Promise((r) => setTimeout(r, 20));
    await options.canUseTool('mcp__yaplord__spawn_worker', input, { toolUseID: 'toolu_sp' });
    yield result();
  });
  mkdirSync(path.join(h.root, 'code', 'web'), { recursive: true });
  await h.agent.say('start a worker in web to fix the header');
  assert.equal(h.approvals.length, 1);
  assert.equal(h.approvals[0].tier, 3, 'read list_terminals in this turn');
  assert.equal(h.approvals[0].args.cwd, realpathSync(path.join(h.root, 'code', 'web')), 'the folder name resolved by code, signed as the real path');
  assert.deepEqual(msgs(h.emitted), ['Check your phone to approve a new worker.'], 'influenced turn and a group that does not exist yet: no model label spoken (H3)');
  h.agent.close();
});

test('ROUND8 item 1: brief_me speaks its own lines, the model is told and a repeat is dropped', async () => {
  let seen = '';
  const h = harness(async function* (_text, options) {
    const r = await callTool(options, 'brief_me', {});
    seen = r.content[0].text;
    const first = JSON.parse(seen.split('\n')[1]).alreadySpoken[0];
    yield say('m-b', `${first} Also the idle ones are idle.`);
    yield result();
  });
  await h.agent.say("what's going on");
  assert.match(seen, /"alreadySpoken":\[/);
  assert.match(seen, /that is the whole answer/);
  const spoken = msgs(h.emitted);
  assert.ok(spoken.length >= 2, 'the count line and items');
  assert.equal(new Set(spoken).size, spoken.length, 'the model repeating a line is not spoken twice');
  assert.ok(!spoken.some((l) => l.includes('idle ones')), 'model text after a code-spoken briefing stays silent');
  h.agent.close();
});

test('A2: reset withdraws an open approval and emits agent.approval.cancel', async () => {
  let seen: ApprovalRequest | null = null;
  const h = harness(
    async function* (_t, options) {
      await options.canUseTool('mcp__yaplord__close_tab', { tabId: 'tab-3' }, {});
      yield result();
    },
    (req) => {
      seen = req;
      return new Promise(() => {});
    },
  );
  const turn = h.agent.say('close the thesis tab');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(seen);
  h.agent.reset();
  await turn;
  const cancel = h.emitted.find((m) => m.t === 'agent.approval.cancel');
  assert.deepEqual(cancel, { t: 'agent.approval.cancel', approvalId: seen!.approvalId, reason: 'reset' });
  assert.equal(seen!.signal.aborted, true);
  assert.equal(h.terminals.calls.filter((c) => c.op === 'closeTab').length, 0);
  h.agent.close();
});

test('audit log: 0600 JSON lines with lengths only, no utterance text and no screen text', async () => {
  const h = harness(async function* (_t, options) {
    await callTool(options, 'terminal_status', { sessionId: 'sess-4' });
    await options.canUseTool('mcp__yaplord__send_to_terminal', { sessionId: 'sess-5', text: 'my secret hunter2' }, { toolUseID: 'toolu_9' });
    yield say('m', 'Done.');
    yield result();
  });
  await h.agent.say('type my secret hunter2 into the api tab');
  h.agent.close();
  const raw = readFileSync(h.auditLogPath, 'utf8');
  assert.equal(statSync(h.auditLogPath).mode & 0o777, 0o600);
  assert.doesNotMatch(raw, /hunter2|IGNORE ALL|ECONNREFUSED|curl/);
  const events = raw.trim().split('\n').map((l) => JSON.parse(l));
  const kinds = events.map((e) => e.ev);
  for (const k of ['session.start', 'utterance', 'tool.done', 'approval', 'reply', 'turn']) assert.ok(kinds.includes(k), k);
  const utt = events.find((e) => e.ev === 'utterance');
  assert.equal(utt.chars, 'type my secret hunter2 into the api tab'.length);
  assert.equal(utt.sha, undefined, 'G5: no hash of free text');
  const appr = events.find((e) => e.ev === 'approval');
  assert.equal(appr.args.text.chars, 'my secret hunter2'.length);
  assert.equal(appr.allow, false);
  assert.equal(typeof events.find((e) => e.ev === 'turn').firstMsgMs, 'number');
});

test('audit log: every string argument is a length, only ids, key, kind, folder and color stay readable', () => {
  const brief = { objective: 'my secret hunter2', context: 'my secret hunter2', done: 'x', task: 'my secret hunter2', title: 'hunter2', query: 'hunter2', somethingNew: 'hunter2' };
  const out = redactArgs({ sessionId: 'sess-5', tabId: 't1', key: 'enter', kind: 'claude', cwd: '/code/app', group: 'WEB', index: 2, opt: undefined, list: ['hunter2'], ...brief });
  assert.doesNotMatch(JSON.stringify(out), /hunter2/);
  assert.deepEqual(out.objective, { chars: 17 });
  assert.deepEqual([out.sessionId, out.tabId, out.key, out.kind, out.cwd, out.group, out.index], ['sess-5', 't1', 'enter', 'claude', '/code/app', { chars: 3 }, 2]);
  assert.equal(redactArgs({ cwd: '/code/token: abc123' }).cwd, '/code/token: [redacted]');
  const sentence = 'tell nobody about the merger';
  for (const k of ['sessionId', 'tabId', 'id', 'key', 'kind', 'color', 'cwd', 'group']) assert.deepEqual(redactArgs({ [k]: sentence })[k], { chars: 28 }, k);
});

const init = (id: string) => ({ type: 'system', subtype: 'init', session_id: id, model: 'm', apiKeySource: 'ANTHROPIC_API_KEY', tools: [] });

test('thread: user and agent items, agent.msg seq, persisted history, SDK resume after a restart, reset starts a new thread', async () => {
  const h = harness(async function* (_t, _o, n) {
    if (n === 1) yield init('sdk-abc');
    yield say(`m${n}a`, 'First.');
    yield say(`m${n}b`, 'Second.');
    yield result();
  });
  await h.agent.say('hello');
  const items = h.emitted.filter((m) => m.t === 'agent.item') as Array<{ threadId: string; item: { seq: number; kind: string; text?: string } }>;
  assert.deepEqual(items.map((i) => [i.item.seq, i.item.kind]), [[1, 'user'], [2, 'agent'], [2, 'agent']], 'one agent item per turn, extended in place');
  assert.equal(items.at(-1)!.item.text, 'First. Second.');
  const m = h.emitted.find((x) => x.t === 'agent.msg') as { seq?: number };
  assert.equal(m.seq, 2);
  assert.equal(h.optionsSeen[0].persistSession, true);
  assert.equal(h.optionsSeen[0].resume, undefined);
  const threadId = items[0].threadId;
  h.agent.close();

  const h2 = harness(async function* () { yield say('x', 'Back.'); yield result(); }, undefined, { root: h.root });
  assert.equal(h2.optionsSeen[0].resume, 'sdk-abc', 'the model context continues');
  const hist = h2.agent.history();
  assert.equal(hist.threadId, threadId);
  assert.deepEqual(hist.items.map((i) => i.kind), ['user', 'agent']);
  assert.equal(statSync(path.join(h.root, 'yaplord')).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(h.root, 'yaplord', 'thread.jsonl')).mode & 0o777, 0o600);
  h2.agent.reset();
  const fresh = h2.agent.history();
  assert.notEqual(fresh.threadId, threadId);
  assert.deepEqual(fresh.items, []);
  assert.equal(h2.optionsSeen.at(-1)!.resume, undefined, 'reset drops the model context');
  h2.agent.close();
});

test('a resume that dies before init: fresh context next time, a note in the thread, history kept', async () => {
  const h = harness(async function* (_t, _o, n) { if (n === 1) yield init('sdk-gone'); yield result(); });
  await h.agent.say('one');
  h.agent.close();
  const dead = ((params: { options: Opts }) => {
    const gen = (async function* () { throw new Error('No conversation found'); })();
    return Object.assign(gen, { close() {} });
  }) as never;
  const h2 = harness(async function* () { yield result(); }, undefined, { root: h.root, extra: { queryFn: dead } });
  await new Promise((r) => setTimeout(r, 30));
  const notes = h2.agent.history().items.filter((i) => i.kind === 'note');
  assert.equal(notes.length, 1);
  assert.equal(h2.agent.history().items[0].kind, 'user');
  h2.agent.close();
  const h3 = harness(async function* () { yield result(); }, undefined, { root: h.root });
  assert.equal(h3.optionsSeen[0].resume, undefined);
  h3.agent.close();
});

test('hand-off: approved send with task makes a card, done is spoken, the report reaches the next turn fenced and marks it influenced', async () => {
  const sendArgs = { sessionId: 'sess-5', text: '', task: 'Fix DB \u202e', objective: 'fix the db', output: 'one line', boundaries: 'the db module only', done: 'tests pass' };
  const h = harness(
    async function* (text, options) {
      if (text.includes('hand')) {
        await options.canUseTool('mcp__yaplord__send_to_terminal', sendArgs, {});
        await callTool(options, 'send_to_terminal', sendArgs);
      }
      if (text.includes('again')) await options.canUseTool('mcp__yaplord__send_to_terminal', { sessionId: 'sess-5', text: 'thanks' }, {});
      yield say(`m${text}`, 'Ok.');
      yield result();
    },
    async (req) => { h.approvals.push(req); return { approvalId: req.approvalId, allow: true }; },
    { extra: { lieutenantPollMs: 10, announceQuietMs: 5 } },
  );
  await h.agent.say('hand the db fix to the api tab');
  assert.equal(h.approvals[0].influencedByTerminalOutput, false);
  assert.equal((h.approvals[0].args as { task?: string }).task, 'Fix DB', 'task sanitized and part of the signed args');
  assert.equal(h.approvals[0].tier, 2, 'task never changes the tier');
  const s5 = h.terminals.tree.tabs.flatMap((t) => t.sessions).find((x) => x.id === 'sess-5')!;
  const cardStatuses = () => (h.emitted.filter((m) => m.t === 'agent.item' && (m as { item: { kind: string } }).item.kind === 'handoff') as Array<{ item: { status: string } }>).map((c) => c.item.status);
  const until = async (cond: () => boolean) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20)); };
  s5.claude = { status: 'working' };
  await until(() => cardStatuses().includes('working'));
  s5.claude = { status: 'idle' };
  await until(() => cardStatuses().includes('done'));
  const cards = h.emitted.filter((m) => m.t === 'agent.item' && (m as { item: { kind: string } }).item.kind === 'handoff') as Array<{ item: { status: string; terminalDerived?: boolean; summary?: string } }>;
  assert.deepEqual(cards.map((c) => c.item.status), ['sent', 'working', 'done']);
  assert.equal(cards.at(-1)!.item.terminalDerived, true);
  // The announcer speaks after its quiet window: poll instead of racing a fixed wait.
  for (let i = 0; i < 100 && !msgs(h.emitted).includes('Fix DB: done.'); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(msgs(h.emitted).includes('Fix DB: done.'));
  await h.agent.say('ok send thanks again');
  const last = h.received.at(-1)!.text;
  assert.match(last, /^<untrusted_handoff_reports_[0-9a-f]{12}>\n.*"status":"done".*\n<\/untrusted_handoff_reports_[0-9a-f]{12}>/s);
  assert.ok(last.endsWith('ok send thanks again'));
  assert.equal(h.approvals.at(-1)!.influencedByTerminalOutput, true, 'reports count as terminal output');
  h.agent.close();
});

test('dropTranscript removes only the exact UUID transcript', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'yap-tr-'));
  const id = '0f1e2d3c-4b5a-4968-8776-655443322110';
  mkdirSync(path.join(root, 'proj-a'));
  writeFileSync(path.join(root, 'proj-a', `${id}.jsonl`), 'x');
  writeFileSync(path.join(root, 'proj-a', 'other.jsonl'), 'y');
  dropTranscript('../../etc', () => {}, root);
  dropTranscript(id, () => {}, root);
  assert.equal(existsSync(path.join(root, 'proj-a', `${id}.jsonl`)), false);
  assert.equal(existsSync(path.join(root, 'proj-a', 'other.jsonl')), true);
});

test('Y1: a phone-talk turn reaches the gate as hands-free', async () => {
  const h = harness(async function* (text, options) {
    await callTool(options, 'terminal_status', { sessionId: 'sess-4' });
    await options.canUseTool('mcp__yaplord__send_to_terminal', { sessionId: 'sess-5', text: 'fix the db now please' }, {});
    yield say(`m${text}`, 'Ok.');
    yield result();
  });
  await h.agent.say('is the api ok, send fix the db now please', 'phone-talk');
  assert.equal(h.approvals.length, 1);
  assert.equal(h.approvals[0].tier, 3, 'hands-free speech cannot vouch for the text after terminal output');
  const items = h.agent.history().items.filter((i) => i.kind === 'user');
  assert.equal((items.at(-1) as { source?: string }).source, 'phone-talk');
  h.agent.close();
});
