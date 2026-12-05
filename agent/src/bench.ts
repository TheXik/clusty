// Latency bench on the real subscription against a fake iTerm2.
// Usage: npm run bench            (BENCH_WAIT_MS=8000 to wait for prewarm before the first utterance)
// Prints ms from `say()` to the first agent.msg and to idle, per utterance.

import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createYapLord } from './yaplord.ts';
import { FakeTerminalControl, demoTree } from './fake.ts';

const utterances = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['Hi, are you there?', 'Is the API dev server okay?', 'And the reel script tab, is it still working?'];
const waitMs = Number(process.env.BENCH_WAIT_MS ?? 8000);

const root = mkdtempSync(path.join(os.tmpdir(), 'yaplord-bench-'));
const home = path.join(root, 'home');
for (const d of ['code/content', 'code/api', 'notes']) mkdirSync(path.join(home, d), { recursive: true });
const { tree, screens } = demoTree(home);
const terminals = new FakeTerminalControl(tree, screens);

let firstMsgAt: number | null = null;
const msgs: string[] = [];
const t0 = Date.now();
const agent = createYapLord({
  terminals,
  workDir: path.join(root, 'yaplord'),
  auditLogPath: path.join(root, 'audit.log'),
  model: process.env.YAPLORD_MODEL,
  emit: (m) => {
    if (m.t === 'agent.msg') {
      firstMsgAt ??= Date.now();
      msgs.push(m.text);
    }
  },
  workerRoots: [home],
  thinking: process.env.YAPLORD_THINKING === 'off' ? { type: 'disabled' } : undefined,
  requestApproval: async (req) => ({ approvalId: req.approvalId, allow: false }),
  log: (line) => {
    if (process.env.BENCH_VERBOSE) console.log(`+${Date.now() - t0}ms LOG ${line}`);
  },
});

await agent.ready();
console.log(`ready after ${Date.now() - t0} ms`);
if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

const rows: Array<{ text: string; firstMsg: number | null; idle: number; reads: number }> = [];
for (const text of utterances) {
  firstMsgAt = null;
  msgs.length = 0;
  const readsBefore = terminals.calls.filter((c) => c.op === 'readScreenText').length;
  const start = Date.now();
  await agent.say(text, 'phone');
  const idle = Date.now() - start;
  const reads = terminals.calls.filter((c) => c.op === 'readScreenText').length - readsBefore;
  rows.push({ text, firstMsg: firstMsgAt ? firstMsgAt - start : null, idle, reads });
  console.log(`${JSON.stringify(text)} -> first agent.msg ${firstMsgAt ? firstMsgAt - start : '-'} ms, idle ${idle} ms, screen reads ${reads}`);
  for (const m of msgs) console.log(`    "${m}"`);
}
agent.close();
console.log(JSON.stringify(rows));
process.exit(0);
