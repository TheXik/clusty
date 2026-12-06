// Security audit #8 and the provider gap: every path where terminal or screen text reaches ANY model
// (the Claude reader, and the Claude, OpenAI and Gemini orchestrators) goes through redactSecrets and
// the untrusted-content envelope. The tool test below covers every tool buildTools() defines: a new
// tool fails it until it is added here, so its output is checked too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import { claudeKey } from './keys.ts';
import { FakeTerminalControl, demoTree } from '../src/fake.ts';
import { fence, redactDeep } from '../src/sanitize.ts';
import { buildReaderPrompt, createSummarizer } from '../src/summarizer.ts';
import { ThreadStore } from '../src/thread.ts';
import { buildTools, envelope } from '../src/tools.ts';
import { createYapLord, paneEventBlock, reportBlock } from '../src/yaplord.ts';

type Opts = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Step = { tools?: Array<{ name: string; input: Record<string, unknown> }>; text?: string };

const GH = 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
const OAI = 'sk-proj-Zx9Yw8Vu7Ts6Rq5Po4Nm';
const AWS = 'AKIAQRSTUVWXYZ234567';
const PASS = 'hunter2Secret';
const SAID = 'ghp_Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo8';
const SECRETS = [GH, OAI, AWS, PASS, SAID];

const leaks = (text: string) => SECRETS.filter((s) => text.includes(s));

/** The demo tree with secrets in every program-settable string: tab and session titles, job, cwd, group name, Claude detail, screens. */
function poisonedTree(root: string) {
  const { tree, screens } = demoTree(root);
  tree.groups[1].name = `NOTES ${AWS}`;
  tree.tabs[3].title = `deploy ${GH}`;
  tree.tabs[3].sessions[0].title = `export OPENAI_API_KEY=${OAI}`;
  tree.tabs[2].sessions[0].cwd = `${root}/notes/${AWS}`;
  tree.tabs[2].sessions[0].job = AWS;
  tree.tabs[0].sessions[0].claude = { status: 'idle', detail: `token: ${PASS}` };
  screens['sess-4'] += `\nDB password: ${PASS}\nGITHUB_TOKEN=${GH}\n`;
  screens['sess-5'] += `\n> export AWS_ACCESS_KEY_ID=${AWS}\n`;
  return { tree, screens };
}

test('audit #8: buildReaderPrompt redacts secrets in the screen, the title and the job, inside the nonce tag', () => {
  const screen = `$ cat .env\nOPENAI_API_KEY=${OAI}\nDB password: ${PASS}\nremote https://me:${PASS}@github.com/x\n${GH}\n$ `;
  const p = buildReaderPrompt(screen, { title: `deploy ${GH}`, job: AWS });
  assert.deepEqual(leaks(p), []);
  assert.match(p, /^<terminal_output_[0-9a-f]{12}>\n/);
  assert.match(p, /OPENAI_API_KEY=\[redacted\]/);
  assert.match(p, /Tab title: deploy \[redacted\]/);
  assert.match(p, /\$ cat \.env/, 'the rest of the screen stays for the reader');
});

test('audit #8: the real summarizer sends only the redacted screen to the reader model', async () => {
  const prompts: string[] = [];
  const queryFn = ((params: { prompt: string }) => {
    prompts.push(params.prompt);
    const gen = (async function* () {
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: '{"state":"idle","reason":"idle_prompt","subject":""}' }] } };
    })();
    return Object.assign(gen, { close() {} });
  }) as never;
  const s = createSummarizer({ model: 'm', cwd: os.tmpdir(), queryFn });
  const st = await s(`export GITHUB_TOKEN=${GH}\npassword: ${PASS}\n$ `, { title: OAI });
  assert.equal(st.state, 'idle');
  assert.equal(prompts.length, 1);
  assert.deepEqual(leaks(prompts[0]), []);
  s.close?.();
});

test('the envelope and every orchestrator block redact secrets but keep ids', () => {
  const data = { tabId: 'tab-4', sessionId: 'w0t0p0:ABCDEF0123456789ABCDEF0123456789', title: `deploy ${GH}`, nested: [{ text: `password is ${PASS}` }] };
  assert.equal(redactDeep(data).sessionId, data.sessionId, 'ids are passed back unchanged');
  for (const text of [
    envelope('labels', data).content[0].text,
    fence('x', data, 'note'),
    reportBlock([{ task: `deploy ${GH}`, status: 'done', summary: `Idle (${OAI})` }]),
    paneEventBlock([{ task: `token ${AWS}`, status: 'done', result: `~/out/${GH}` }]),
  ]) {
    assert.deepEqual(leaks(text), [], text);
    assert.match(text, /^<[a-z_]+_[0-9a-f]{12}>\n/, 'nonce tag first');
  }
});

test('no prompt builder hand-rolls a tag: every tagged block comes from sanitize.ts fence or the reader prompt', () => {
  const dir = path.join(import.meta.dirname, '..', 'src');
  const offenders: string[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const src = readFileSync(path.join(dir, f), 'utf8');
    if (/<\$\{/.test(src) && f !== 'sanitize.ts' && f !== 'summarizer.ts') offenders.push(f);
  }
  assert.deepEqual(offenders, [], 'build model-bound tagged blocks with fence() so they are redacted');
});

/** One step per model call. Every tool of buildTools() is called once. */
const PLAN: Step[][] = [[
  { tools: [
    { name: 'list_groups', input: {} },
    { name: 'find_folder', input: {} },
    { name: 'list_terminals', input: {} },
    { name: 'terminal_status', input: { sessionId: 'sess-4' } },
    { name: 'brief_me', input: {} },
    { name: 'list_handoffs', input: {} },
  ] },
  { tools: [
    { name: 'create_group', input: { name: 'DOCS' } },
    { name: 'send_to_terminal', input: { sessionId: 'sess-5', text: '', key: 'enter', task: 'Fix pagination', objective: 'Fix the pagination bug' } },
    { name: 'spawn_worker', input: { group: 'DOCS', title: 'Fix header', task: 'Fix header', cwd: 'web', objective: 'Fix the header' } },
  ] },
  { tools: [{ name: 'move_tab', input: { tabId: 'tab-3', group: 'DOCS' } }] },
  { tools: [{ name: 'close_tab', input: { tabId: 'tab-1' } }] },
  { text: 'ok' },
]];

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

function mockModel(prompts: unknown[]) {
  const flat = PLAN.flat();
  let i = 0;
  return new MockLanguageModelV4({
    doStream: async (call) => {
      prompts.push(call.prompt);
      const st = flat[i++] ?? { text: 'ok' };
      const chunks: unknown[] = [{ type: 'stream-start', warnings: [] }, { type: 'response-metadata', id: `r${i}`, modelId: 'mock', timestamp: new Date(0) }];
      if (st.text) chunks.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: st.text }, { type: 'text-end', id: 't' });
      for (const [k, t] of (st.tools ?? []).entries()) chunks.push({ type: 'tool-call', toolCallId: `call_${i}_${k}`, toolName: t.name, input: JSON.stringify(t.input) });
      chunks.push({ type: 'finish', finishReason: { unified: st.tools ? 'tool-calls' : 'stop', raw: undefined }, usage });
      return { stream: simulateReadableStream({ chunks: chunks as never[] }) };
    },
  });
}

/** A fake Claude Agent SDK: records each user message and every tool result the model would read. */
function claudeQuery(seen: string[]) {
  return ((params: { prompt: AsyncIterable<{ message: { content: string } }>; options: Opts }) => {
    const o = params.options;
    const gen = (async function* () {
      for await (const m of params.prompt) {
        seen.push(m.message.content);
        let n = 0;
        for (const st of PLAN[0]) {
          if (!st.tools) continue;
          const calls = st.tools.map((t, k) => ({ ...t, id: `toolu_${n++}_${k}` }));
          yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m${n}`, content: calls.map((c) => ({ type: 'tool_use', id: c.id, name: `mcp__yaplord__${c.name}`, input: c.input })) } };
          for (const c of calls) {
            const full = `mcp__yaplord__${c.name}`;
            await o.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: full });
            const p = await o.canUseTool(full, c.input, { toolUseID: c.id });
            if (p.behavior !== 'allow') { seen.push(`Error: ${p.message}`); continue; }
            const r = await o.mcpServers.yaplord.instance._registeredTools[c.name].handler(p.updatedInput, { _meta: { 'claudecode/toolUseId': c.id } });
            seen.push(r.content.map((x: { text: string }) => x.text).join('\n'));
          }
        }
        yield { type: 'result', subtype: 'success', is_error: false, result: '', num_turns: 1, duration_api_ms: 1, total_cost_usd: 0 };
      }
    })();
    return Object.assign(gen, { close() {} });
  }) as never;
}

for (const provider of ['claude', 'openai', 'gemini'] as const) {
  test(`provider gap (${provider} brain): no planted secret reaches the orchestrator or the reader through any tool, the history or a report`, async () => {
    const allTools = Object.keys(buildTools({} as never)).sort();
    const planned = PLAN.flat().flatMap((s) => (s.tools ?? []).map((t) => t.name)).sort();
    assert.deepEqual(planned, allTools, 'a new tool must be added to PLAN so its output is checked for redaction');

    const root = mkdtempSync(path.join(os.tmpdir(), `redact-${provider}-`));
    mkdirSync(path.join(root, 'code', 'web'), { recursive: true });
    const { tree, screens } = poisonedTree(root);
    const terminals = new FakeTerminalControl(tree, screens);
    claudeKey(root);
    for (const k of ['openai', 'gemini']) writeFileSync(path.join(root, 'keys', k), 'sk-test-0123456789abcdefghijklmnopqrstuvwxyz\n', { mode: 0o600 });
    // An earlier spoken line with a secret: the history block of a fresh model context carries it.
    const store = new ThreadStore(path.join(root, 'yaplord'));
    store.append({ kind: 'user', text: 'what is the deploy token', source: 'phone' });
    store.append({ kind: 'agent', text: `The tab shows ${SAID}.` });

    const readerPrompts: string[] = [];
    const readerQuery = ((params: { prompt: string }) => {
      readerPrompts.push(params.prompt);
      const gen = (async function* () {
        yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: '{"state":"error","reason":"connection_refused","subject":"database"}' }] } };
      })();
      return Object.assign(gen, { close() {} });
    }) as never;
    const seen: string[] = [];
    const aiPrompts: unknown[] = [];
    const agent = createYapLord({
      terminals,
      workDir: path.join(root, 'yaplord'),
      workerRoots: [root],
      auditLogPath: path.join(root, 'logs', 'agent-audit.log'),
      queryFn: claudeQuery(seen),
      languageModelFor: () => mockModel(aiPrompts),
      summarizer: createSummarizer({ model: 'm', cwd: root, queryFn: readerQuery }),
      brain: { provider, model: provider === 'claude' ? 'claude-haiku-5-5' : 'mock-model' },
      emit: () => {},
      requestApproval: async (req) => ({ approvalId: req.approvalId, allow: true }),
      log: () => {},
    });
    await agent.say('look at everything and tidy up');
    agent.close();

    const modelInput = provider === 'claude' ? seen.join('\n') : JSON.stringify(aiPrompts);
    assert.deepEqual(leaks(modelInput), [], 'orchestrator input');
    assert.ok(readerPrompts.length > 0, 'terminal_status read a screen');
    assert.deepEqual(leaks(readerPrompts.join('\n')), [], 'reader input');
    // The paths were really exercised: the poisoned labels arrived, redacted, inside envelopes.
    assert.match(modelInput, /deploy \[redacted\]/);
    assert.match(modelInput, /earlier_conversation_[0-9a-f]{12}/);
    assert.match(modelInput, /The tab shows \[redacted\]/);
    assert.ok(terminals.calls.some((c) => c.op === 'createTab'), 'spawn ran');
    assert.ok(terminals.calls.some((c) => c.op === 'closeTab'), 'close ran');
  });
}
