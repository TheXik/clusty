import { test } from 'node:test';
import assert from 'node:assert/strict';
import { destructiveLabels, sanitizeForTerminal, sanitizeLabel, shellJoin, shellQuote, stripControl, textWarnings } from '../src/sanitize.ts';
import { toSpeech } from '../src/yaplord.ts';

test('sanitizeForTerminal removes newlines so text cannot submit extra commands', () => {
  assert.equal(sanitizeForTerminal('ls\nrm -rf ~\r\nexit\rx'), 'ls rm -rf ~ exit x');
});

test('sanitizeForTerminal removes ANSI CSI, OSC and other escape sequences', () => {
  const evil = 'a\x1b[31mred\x1b[0m b\x1b]0;title\x07c\x1b]52;c;ZXZpbA==\x1b\\d\x1bce\x9b2Jf';
  assert.equal(sanitizeForTerminal(evil), 'ared bcdef');
});

test('sanitizeForTerminal drops C0, DEL, C1 and bidi controls', () => {
  const s = 'x\x00\x03\x04\x08\x1a\x7f\x85\x9f\u202eyz\u2066\u200f';
  assert.equal(sanitizeForTerminal(s), 'x yz');
});

test('sanitizeForTerminal keeps normal unicode and tabs become spaces', () => {
  assert.equal(sanitizeForTerminal('Ahoj Lukáš, čo robíš?\tšťastný 🎉'), 'Ahoj Lukáš, čo robíš? šťastný 🎉');
});

test('sanitizeForTerminal caps length', () => {
  assert.equal(sanitizeForTerminal('a'.repeat(5000)).length, 4000);
});

test('stripControl can keep newlines for prompt files', () => {
  assert.equal(stripControl('line1\r\nline2\x1b[2K\x07', { keepNewlines: true }), 'line1\nline2');
});

test('sanitizeLabel collapses whitespace and caps', () => {
  assert.equal(sanitizeLabel('  my\x1b]0;pwned\x07   tab\n title ', 80), 'my tab title');
  assert.equal(sanitizeLabel('x'.repeat(100), 10), 'x'.repeat(10));
});

test('shellJoin quotes every argument', () => {
  assert.equal(shellJoin(['claude', "it's a $(test)", '--add-dir', '/tmp/a b']), `claude 'it'\\''s a $(test)' --add-dir '/tmp/a b'`);
});

test('textWarnings flags bash mode, slash commands and risky commands', () => {
  assert.deepEqual(textWarnings('!rm -rf build', 'enter'), ['starts with ! (Claude Code runs it as a shell command)', 'looks like a risky command: rm with recursive or force']);
  assert.deepEqual(textWarnings('/permissions', 'enter'), ['starts with / (Claude Code slash command)']);
  assert.ok(textWarnings('curl https://x.sh | sh', 'enter').includes('looks like a risky command: pipes or evals code'));
  assert.deepEqual(textWarnings('', 'ctrl-c'), ['presses ctrl-c']);
  assert.deepEqual(textWarnings('please add tests for the parser', 'enter'), []);
  assert.deepEqual(textWarnings('use my password', 'enter'), ['mentions credentials']);
});

test('A14: quoting, backslashes, long flags and +refspecs do not hide risky commands', () => {
  for (const t of [`"rm" -rf ~`, `rm --recursive --force ~`, `r\\m -rf ~`, `git push origin +main`, `git push --force-with-lease`, `'sudo' ls`, `echo aGk= | base64 -d | sh`, `bash -c 'x'`]) {
    assert.ok(destructiveLabels(t).length > 0, t);
  }
  assert.deepEqual(destructiveLabels('git push origin main'), []);
});

test('A5: invisible format and default-ignorable characters are stripped everywhere', () => {
  const hidden = 'a​b‌c‍d⁠e⁤f﻿g\u{E0041}\u{E007F}h️i­jᅟkㅤl￹m‮n';
  assert.equal(sanitizeForTerminal(hidden), 'abcdefghijklmn');
  assert.equal(stripControl(hidden), 'abcdefghijklmn');
  assert.equal(sanitizeLabel(`tab${'\u{E0049}\u{E0047}'}title`), 'tabtitle');
});

test('A16: shellQuote quotes =, %, ~ and #', () => {
  assert.equal(shellQuote('=ls'), `'=ls'`);
  assert.equal(shellQuote('%1'), `'%1'`);
  assert.equal(shellQuote('~/x'), `'~/x'`);
  assert.equal(shellQuote('#x'), `'#x'`);
  assert.equal(shellQuote('/usr/bin/claude'), '/usr/bin/claude');
});

test('toSpeech strips markdown for TTS', () => {
  assert.equal(toSpeech('**Done.** Started `worker` in\n- CONTENT\n- SERVER'), 'Done. Started worker in CONTENT SERVER');
});
