// Run: node --test report-worker/report.test.mjs (from the repo root). Nothing leaves the machine: KV, Slack
// and mail are fakes. All secrets below are made up.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { scrub } from './scrub.mjs';

registerHooks({
  resolve: (id, ctx, next) => (id === 'cloudflare:email'
    ? { url: 'data:text/javascript,export class EmailMessage { constructor(f, t, raw) { this.raw = raw; } }', shortCircuit: true }
    : next(id, ctx)),
});
const { default: worker } = await import('./index.mjs');

const mixed = 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5bC7d';

test('scrub removes the secret formats a setup log can hold', () => {
  const gone = {
    [`Authorization: Bearer ${mixed}`]: mixed,
    'authorization: Basic dXNlcjpwYXNz': 'dXNlcjpwYXNz',
    'Cookie: session=abc123; theme=dark': 'abc123',
    [`{"token":"${mixed.slice(0, 30)}"}`]: mixed.slice(0, 30),
    '{"accessToken": "short-one"}': 'short-one',
    [String.raw`{\"refresh_token\":\"short-two\"}`]: 'short-two',
    'authToken=short-three': 'short-three',
    'DB_PASSWORD=hunter2': 'hunter2',
    'https://api.telegram.org/bot123456789:AAExampleExampleExampleExampleExample1/getMe': 'AAExample',
    'https://user:pa55@example.com/x': 'pa55',
    'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl': 'c2lnbmF0dXJl',
    'pajama://pair?h=100.64.1.2&p=7878&fp=ab&s=one-time-secret&e=1': 'one-time-secret',
    'clusty://pair?v=2&s=one-time-secret': 'one-time-secret',
    'tskey-auth-k1234567890': 'k1234567890',
    [`hooks.slack.com/services/T000/B000/${mixed}`]: mixed,
    'clusty login --password hunter2x --verbose': 'hunter2x',
    'curl --api-key short-four https://example.com': 'short-four',
    'run --password "two words" now': 'two words',
    "run --token 'short five'": 'short five',
    [String.raw`{\"cmd\":\"x --password \\\"short-six\\\" y\"}`]: 'short-six',
    'password "correct horse"': 'correct horse',
    'run --password hunter\\$ecret99': 'ecret99',
    'run --password \\$ecret': 'ecret',
    'run --password "it\'s my horse" now': 'my horse',
    'run --password "a\\"tail" now': 'tail',
    "secret: 'say \"hi\" twice'": 'twice',
    'token = "short seven"': 'short seven',
    'the password is Wrong!2024': 'Wrong!2024',
    'DB_PASSWORD=Empty@Sesame9': 'Sesame9',
    'typed password hunter2x and enter': 'hunter2x',
    'verifier 7tQxVbN-kLmPoiUyTrEwQaSdFgHjKlZxCvBnM_aBcDe ok': 'kLmPoiUy',
    'clusty://pair?v=2&r=abc\ndef123456&s=one-time-secret\n&e=1798565046\nWaiting for the phone': 'one-time-secret',
    // Split, so no secret scanner takes the made-up key for a real one.
    [['-----BEGIN OPENSSH', 'PRIVATE KEY-----\nMIIBexample'].join(' ')]: 'MIIBexample',
  };
  for (const [text, secret] of Object.entries(gone)) assert.ok(!scrub(text).includes(secret), `${text} -> ${scrub(text)}`);
});

test('scrub removes personal details, an address only stays in the contact field', () => {
  assert.equal(scrub('open /Users/jane/.pajama/logs and /home/jane.doe/x'), 'open /Users/[user]/.pajama/logs and /home/[user]/x');
  assert.equal(scrub(String.raw`C:\Users\jane\x`), String.raw`C:\Users\[user]\x`);
  assert.equal(scrub('mail jane@example.com'), 'mail [email]');
  assert.equal(scrub('no /Users/Jane Doe/Library or /Users/Jane\\ Doe/x, but /Users/jane is there'), 'no /Users/[user]/Library or /Users/[user]/x, but /Users/[user] is there');
  assert.equal(scrub('logs/-Users-jane-code/x and -home-jane-x'), 'logs/-Users-[user]-code/x and -home-[user]-x');
  assert.equal(scrub('jane@Janes-MacBook-Pro ~ % ping Janes-Mac.local'), 'jane@[host] ~ % ping [host].local');
  assert.equal(scrub('jane@example.com', { contact: true }), 'jane@example.com');
  assert.equal(scrub('dial 100.64.1.2:7878 and fd7a:115c:a1e0::1 and 2001:db8:1:2:3:4:5:6'), 'dial [ip]:7878 and [ip] and [ip]');
  assert.equal(scrub('host my-mac.tail1234.ts.net refused'), 'host [host].ts.net refused');
});

test('scrub keeps what is needed to understand the problem', () => {
  for (const s of [
    'Error: listen EADDRINUSE: address already in use 127.0.0.1:7878',
    'clusty 0.1.8 on macOS 26.1 arm64, tmux 3.6a, node v24.13.0',
    'at 2026-12-29T17:24:06Z src/server/server.ts:1155:20 TypeError: x is not a function',
    'std::string and core::fmt failed',
    'systemctl --user enable --now clusty-tmux.service clusty.service',
    'the token is expired, api key is not set, password is missing',
    'wrote ~/.local/bin/clusty and app/settings.local.json with --home-dir x',
    'clusty-0.1.8-darwin-arm64.tar.gz com.lukashellesch.clusty.bridge installNotificationServiceExtension',
    'clusty needs a token and the password prompt never came',
    `SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
  ]) assert.equal(scrub(s), s);
});

test('a quoted secret goes completely, whatever is in it and however deep the JSON is', () => {
  for (const s of [String.raw`DB_PASSWORD=\"correct horse\"`, 'unexpected password "correct horse"', 'Unexpected token "correct horse"', 'token "correct horse', 'Unexpected token " in JSON at position 5\nDB_PASSWORD="correct horse"', 'bad token " here, password="correct horse" and secret=\'correct horse\'']) assert.doesNotMatch(scrub(s), /correct|horse/, s);
  for (const nl of ['\n', '\r\n']) assert.equal(scrub(`{"accessToken":"first${nl}second"}${nl}then`), `{"accessToken":"[redacted]"}${nl}then`);
  assert.equal(scrub('token "never closed\nthe next line stays'), 'token "[redacted]\nthe next line stays');
  const chars = ['"', "'", '\\', ' ', '\n', '$', '`', '{', ':', ',', '=', 'a', 'B', '7', '-'];
  let seed = 7;
  const pick = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 6000; i++) {
    const part = () => Array.from({ length: pick(7) }, () => chars[pick(chars.length)]).join('');
    const value = `${part()}zq${part()}qz${part()}`;
    const stray = ['', 'bad token " ', "token ' at 5\n", 'secret \\" '][pick(4)];
    let text = i % 2 ? `run --password "${value.replace(/[\\"$`]/g, '\\$&')}" now` : JSON.stringify({ accessToken: value, after: 1 });
    for (let d = pick(3); d > 0; d--) text = JSON.stringify({ cmd: text });
    assert.doesNotMatch(scrub(stray + text), /zq|qz/, stray + text);
    if (!stray) assert.match(scrub(text), /now|after/, text);
  }
});

test('scrub is fast on hostile input', () => {
  for (const unit of ['a', 'a_', 'a.', 'a-', '"token', '1:', 'a@', '/Users/', '\\"', 'cookie:', 'a:', '0.', 'a=', '1=', 'aA1-', '/Users/a ', '-Users-', 'token ', '--token ', 'password ', 'clusty://pair\nabcdef', '\nabcdefgh', 'a-MacBook', 'token is ', 'token "', 'token="\\\\', 'password \\\\"', '--password \\\\', 'token "\n', 'token "a\ntoken \'b\n']) {
    const t = performance.now();
    scrub(unit.repeat(Math.ceil(8192 / unit.length)));
    assert.ok(performance.now() - t < 100, `${unit}: ${performance.now() - t} ms`);
  }
});

function setup(kv = new Map()) {
  const out = { slack: [], mail: [], puts: 0 };
  const env = {
    SLACK_BOT_TOKEN: 'x', SLACK_CHANNEL: 'C', MAIL_FROM: 'a@example.com', MAIL_TO: 'b@example.com',
    KV: { get: async (k) => kv.get(k) ?? null, put: async (k, v) => { out.puts++; kv.set(k, v); } },
    EMAIL: { send: async (m) => { out.mail.push(m.raw); } },
  };
  globalThis.fetch = async (_u, o) => { out.slack.push(JSON.parse(o.body)); return Response.json({ ok: true }); };
  const send = (body, ip = '192.0.2.1') => worker.fetch(new Request('https://report.test/v1/report', { method: 'POST', body: JSON.stringify(body), headers: { 'cf-connecting-ip': ip } }), env);
  return { env, kv, out, send };
}

test('a report reaches Slack and mail scrubbed, the contact stays readable', async () => {
  const { out, send } = setup();
  const r = await send({ step: 'setup', error: 'boom in /Users/jane/x', log: `{"token":"${mixed}"}`, contact: 'jane@example.com' });
  assert.equal(r.status, 200);
  for (const text of [out.slack[0].text, out.mail[0]]) {
    assert.ok(!text.includes(mixed) && !text.includes('/Users/jane'));
    assert.ok(text.includes('jane@example.com'));
  }
});

test('one network gets 10 a day, an IPv6 /48 counts as one, refused reports write nothing', async () => {
  const { out, send } = setup();
  for (let i = 0; i < 10; i++) assert.equal((await send({ error: 'x' }, `2001:db8:1:${i}::1`)).status, 200);
  const puts = out.puts;
  for (let i = 0; i < 20; i++) assert.equal((await send({ error: 'x' }, `2001:db8:1:ff${i}::1`)).status, 429);
  assert.equal(out.puts, puts);
  assert.equal((await send({ error: 'x' }, '2001:db8:2::1')).status, 200);
});

test('the daily cap is checked first: 400 writes at most, whatever comes', async () => {
  const { out, send } = setup();
  let ok = 0;
  for (let i = 0; i < 300; i++) if ((await send({ error: 'x' }, `198.51.${i >> 8}.${i & 255}`)).status === 200) ok++;
  assert.equal(ok, 200);
  assert.equal(out.puts, 400);
  assert.equal(out.slack.length, 200);
});

test('two reports in the same second: the shared counter is written on the second try, never skipped', async () => {
  const { env, kv, out, send } = setup();
  const put = env.KV.put;
  let busy = true;
  env.KV.put = async (k, v) => { if (k.startsWith('day:') && busy) { busy = false; throw new Error('KV PUT failed: 429 Too Many Requests'); } return put(k, v); };
  assert.equal((await send({ error: 'x' })).status, 200);
  assert.equal([...kv].find(([k]) => k.startsWith('day:'))[1], '1');
  assert.equal(out.slack.length, 1);
});

test('a failing KV refuses politely', async () => {
  const { env, out, send } = setup();
  env.KV.put = async () => { throw new Error('KV put() limit exceeded for the day'); };
  const r = await send({ error: 'x' });
  assert.equal(r.status, 429);
  assert.match((await r.json()).error, /open an issue/);
  assert.equal(out.slack.length, 0);
});
