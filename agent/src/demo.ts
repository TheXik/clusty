// One real turn on the Claude subscription against a fake iTerm2.
// Usage: npm run demo -- "your sentence"   (DEMO_DENY=1 to deny every approval)

import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYapLord } from './yaplord.ts';
import { FakeTerminalControl, demoTree } from './fake.ts';

const text =
  process.argv.slice(2).join(' ').trim() ||
  'Is the API server okay? Also get a worker in CONTENT to draft a short launch post for Pajama.';
const deny = process.env.DEMO_DENY === '1';

const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-demo-'));
const home = path.join(root, 'home');
for (const d of ['code/content', 'code/api', 'notes']) mkdirSync(path.join(home, d), { recursive: true });

const { tree, screens } = demoTree(home);
const terminals = new FakeTerminalControl(tree, screens);
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const agent = createYapLord({
  terminals,
  workDir: path.join(root, 'yaplord'),
  model: process.env.YAPLORD_MODEL,
  pathToClaudeCodeExecutable: process.env.YAPLORD_CLAUDE_BIN,
  emit: (msg) => console.log(stamp(), 'EMIT', JSON.stringify(msg)),
  workerRoots: [home],
  auditLogPath: path.join(root, 'audit.log'),
  requestApproval: async (req) => {
    const { signal: _signal, actionBytes, ...shown } = req;
    console.log(stamp(), deny ? 'APPROVAL (auto-deny)' : 'APPROVAL (auto-allow)', JSON.stringify({ ...shown, actionBytes: actionBytes.toString('utf8') }));
    return { approvalId: req.approvalId, allow: !deny };
  },
  log: (line) => console.log(stamp(), 'LOG', line),
});

console.log(stamp(), 'SAY', JSON.stringify(text));
const timeout = setTimeout(() => {
  console.log(stamp(), 'TIMEOUT after 180 s');
  agent.close();
  process.exit(2);
}, 180_000);

await agent.say(text, 'phone');
clearTimeout(timeout);

console.log(stamp(), 'FAKE TERMINAL CALLS');
for (const c of terminals.calls) console.log('  ', JSON.stringify(c));
for (const c of terminals.calls) {
  if (c.op === 'createTab' && c.opts.command) {
    const file = c.opts.command.join(' ').match(/file (\S+)\. Read/)?.[1];
    if (file) console.log(stamp(), 'WORKER PROMPT FILE', file, '\n', readFileSync(file, 'utf8'));
  }
}
agent.close();
process.exit(0);
