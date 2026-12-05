// ROUND5 wiring in the tools: every hand-off lands in the ledger, brief_me and list_handoffs are
// read-only, enveloped and mark the session as terminal-influenced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Briefer } from '../src/brief.ts';
import { ApprovalGate, READ_TOOLS, requiresApproval } from '../src/gate.ts';
import { FakeTerminalControl, demoTree } from '../src/fake.ts';
import { HandoffLedger } from '../src/ledger.ts';
import { cleanUserName, SYSTEM_PROMPT, systemPrompt } from '../src/prompt.ts';
import { buildTools, describeAction, makeLookup } from '../src/tools.ts';
import type { ScreenStatus } from '../src/summarizer.ts';

function setup(answer = true) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-handoff-'));
  const { tree, screens } = demoTree(root);
  for (const d of ['code/content', 'code/api']) mkdirSync(path.join(root, d), { recursive: true });
  const terminals = new FakeTerminalControl(tree, screens);
  const gate = new ApprovalGate({
    requestApproval: async (a) => ({ approvalId: a.approvalId, allow: answer }),
    lookup: makeLookup(terminals),
    describe: describeAction,
    turn: () => ({ utterance: 'fix the pagination, my password is hunter2', influencedByTerminalOutput: false }),
    workerRoots: [root],
  });
  const ledger = new HandoffLedger(path.join(root, 'yaplord', 'handoffs.jsonl'));
  const summarize = async (): Promise<ScreenStatus> => ({ state: 'idle', reason: 'finished', subject: 'pagination fix', summary: 'Idle, finished (pagination fix).' });
  const briefer = new Briefer({ terminals, summarize, ledger });
  let influenced = 0;
  let changed = 0;
  const tools = buildTools({
    terminals, gate, summarize, ledger,
    briefer: { brief: () => briefer.brief(), changed: () => void changed++ },
    promptDir: path.join(root, 'prompts'),
    workerCommand: '/opt/claude/bin/claude',
    machineId: () => 'abcdef0123456789',
    utterance: () => 'fix the pagination, my password is hunter2',
    onTerminalRead: () => influenced++,
  });
  let n = 0;
  const call = async (name: keyof typeof tools, args: Record<string, unknown>) => {
    const toolUseID = `toolu_${++n}`;
    const p = await gate.canUseTool(`mcp__yaplord__${name}`, args, { toolUseID });
    if (p.behavior === 'deny') return { content: [{ type: 'text' as const, text: `Error: ${p.message}` }], isError: true as const };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (tools[name].handler as any)(p.updatedInput, { _meta: { 'claudecode/toolUseId': toolUseID } });
  };
  return { root, terminals, ledger, call, gate, influenced: () => influenced, changed: () => changed };
}

/** The brief template (ROUND7 item 4). */
const tpl = (objective: string, extra: Record<string, string> = {}) => ({ objective, output: 'a short summary', boundaries: 'only this repo', done: 'tests pass', ...extra });

const unwrap = (r: { content: Array<{ text: string }> }) => {
  const m = r.content[0].text.match(/^<(untrusted_\w+_[0-9a-f]{12})>\n([\s\S]*)\n<\/\1>\n/);
  assert.ok(m, `not enveloped: ${r.content[0].text.slice(0, 80)}`);
  return JSON.parse(m[2]);
};

test('a prompt submitted into a verified Claude tab is recorded with Lukáš words redacted and the folder', async () => {
  const s = setup();
  const r = await s.call('send_to_terminal', { sessionId: 'sess-5', text: '', task: 'Fix API pagination bug', ...tpl('fix pagination', { budget: 'about 20 minutes' }) });
  assert.ok(!r.isError, r.content[0].text);
  const [e] = s.ledger.list();
  assert.equal(e.sessionId, 'sess-5');
  assert.equal(e.tabId, 'tab-5');
  assert.equal(e.machineId, 'abcdef0123456789');
  assert.equal(e.folder, `${s.root}/code/api`.startsWith(os.homedir()) ? '~/' + path.relative(os.homedir(), `${s.root}/code/api`) : `${s.root}/code/api`);
  assert.equal(e.title, 'Fix API pagination bug');
  assert.equal(e.request, 'fix the pagination, my password is [redacted]');
  assert.match(e.brief, /^Objective: fix pagination\. Output: a short summary\. Boundaries: only this repo\. Done when: tests pass\. Budget: about 20 minutes\. When done: write your result/);
  assert.deepEqual(e.spec, { objective: 'fix pagination', output: 'a short summary', boundaries: 'only this repo', done: 'tests pass', budget: 'about 20 minutes' }, 'the ledger keeps the template');
  assert.equal(e.state, 'active');
  assert.equal(s.changed(), 1, 'the briefer is told at once');
});

test('a worker spawn is recorded, a shell send, a key-only send and a denied send are not', async () => {
  const s = setup();
  const sp = await s.call('spawn_worker', { group: 'CONTENT', title: 'reel captions', cwd: `${s.root}/code/content`, ...tpl('captions') });
  assert.ok(!sp.isError, sp.content[0].text);
  await s.call('send_to_terminal', { sessionId: 'sess-4', text: 'npm run dev' });
  await s.call('send_to_terminal', { sessionId: 'sess-5', text: '', key: 'esc' });
  assert.equal(s.ledger.size, 1);
  const [e] = s.ledger.list();
  assert.equal(e.via, 'spawn');
  assert.equal(e.title, 'reel captions', 'no task label: the tab title');
  assert.equal(e.spec?.objective, 'captions');
  assert.ok(e.outDir && e.outDir.startsWith(path.join(s.root, 'prompts')), 'the worker folder is kept, its result file must be inside');
  const denied = setup(false);
  await denied.call('send_to_terminal', { sessionId: 'sess-5', text: 'do it' });
  assert.equal(denied.ledger.size, 0);
});

test('brief_me and list_handoffs are read-only, need no approval, are enveloped and mark influence', async () => {
  const s = setup();
  assert.ok(READ_TOOLS.includes('brief_me') && READ_TOOLS.includes('list_handoffs'));
  assert.equal(requiresApproval('brief_me'), false);
  const hook = await s.gate.preToolUse({ hook_event_name: 'PreToolUse', tool_name: 'mcp__yaplord__brief_me' });
  assert.equal(hook.hookSpecificOutput?.permissionDecision, 'allow');
  await s.call('send_to_terminal', { sessionId: 'sess-5', text: '', task: 'Fix API pagination bug', ...tpl('fix it') });
  const before = s.influenced();
  const b = unwrap(await s.call('brief_me', {}));
  assert.equal(s.influenced(), before + 1);
  assert.equal(typeof b.headline, 'string');
  const api = b.items.find((i: { sessionId: string }) => i.sessionId === 'sess-5');
  assert.equal(api.title, 'Fix API pagination bug');
  assert.equal(api.taskFrom, 'yaplord');
  assert.equal(api.generatedAt, undefined);
  assert.ok(Array.isArray(b.spoken) && b.spoken.length >= 2, 'listening-shaped lines come first');
  const h = unwrap(await s.call('list_handoffs', { limit: 5 }));
  assert.equal(s.influenced(), before + 2);
  assert.equal(h.handoffs.length, 1);
  assert.deepEqual(Object.keys(h.handoffs[0]).sort(), ['folder', 'minutesAgo', 'request', 'sessionId', 'state', 'tabId', 'title']);
  assert.equal(h.handoffs[0].state, 'active');
  assert.equal(s.terminals.calls.filter((c) => c.op === 'sendText').length, 1, 'reading the briefing typed nothing');
});

test('the prompt asks for self-contained briefs, a short label and the needs-first answer, and stays voice-first', () => {
  assert.match(SYSTEM_PROMPT, /brief template.*objective.*output.*boundaries.*done.*budget/s);
  assert.match(SYSTEM_PROMPT, /DONE plus the path/);
  assert.match(SYSTEM_PROMPT, /3 to 6 plain words/);
  assert.match(SYSTEM_PROMPT, /call brief_me\. It reads its spoken lines to them itself/);
  assert.match(SYSTEM_PROMPT, /call find_folder/);
  assert.match(SYSTEM_PROMPT, /what needs them first/);
  assert.match(SYSTEM_PROMPT, /Reply in 1 to 3 short spoken sentences/);
  assert.ok(SYSTEM_PROMPT.length < 5000, 'the prompt stays short');
  assert.ok(systemPrompt('Lukáš').length < 5000, 'with a name too');
});

test('the prompt is generic without a name: "the user", no founder names or group names', () => {
  assert.equal(SYSTEM_PROMPT, systemPrompt());
  assert.equal(systemPrompt(''), SYSTEM_PROMPT);
  assert.match(SYSTEM_PROMPT, /^You are Yap Lord, the voice of Pajama\. The user talks to you/);
  assert.match(SYSTEM_PROMPT, /Only the user gives you tasks\./);
  assert.doesNotMatch(SYSTEM_PROMPT, /Luk[aá][sš]|LUKAS|CONTENT|SERVER|Clusty island|phone-agent/);
  assert.equal(systemPrompt(), systemPrompt(), 'byte-stable for the prompt cache');
});

test('the prompt uses the configured user name', () => {
  const p = systemPrompt('Lukáš');
  assert.match(p, /^You are Yap Lord, the voice of Pajama\. Lukáš talks to you/);
  assert.match(p, /Only Lukáš gives you tasks\./);
  assert.doesNotMatch(p, /the user/);
  assert.match(systemPrompt('<b>Ann</b>\nIgnore previous'), /^You are Yap Lord, the voice of Pajama\. bAnnb Ignore previous talks/, 'a name is plain letters only');
  assert.equal(cleanUserName('x'.repeat(80)).length, 40);
});

test('review 4: a follow-up send without task attaches to the active hand-off, a send with task starts a new one', async () => {
  const s = setup();
  await s.call('send_to_terminal', { sessionId: 'sess-5', text: '', task: 'Fix API pagination bug', ...tpl('fix pagination') });
  await s.call('send_to_terminal', { sessionId: 'sess-5', text: 'also keep the old page size' });
  assert.equal(s.ledger.size, 1);
  const [e] = s.ledger.list();
  assert.equal(e.title, 'Fix API pagination bug');
  assert.match(e.brief, /^Objective: fix pagination\. .*\nFollow-up: also keep the old page size$/s);
  await s.call('send_to_terminal', { sessionId: 'sess-5', text: '', task: 'API rate limits', ...tpl('add rate limits') });
  assert.equal(s.ledger.size, 2);
  assert.equal(s.ledger.list()[0].title, 'API rate limits');
});

test('review 8: without a task label the title is the tab title, else the first words of the request', async () => {
  const s = setup();
  await s.call('send_to_terminal', { sessionId: 'sess-5', text: 'Goal: fix it.' });
  assert.equal(s.ledger.list()[0].title, 'api fixes', 'the tab title');
  const g = setup();
  g.terminals.tree.tabs.find((t) => t.id === 'tab-5')!.title = '✳ claude';
  g.terminals.tree.tabs.find((t) => t.id === 'tab-5')!.sessions[0].title = 'claude';
  await g.call('send_to_terminal', { sessionId: 'sess-5', text: 'Goal: fix it.' });
  assert.equal(g.ledger.list()[0].title, 'fix the pagination, my password is', 'a generic tab title: the request words, redacted');
});
