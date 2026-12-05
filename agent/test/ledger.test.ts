import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIEF_MAX, HandoffLedger, REQUEST_MAX, briefGoal, canTransition, cleanEntry, handoffTitle, tabTitle, taskText } from '../src/ledger.ts';
import { redactSecrets } from '../src/sanitize.ts';

function tmp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yaplord-ledger-'));
  return { dir, file: path.join(dir, 'yaplord', 'handoffs.jsonl') };
}
const mode = (f: string) => statSync(f).mode & 0o777;
const lines = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('ledger: append writes one 0600 JSON line with every ROUND5 field, a new ledger reads it back', () => {
  const { file } = tmp();
  let t = 1_795_600_000_000;
  const l = new HandoffLedger(file, { now: () => t });
  const e = l.record({ machineId: 'abcdef0123456789', tabId: 'tab-1', sessionId: 'sess-1', folder: '~/code/personal/phone-agent', request: 'redesign the island', brief: 'Goal: redesign.\nDone when: it builds.', title: 'Clusty island redesign', via: 'spawn' });
  assert.ok(e);
  assert.equal(mode(file), 0o600);
  assert.equal(mode(path.dirname(file)), 0o700);
  const [row] = lines(file);
  assert.deepEqual(Object.keys(row).sort(), ['at', 'brief', 'folder', 'gen', 'id', 'machineId', 'request', 'sessionId', 'state', 'tabId', 'title', 'updatedAt', 'via']);
  assert.equal(row.state, 'active');
  assert.equal(row.brief, 'Goal: redesign.\nDone when: it builds.');
  t += 1000;
  const again = new HandoffLedger(file, { now: () => t });
  assert.deepEqual(again.get(e.id), e);
  assert.equal(again.latestForSession('sess-1')?.id, e.id);
});

test('ledger: state changes active -> done and active -> dropped append a newer copy, finished entries never change', () => {
  const { file } = tmp();
  let t = 1000;
  const l = new HandoffLedger(file, { now: () => t });
  const a = l.record({ tabId: 't1', sessionId: 's1', brief: 'a', title: 'one two three', via: 'send' })!;
  const b = l.record({ tabId: 't2', sessionId: 's2', brief: 'b', title: 'four five six', via: 'send' })!;
  t = 5000;
  assert.equal(l.setState(a.id, 'done')?.state, 'done');
  assert.equal(l.setState(b.id, 'dropped')?.state, 'dropped');
  assert.equal(l.get(a.id)?.updatedAt, 5000);
  assert.equal(l.setState(a.id, 'active'), null, 'done is final');
  assert.equal(l.setState(a.id, 'dropped'), null);
  assert.equal(l.setState(b.id, 'done'), null, 'dropped is final');
  assert.equal(l.setState('nope', 'done'), null);
  assert.equal(lines(file).length, 4, 'append-only: two records, two state copies');
  const back = new HandoffLedger(file);
  assert.equal(back.get(a.id)?.state, 'done');
  assert.equal(back.get(b.id)?.state, 'dropped');
  assert.deepEqual(back.active(), []);
  assert.equal(canTransition('active', 'done'), true);
  assert.equal(canTransition('done', 'active'), false);
});

test('ledger: over the size cap it rotates to .1 (0600) and the fresh file keeps active and recent entries', () => {
  const { file } = tmp();
  let t = 10 * 24 * 3600_000;
  const l = new HandoffLedger(file, { maxBytes: 8192, now: () => t });
  const old = l.record({ tabId: 't0', sessionId: 's0', brief: 'x'.repeat(300), title: 'old finished task', via: 'send' })!;
  l.setState(old.id, 'done');
  const keep = l.record({ tabId: 't1', sessionId: 's1', brief: 'still running', title: 'still running task', via: 'spawn' })!;
  t += 2 * 24 * 3600_000; // the done one is now 2 days old
  for (let i = 0; i < 40; i++) {
    const f = l.record({ tabId: `t${i + 2}`, sessionId: `s${i + 2}`, brief: 'y'.repeat(300), title: `task number ${i}`, via: 'send' })!;
    l.setState(f.id, 'done');
  }
  assert.ok(existsSync(`${file}.1`), 'rotated');
  assert.equal(mode(`${file}.1`), 0o600);
  assert.equal(mode(file), 0o600);
  assert.ok(statSync(file).size <= 8192, 'the live file stays under the cap');
  const back = new HandoffLedger(file, { maxBytes: 8192 });
  assert.equal(back.get(old.id), undefined, 'an old finished entry does not survive the rotation');
  assert.equal(back.get(keep.id)?.state, 'active', 'an active one does');
});

test('ledger: entry cap drops the oldest finished entries first', () => {
  const { file } = tmp();
  const l = new HandoffLedger(file, { maxEntries: 10 });
  const first = l.record({ tabId: 't', sessionId: 's-active', brief: 'b', title: 'keep me running', via: 'send' })!;
  const done = l.record({ tabId: 't', sessionId: 's-done', brief: 'b', title: 'finished one', via: 'send' })!;
  l.setState(done.id, 'done');
  for (let i = 0; i < 9; i++) l.record({ tabId: 't', sessionId: `s${i}`, brief: 'b', title: `task ${i}`, via: 'send' });
  assert.equal(l.size, 10);
  assert.ok(l.get(first.id), 'the oldest active entry stays');
  assert.equal(l.get(done.id), undefined, 'the finished one went first');
});

test('ledger: sanitizes and redacts every field, caps request and brief, title is 1 to 6 words', () => {
  const { file } = tmp();
  const l = new HandoffLedger(file);
  const e = l.record({
    tabId: 'tab-1', sessionId: 'sess-1', via: 'send',
    folder: '~/code/\u001b]0;evil\u0007api‮',
    request: `deploy it, my password is hunter2 and the key is sk-${'a1'.repeat(15)}​ ` + 'z'.repeat(900),
    brief: `Goal\u0000: fix\r\nDone when: tests pass\u001b[31m red\u001b[0m ghp_${'A1b2'.repeat(8)} ` + 'w'.repeat(3000),
    title: 'Fix   the\nlogin flow today please now really',
  })!;
  assert.ok(e.request.length <= REQUEST_MAX);
  assert.ok(e.brief.length <= BRIEF_MAX);
  assert.ok(!e.request.includes('hunter2'));
  assert.ok(!/sk-a1/.test(e.request));
  assert.ok(!e.brief.includes('ghp_'));
  assert.match(e.request, /password is \[redacted\]/);
  assert.doesNotMatch(e.request + e.brief + e.folder + e.title, /[\u0000-\u0008\u000b-\u001f\u007f​‮]/);
  assert.match(e.brief, /^Goal: fix\nDone when: tests pass red/);
  assert.equal(e.title, 'Fix the login flow today please');
  assert.equal(handoffTitle('', 'make the hero image bigger on mobile please'), 'make the hero image bigger on');
  assert.equal(handoffTitle(undefined, ''), 'Task');
  // Bad ids are never written.
  assert.equal(l.record({ tabId: 'tab 1; rm -rf', sessionId: 's', brief: 'b', via: 'send' }), null);
  assert.equal(lines(file).length, 1);
});

test('ledger: the file is data, hostile or torn lines are cleaned or skipped on load', () => {
  const { dir } = tmp();
  const file = path.join(dir, 'handoffs.jsonl');
  writeFileSync(file, [
    JSON.stringify({ id: 'ok-1', at: 5, tabId: 't1', sessionId: 's1', request: 'hi\u001b[2Jthere', brief: 'b', title: 'x‮ y', state: 'active', via: 'send' }),
    JSON.stringify({ id: '../../etc', at: 5, tabId: 't', sessionId: 's', brief: 'b', state: 'active' }),
    JSON.stringify({ id: 'bad-state', at: 5, tabId: 't', sessionId: 's', brief: 'b', state: 'pwned' }),
    '{"id":"torn',
  ].join('\n'), { mode: 0o644 });
  const l = new HandoffLedger(file);
  assert.equal(mode(file), 0o600, 'permissions are fixed on load');
  assert.equal(l.get('ok-1')?.request, 'hithere');
  assert.equal(l.get('ok-1')?.title, 'x y');
  assert.equal(l.get('../../etc'), undefined);
  assert.equal(l.get('bad-state')?.state, 'dropped', 'an unknown state never reads as active');
  l.record({ tabId: 't9', sessionId: 's9', brief: 'b', title: 'after torn line', via: 'send' });
  appendFileSync(file, '');
  assert.equal(new HandoffLedger(file).size, 3, 'the append after a torn line is readable');
  assert.equal(cleanEntry(null), null);
});

test('redactSecrets keeps the words and drops secret-shaped values', () => {
  assert.equal(redactSecrets('fix the token refresh bug'), 'fix the token refresh bug');
  assert.equal(redactSecrets('the api key: abc123'), 'the api key: [redacted]');
  assert.equal(redactSecrets('heslo je tajne123'), 'heslo je [redacted]');
  assert.equal(redactSecrets('clone https://me:pa55@github.com/x'), 'clone https://me:[redacted]@github.com/x');
  assert.equal(redactSecrets(`use AKIAABCDEFGHIJKLMNOP now`), 'use [redacted] now');
  assert.equal(redactSecrets(`hash 9f8e7d6c5b4a39281706f5e4d3c2b1a0ffeeddcc`), 'hash [redacted]');
  assert.equal(redactSecrets('cd /var/folders/2s/bdmg5fl50b74p514tjjl40p40000gn/T/x-AqO2EF/code'), 'cd /var/folders/2s/bdmg5fl50b74p514tjjl40p40000gn/T/x-AqO2EF/code');
  assert.equal(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----'), '[redacted]');
});

test('review 7: rotation and the entry cap never drop an active hand-off silently', () => {
  const { file } = tmp();
  const logs: string[] = [];
  // Every entry active and big: the fresh file cannot hold them all.
  const l = new HandoffLedger(file, { maxBytes: 8192, log: (x) => logs.push(x) });
  const ids = [];
  // Stop at the first rotation (the .1 file keeps one generation).
  for (let i = 0; i < 100 && !existsSync(`${file}.1`); i++) ids.push(l.record({ tabId: `t${i}`, sessionId: `s${i}`, brief: 'y'.repeat(300), title: `active task ${i}`, via: 'send' })!.id);
  assert.ok(logs.some((x) => /rotation marked \d+ active hand-off\(s\) dropped/.test(x)), logs.join(' | '));
  const rotated = lines(`${file}.1`);
  const evicted = ids.filter((id) => !l.get(id));
  assert.ok(evicted.length > 0);
  for (const id of evicted) assert.equal(rotated.filter((r) => r.id === id).at(-1)?.state, 'dropped', `${id} is written as dropped`);
  const capLogs: string[] = [];
  const c = new HandoffLedger(tmp().file, { maxEntries: 10, log: (x) => capLogs.push(x) });
  const first = c.record({ tabId: 't', sessionId: 's0', brief: 'b', title: 'oldest active', via: 'send' })!;
  for (let i = 1; i <= 10; i++) c.record({ tabId: 't', sessionId: `s${i}`, brief: 'b', title: `task ${i}`, via: 'send' });
  assert.equal(c.get(first.id), undefined);
  assert.ok(capLogs.some((x) => x.includes(first.id) && x.includes('dropped')));
  assert.equal(lines(c.file).filter((r) => r.id === first.id).at(-1)?.state, 'dropped', 'a reload never revives it');
});

test('review 4: a follow-up keeps the task and title, the brief gains the follow-up', () => {
  const { file } = tmp();
  const l = new HandoffLedger(file);
  const e = l.record({ tabId: 't', sessionId: 's', brief: 'Goal: fix login.', title: 'Fix login bug', via: 'send' })!;
  const f = l.followUp(e.id, 'also check the logout path')!;
  assert.equal(f.id, e.id);
  assert.equal(f.title, 'Fix login bug');
  assert.equal(taskText(f), 'fix login');
  assert.equal(f.brief, 'Goal: fix login.\nFollow-up: also check the logout path');
  assert.equal(l.activeForSession('s')?.id, e.id);
  l.setState(e.id, 'done');
  assert.equal(l.followUp(e.id, 'more'), null, 'a finished hand-off takes no follow-up');
  assert.equal(l.activeForSession('s'), undefined);
});

test('task text and title helpers', () => {
  assert.equal(briefGoal('Goal: fix the login bug. Context: 500s. Done when: green.'), 'fix the login bug');
  assert.equal(briefGoal('Goal: redesign hero\nDone when: ok'), 'redesign hero');
  assert.equal(briefGoal('no goal here'), '');
  assert.equal(taskText({ brief: 'Rename the flag. Then test.', title: 'x' }), 'Rename the flag');
  assert.equal(taskText({ brief: '', title: 'Fallback title' }), 'Fallback title');
  assert.equal(tabTitle('✳ Clusty island redesign'), 'Clusty island redesign');
  assert.equal(tabTitle('claude'), '');
  assert.equal(tabTitle('2.1.327'), '');
});

test('H2: prefixed secret names, bearer tokens, Slack webhooks and long base64 runs are redacted', () => {
  assert.equal(redactSecrets('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG'), 'AWS_SECRET_ACCESS_KEY=[redacted]');
  assert.equal(redactSecrets('OPENAI_API_KEY=sk-proj-abc'), 'OPENAI_API_KEY=[redacted]');
  assert.equal(redactSecrets('DB_PASSWORD=hunter2'), 'DB_PASSWORD=[redacted]');
  assert.equal(redactSecrets('X_API_KEY=abc123'), 'X_API_KEY=[redacted]');
  assert.equal(redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc123'), 'Authorization: [redacted]');
  assert.equal(redactSecrets('post to https://hooks.slack.com/services/T000/B000/XXXX now'), 'post to https://[redacted] now');
  assert.equal(redactSecrets('key Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFla/+abc'), 'key [redacted]');
  assert.equal(redactSecrets('ghp_abcdefghijklmnopqrstuvwxyz0123456789'), '[redacted]');
  assert.equal(redactSecrets('sk-ant-api03-abcdefghijklmnop'), '[redacted]');
  assert.equal(redactSecrets('login as admin:Hunter2pass'), 'login as [redacted]');
  // Paths, file:line, ports and plain words stay.
  for (const keep of ['/Users/alex/code/clusty/agent/src/brief.ts', 'Island.swift:42 and localhost:3000', 'fix the token refresh bug', 'TOKEN_URL=https://x.dev/t']) {
    assert.equal(redactSecrets(keep), keep);
  }
});

test('H3: entries carry the pane generation, a reused session id never inherits an old task, old finished ones expire', () => {
  const { file } = tmp();
  let t = 1_000_000;
  const l = new HandoffLedger(file, { now: () => t });
  const e = l.record({ tabId: 't', sessionId: 'p3', brief: 'Goal: old pane task', title: 'old pane task', via: 'send', gen: '4242' })!;
  assert.equal(e.gen, '4242');
  assert.equal(new HandoffLedger(file).get(e.id)?.gen, '4242', 'persisted');
  assert.equal(l.latestForSession('p3', '4242')?.id, e.id);
  assert.equal(l.latestForSession('p3', '9999'), undefined, 'same id, new tmux server: no match');
  assert.equal(l.activeForSession('p3', '9999'), undefined);
  assert.equal(l.latestForSession('p3', null)?.id, e.id, 'unknown generation matches');
  l.setState(e.id, 'done');
  t += 12 * 3600_000 + 1;
  assert.equal(l.latestForSession('p3', '4242'), undefined, 'finished more than 12 h ago');
  assert.equal(cleanEntry({ id: 'a', at: 1, tabId: 't', sessionId: 's', brief: 'b', state: 'active', gen: '1; rm -rf' })?.gen, '');
});

test('pass 2: image tags and versions are not passwords, bearer needs a real token, secret_key and client_secret names', () => {
  for (const keep of ['use node:24-alpine as the base image', 'pin redis:7.2-alpine', 'pull nginx:1.25.3-alpine', 'python:3.12-slim works', 'image ghcr.io/x/y:v1.2.3',
    'see brief.ts:120 and tools.ts:381', 'at 10:30am', 'listen on localhost:3000', 'ratio 16:9', 'the Bearer scheme', 'use bearer auth', 'Authorization header uses Bearer tokens']) {
    assert.equal(redactSecrets(keep), keep, keep);
  }
  assert.equal(redactSecrets('login as admin:Hunter2pass'), 'login as [redacted]', 'a real pair still goes');
  assert.equal(redactSecrets('SECRET_KEY=django-insecure-x9k2'), 'SECRET_KEY=[redacted]');
  assert.equal(redactSecrets('MY_SECRET_KEY=hunter2'), 'MY_SECRET_KEY=[redacted]');
  assert.equal(redactSecrets('STRIPE_SECRET_KEY=sk_test_abc123'), 'STRIPE_SECRET_KEY=[redacted]');
  assert.equal(redactSecrets('CLIENT_SECRET=abc123'), 'CLIENT_SECRET=[redacted]');
  assert.equal(redactSecrets('my secret key is hunter2'), 'my secret key is [redacted]');
  assert.equal(redactSecrets('the client secret: s3cr3tvalue'), 'the client secret: [redacted]');
  assert.equal(redactSecrets('curl -H "Authorization: Bearer 9f8e7d6c5b4a3928170"'), 'curl -H "Authorization: [redacted]');
});
