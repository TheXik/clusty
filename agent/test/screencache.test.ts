import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScreenCache } from '../src/screencache.ts';
import { FakeTerminalControl, demoTree } from '../src/fake.ts';

function setup(extra = {}) {
  let now = 1_000_000;
  const { tree, screens } = demoTree('/h');
  const terminals = new FakeTerminalControl(tree, screens);
  const reads: string[] = [];
  const logs: string[] = [];
  const cache = new ScreenCache({
    terminals,
    now: () => now,
    log: (l) => logs.push(l),
    summarize: async (raw) => (reads.push(raw), { state: 'running', reason: 'working', subject: '', summary: 'Running, busy.' }),
    ...extra,
  });
  return { cache, terminals, reads, logs, tick: async (ms: number) => { now += ms; await cache.tick(); await new Promise((r) => setTimeout(r, 5)); } };
}

test('reads a Claude tab in the background after its status changed and settled, only while active', async () => {
  const { cache, terminals, reads, tick } = setup();
  await tick(0); // first sighting
  terminals.tree.tabs[0].sessions[0].claude = { status: 'working' };
  await tick(100);
  await tick(2500);
  assert.equal(reads.length, 0, 'not active yet');
  cache.markActive();
  terminals.tree.tabs[0].sessions[0].claude = { status: 'done' };
  await tick(100);
  assert.equal(reads.length, 0, 'not settled');
  await tick(2500);
  assert.equal(reads.length, 1);
  assert.equal(cache.get('sess-1', 'done')?.state, 'running');
  assert.equal(cache.get('sess-1', 'working'), null, 'status changed since the read');
  await tick(2500);
  assert.equal(reads.length, 1, 'one read per change');
  await tick(31_000);
  assert.equal(cache.get('sess-1', 'done'), null, 'stale');
});

test('non-Claude tabs are watched only after the agent touched them', async () => {
  const { cache, terminals, reads, tick } = setup();
  cache.markActive();
  await tick(0);
  terminals.tree.tabs[3].sessions[0].claude = { status: 'idle' }; // a stale status on a node tab
  terminals.tree.tabs[3].sessions[0].job = 'zsh';
  await tick(100);
  await tick(2500);
  assert.equal(reads.length, 0);
  cache.touch('sess-4');
  terminals.tree.tabs[3].sessions[0].claude = null;
  await tick(100);
  await tick(2500);
  assert.equal(reads.length, 1);
});

test('daily cap stops background reads and logs once', async () => {
  const { cache, terminals, reads, logs, tick } = setup({ maxReadsPerDay: 1 });
  cache.markActive();
  await tick(0);
  for (const st of ['working', 'done', 'idle']) {
    terminals.tree.tabs[0].sessions[0].claude = { status: st };
    await tick(100);
    await tick(2500);
  }
  assert.equal(reads.length, 1);
  assert.equal(logs.filter((l) => l.includes('cap hit')).length, 1);
  cache.stop();
});
