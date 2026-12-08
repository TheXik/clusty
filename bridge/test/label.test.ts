import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gitBranch, Labeler, labelLines, labelText, repoRoot, taskFromTitle } from "../src/server/label.ts";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-label-")));

test("task from Claude's session title: glyphs, job suffix and generic names go", () => {
  assert.equal(taskFromTitle("Apple Watch terminal notifications (claude)"), "Apple Watch terminal notifications");
  assert.equal(taskFromTitle("✳ Fix push labels"), "Fix push labels");
  assert.equal(taskFromTitle("⠂ Fix push labels"), "Fix push labels");
  for (const g of ["-zsh", "Chat (-zsh)", "claude", "Claude Code", "~/code/app (zsh)", "/Users/x", "lukas@mac:~/code", "", null]) {
    assert.equal(taskFromTitle(g), null, String(g));
  }
  assert.equal(taskFromTitle("phone-agent (claude)", "phone-agent"), null, "the project itself is no task");
  assert.equal([...taskFromTitle("x".repeat(200))!].length, 60);
});

test("label text drops control, bidi and invisible characters", () => {
  assert.equal(labelText("a\u202eb\u0007c\u200bd\n e", 50), "a b c d e");
  assert.equal(labelText("abcdefghij", 5), "abcd…");
});

test("project and branch from the repo root, worktrees and detached heads", () => {
  const repo = path.join(dir, "my-app");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src", "deep"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/push-labels\n");
  assert.equal(repoRoot(path.join(repo, "src", "deep")), repo);
  assert.equal(gitBranch(repo), "feat/push-labels");

  const wt = path.join(dir, "wt");
  const wtGit = path.join(repo, ".git", "worktrees", "wt");
  fs.mkdirSync(wt);
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
  fs.writeFileSync(path.join(wtGit, "HEAD"), "0123456789abcdef0123456789abcdef01234567\n");
  assert.equal(gitBranch(wt), "0123456");

  const lb = new Labeler(Date.now, dir);
  assert.deepEqual(lb.label({ title: "Fix login (claude)", cwd: path.join(repo, "src") }), { task: "Fix login", project: "my-app", branch: "feat/push-labels" });
  assert.deepEqual(lb.label({ title: "-zsh", cwd: dir }), { task: null, project: "~", branch: null });
  assert.deepEqual(lb.label({ title: "claude", cwd: null }, "Tab title task"), { task: "Tab title task", project: null, branch: null });
  assert.equal(lb.label({ title: "x (claude)", cwd: repo, name: "Billing API" }).project, "Billing API", "the user's pane name wins");
});

test("label lines: task first, project and branch below, nothing known gives null", () => {
  assert.deepEqual(labelLines({ task: "Fix login", project: "my-app", branch: "main" }), { title: "Fix login", subtitle: "my-app · main" });
  assert.deepEqual(labelLines({ task: null, project: "my-app", branch: "main" }), { title: "my-app", subtitle: "main" });
  assert.deepEqual(labelLines({ task: null, project: "my-app", branch: null }), { title: "my-app", subtitle: "" });
  assert.equal(labelLines({ task: null, project: null, branch: "main" }), null);
});
