import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_ITEMS, ThreadStore } from '../src/thread.ts';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pajama-thread-')), 'yaplord');
const mode = (p: string) => fs.statSync(p).mode & 0o777;

test('dir 0700, files 0600, items persist across a restart with the latest handoff state', () => {
  const dir = tmp();
  const a = new ThreadStore(dir);
  const u = a.append({ kind: 'user', text: 'hi', source: 'phone' });
  const h = a.append({ kind: 'handoff', handoffId: 'h1', task: 'Fix DB', tabId: 't', sessionId: 's', status: 'sent', updatedAt: 1 });
  a.update(h.seq, { status: 'done', summary: 'Idle, finished.', terminalDerived: true, updatedAt: 2 });
  a.setSdkSession('sdk-1');
  assert.equal(mode(dir), 0o700);
  for (const f of ['thread.json', 'thread.jsonl']) assert.equal(mode(path.join(dir, f)), 0o600, f);
  const b = new ThreadStore(dir);
  assert.equal(b.threadId, a.threadId);
  assert.equal(b.sdkSessionId, 'sdk-1');
  const { items, more } = b.history();
  assert.equal(more, false);
  assert.deepEqual(items.map((i) => i.seq), [u.seq, h.seq]);
  assert.deepEqual({ ...items[1], at: 0 }, { kind: 'handoff', handoffId: 'h1', task: 'Fix DB', tabId: 't', sessionId: 's', status: 'done', summary: 'Idle, finished.', terminalDerived: true, updatedAt: 2, seq: h.seq, at: 0 });
  assert.equal(b.append({ kind: 'note', text: 'x' }).seq, h.seq + 1, 'seq keeps growing');
});

test('history pages backwards with before and limit (max 200)', () => {
  const s = new ThreadStore(tmp());
  for (let i = 0; i < 260; i++) s.append({ kind: 'agent', text: `m${i}` });
  const last = s.history(undefined, 10);
  assert.deepEqual(last.items.map((i) => i.seq), [251, 252, 253, 254, 255, 256, 257, 258, 259, 260]);
  assert.equal(last.more, true);
  const older = s.history(251, 5);
  assert.deepEqual(older.items.map((i) => i.seq), [246, 247, 248, 249, 250]);
  assert.equal(s.history(undefined, 1000).items.length, 200);
  assert.equal(s.history(3).more, false);
});

test('influenced is sticky and persisted; a damaged state with items stays influenced', () => {
  const dir = tmp();
  const a = new ThreadStore(dir);
  assert.equal(a.influenced, false);
  a.append({ kind: 'agent', text: 'x' });
  a.markInfluenced();
  assert.equal(new ThreadStore(dir).influenced, true);
  fs.writeFileSync(path.join(dir, 'thread.json'), '{broken');
  assert.equal(new ThreadStore(dir).influenced, true);
});

test('reset archives the thread at 0600 and starts clean; old archives are pruned', () => {
  const dir = tmp();
  let now = Date.now();
  const s = new ThreadStore(dir, () => now);
  s.append({ kind: 'user', text: 'old', source: 'watch' });
  s.markInfluenced();
  s.setSdkSession('sdk-old');
  const old = s.threadId;
  s.reset();
  assert.notEqual(s.threadId, old);
  assert.equal(s.influenced, false);
  assert.equal(s.sdkSessionId, null);
  assert.deepEqual(s.history().items, []);
  const arch = path.join(dir, `thread-${old}.jsonl`);
  assert.equal(mode(arch), 0o600);
  assert.equal(s.append({ kind: 'note', text: 'n' }).seq, 1);
  const past = new Date(now - 31 * 86_400_000);
  fs.utimesSync(arch, past, past);
  now += 1;
  new ThreadStore(dir, () => now);
  assert.equal(fs.existsSync(arch), false);
});

test('caps at 2000 items and compacts the file', () => {
  const dir = tmp();
  const s = new ThreadStore(dir);
  for (let i = 0; i < MAX_ITEMS * 2 + 10; i++) s.append({ kind: 'agent', text: String(i) });
  const lines = fs.readFileSync(path.join(dir, 'thread.jsonl'), 'utf8').trim().split('\n').length;
  assert.ok(lines <= MAX_ITEMS * 2, `file has ${lines} lines`);
  const r = new ThreadStore(dir);
  const all = r.history(undefined, 200);
  assert.equal(all.items.at(-1)!.text === String(MAX_ITEMS * 2 + 9), true);
  assert.equal(mode(path.join(dir, 'thread.jsonl')), 0o600);
});

test('a non-UUID threadId in the state file is refused; a torn last line is repaired on load', () => {
  const dir = tmp();
  const a = new ThreadStore(dir);
  a.append({ kind: 'user', text: 'one', source: 'phone' });
  fs.appendFileSync(path.join(dir, 'thread.jsonl'), '{"seq":99,"kind":"ag');
  const st = JSON.parse(fs.readFileSync(path.join(dir, 'thread.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'thread.json'), JSON.stringify({ ...st, threadId: '../../escape' }));
  const b = new ThreadStore(dir);
  assert.match(b.threadId, /^[0-9a-f-]{36}$/);
  assert.equal(b.influenced, true, 'unreadable state with items stays strict');
  b.append({ kind: 'note', text: 'after' });
  const c = new ThreadStore(dir);
  assert.deepEqual(c.history().items.map((i) => i.kind), ['user', 'note']);
  b.reset();
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['yaplord'], 'archive stayed inside the dir');
});
