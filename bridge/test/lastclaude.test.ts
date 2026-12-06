import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LastClaudeStore, projectSlug } from "../src/server/lastclaude.ts";
import { claudeCommand } from "../src/accounts.ts";

const A = "11111111-2222-3333-4444-555555555555";
const B = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const C = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lastclaude-")));
  const cfg = path.join(dir, "cfg");
  const cwd = path.join(dir, "proj.one");
  fs.mkdirSync(path.join(cwd, "sub"), { recursive: true });
  fs.mkdirSync(path.join(cfg, "projects", projectSlug(cwd)), { recursive: true });
  for (const id of [A, B]) fs.writeFileSync(path.join(cfg, "projects", projectSlug(cwd), `${id}.jsonl`), "{}\n");
  return { file: path.join(dir, "last.json"), cfg, cwd };
}

test("each pane resumes its own conversation, not the folder's newest", () => {
  const { file, cfg, cwd } = setup();
  const s = new LastClaudeStore(file);
  s.note("paneA", A, cwd);
  s.note("paneB", B, cwd); // newer, same folder: what --continue would have picked
  assert.deepEqual(s.resumable("paneA", cfg), { id: A, cwd });
  assert.deepEqual(s.resumable("paneB", cfg), { id: B, cwd });
});

test("a cd inside the conversation keeps the folder it started in", () => {
  const { file, cfg, cwd } = setup();
  const s = new LastClaudeStore(file);
  s.note("paneA", A, cwd);
  s.note("paneA", A, path.join(cwd, "sub"));
  assert.deepEqual(s.resumable("paneA", cfg), { id: A, cwd });
});

test("survives a restart, refuses other accounts, unknown panes and junk ids, 0600", () => {
  const { file, cfg, cwd } = setup();
  new LastClaudeStore(file).note("paneA", A, cwd);
  const s = new LastClaudeStore(file);
  assert.deepEqual(s.resumable("paneA", cfg), { id: A, cwd });
  assert.equal(s.resumable("paneA", path.join(cfg, "nope")), null);
  assert.equal(s.resumable("paneZ", cfg), null);
  s.note("paneA", "$(rm -rf ~)", cwd);
  assert.deepEqual(s.resumable("paneA", cfg), { id: A, cwd });
  assert.equal((fs.statSync(file).mode & 0o777), 0o600);
});

test("after /clear the new chat wins, or the previous one while the new has no transcript", () => {
  const { file, cfg, cwd } = setup();
  const s = new LastClaudeStore(file);
  s.note("paneA", A, cwd);
  s.note("paneA", C, cwd); // no transcript yet
  assert.deepEqual(new LastClaudeStore(file).resumable("paneA", cfg), { id: A, cwd });
  s.note("paneA", B, cwd);
  assert.deepEqual(s.resumable("paneA", cfg), { id: B, cwd });
});

test("claudeCommand: --resume <id> only for a UUID, cd back only to a safe folder", () => {
  const main = { id: "main", label: "Main", dir: null };
  assert.equal(claudeCommand(main, { resume: true, resumeId: A }), `claude --resume ${A} --permission-mode default`);
  assert.equal(claudeCommand(main, { resume: true, resumeId: A, resumeCwd: "/Users/x/code/app" }), `cd '/Users/x/code/app' && claude --resume ${A} --permission-mode default`);
  assert.equal(claudeCommand(main, { resume: true, resumeId: A, resumeCwd: "/tmp/x'; rm -rf ~; '" }), "claude --continue --permission-mode default");
  assert.equal(claudeCommand(main, { resume: true, resumeId: null }), "claude --continue --permission-mode default");
  assert.equal(claudeCommand(main, { resume: true, resumeId: "x; rm" }), "claude --continue --permission-mode default");
  assert.equal(claudeCommand(main, { resume: false, resumeId: A }), "claude --permission-mode default");
});
