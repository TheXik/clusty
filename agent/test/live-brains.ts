// Live check of the OpenAI and Gemini brains: one real turn each, ONLY for a provider whose key file
// (<PAJAMA_HOME>/keys/<provider>, 0600) exists and passes the checks. Never creates a key. Not part
// of npm test (it costs a model call): run `npm run live:brains`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRAIN_DEFAULTS, keyFileProblem } from '../src/brains.ts';
import { FakeTerminalControl, demoTree } from '../src/fake.ts';
import type { AgentServerMessage } from '../src/types.ts';
import { createYapLord } from '../src/yaplord.ts';

const keysDir = path.join(process.env.PAJAMA_HOME || path.join(os.homedir(), '.pajama'), 'keys');

for (const provider of ['openai', 'gemini'] as const) {
  const problem = keyFileProblem(path.join(keysDir, provider));
  test(`live ${provider} brain answers one turn`, { skip: problem ? `no usable key file (${problem})` : false, timeout: 60_000 }, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-live-'));
    const { tree, screens } = demoTree(root);
    const emitted: AgentServerMessage[] = [];
    const logs: string[] = [];
    const agent = createYapLord({
      terminals: new FakeTerminalControl(tree, screens), workDir: path.join(root, 'yaplord'), keysDir, brainFile: null,
      auditLogPath: null, screenCache: false, briefing: false, thread: false,
      brain: { provider, model: BRAIN_DEFAULTS[provider] },
      summarizer: async () => ({ state: 'idle', reason: 'none', subject: '', summary: 'Idle.' }),
      queryFn: (() => { throw new Error('the Claude SDK must not run'); }) as never,
      emit: (m) => emitted.push(m), requestApproval: async (r) => ({ approvalId: r.approvalId, allow: false }), log: (l) => logs.push(l),
    });
    assert.equal(agent.brain().current.provider, provider);
    await agent.say('Say hello in five words or less.');
    const spoken = emitted.filter((m) => m.t === 'agent.msg').map((m) => (m as { text: string }).text);
    agent.close();
    assert.ok(spoken.length > 0 && !spoken.includes('Something went wrong on my side.'), `no answer: ${logs.join(' | ')}`);
  });
}
