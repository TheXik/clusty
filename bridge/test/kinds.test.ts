import assert from "node:assert/strict";
import test from "node:test";
import type { Tree } from "../src/iterm2/client.ts";
import { claudeStartRefusal, DEFAULT_GROUP_COLOR, isShellJob, SessionKinds } from "../src/server/kinds.ts";
import { peerText } from "../src/log.ts";

const tree = (sessions: { id: string; job: string | null; status?: string }[]): Tree => ({
  groups: [],
  tabs: [{
    id: "1", title: "t", groupId: null, windowId: "w", index: 0,
    sessions: sessions.map((s) => ({ id: s.id, title: "s", cwd: null, job: s.job, cols: 80, rows: 24, claude: s.status ? { status: s.status as any } : null })),
  }],
});
const flush = () => new Promise((r) => setImmediate(r));

test("shell and other kinds, stale claude status on a shell is dropped", () => {
  const k = new SessionKinds(async () => true, () => {});
  const t = k.annotate(tree([{ id: "a", job: "-zsh", status: "waiting" }, { id: "b", job: "vim", status: "done" }, { id: "c", job: null }]));
  assert.deepEqual(t.tabs[0].sessions.map((s) => [s.kind, s.claude]), [["shell", null], ["other", null], ["other", null]]);
  assert.ok(isShellJob("bash") && isShellJob("-zsh") && isShellJob("/bin/zsh") && !isShellJob("node") && !isShellJob(null));
});

test("a Claude claim counts only after Provenance verified it, fails closed, re-pushes on change", async () => {
  const verdicts = new Map([["v", true], ["fake", false]]);
  let changes = 0;
  const asked: string[] = [];
  const k = new SessionKinds(async (sid) => { asked.push(sid); if (sid === "err") throw new Error("lsof failed"); return verdicts.get(sid) ?? false; }, () => changes++);
  const input = tree([
    { id: "v", job: "2.1.327", status: "working" },
    { id: "fake", job: "claude", status: "waiting" }, // a process that only sets its title to "claude"
    { id: "err", job: "2.1.327", status: "done" },
  ]);
  const first = k.annotate(input);
  assert.deepEqual(first.tabs[0].sessions.map((s) => [s.kind, s.claude]), [["other", null], ["other", null], ["other", null]], "unverified = not Claude yet");
  await flush();
  assert.ok(changes >= 1, "a new verdict triggers a tree re-push");
  const second = k.annotate(input);
  assert.deepEqual(second.tabs[0].sessions.map((s) => [s.kind, s.claude?.status ?? null]), [["claude", "working"], ["other", null], ["other", null]]);
  assert.deepEqual(asked.sort(), ["err", "fake", "v"]);

  // Claude exits, the job becomes the shell again, the stale "working" status must not show.
  const after = k.annotate(tree([{ id: "v", job: "-zsh", status: "working" }]));
  assert.deepEqual(after.tabs[0].sessions.map((s) => [s.kind, s.claude]), [["shell", null]]);
});

test("the input tree is not mutated (the agent keeps its own view)", async () => {
  const input = tree([{ id: "a", job: "-zsh", status: "waiting" }]);
  new SessionKinds(async () => false, () => {}).annotate(input);
  assert.equal(input.tabs[0].sessions[0].claude?.status, "waiting");
  assert.equal((input.tabs[0].sessions[0] as any).kind, undefined);
});

test("requireClaude: fresh check gates input, fails closed, absent flag never checks", async () => {
  const { claudeTargetOk } = await import("../src/server/kinds.ts");
  let calls = 0;
  const fresh = (ok: boolean | "throw") => async () => { calls++; if (ok === "throw") throw new Error("iTerm2 down"); return ok; };
  assert.equal(await claudeTargetOk(fresh(false), "s", undefined), true, "no flag: plain input");
  assert.equal(await claudeTargetOk(fresh(false), "s", "true"), true, "only a real true opts in");
  assert.equal(calls, 0, "no flag never runs the check");
  assert.equal(await claudeTargetOk(fresh(true), "s", true), true);
  assert.equal(await claudeTargetOk(fresh(false), "s", true), false);
  assert.equal(await claudeTargetOk(fresh("throw"), "s", true), false, "a failed check is a no");
  assert.equal(calls, 3);
});

test("expect: waiting needs status waiting AND a parsed dialog, any disagreement is unknown", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { claudeStateMatches } = await import("../src/server/kinds.ts");
  const { parseDialog } = await import("../src/server/dialog.ts");
  // A dialog screen parseDialog accepts (real capture when present, else the reconstructed one).
  const dir = path.join(import.meta.dirname, "fixtures");
  const dialog = ["claude-bash-dialog.real.txt", "claude-bash-dialog.txt"].map((f) => path.join(dir, f))
    .filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, "utf8")).find((t) => parseDialog(t) !== null);
  assert.ok(dialog, "a dialog fixture that parseDialog accepts");
  const f = (status: string | null | Error, screen = "› ready") => ({
    status: async () => { if (status instanceof Error) throw status; return status; },
    screen: async () => screen,
  });
  for (const st of ["working", "idle", "done"]) assert.deepEqual(await claudeStateMatches(f(st), "idle"), { ok: true, now: "idle" }, st);
  assert.deepEqual(await claudeStateMatches(f("waiting", dialog), "waiting"), { ok: true, now: "waiting" });
  // Status waiting but nothing answerable on screen: unknown, never answered.
  assert.deepEqual(await claudeStateMatches(f("waiting"), "waiting"), { ok: false, now: "unknown" });
  // Dialog on screen while the status is not waiting (stale status or a fake menu): unknown both ways.
  assert.deepEqual(await claudeStateMatches(f("working", dialog), "idle"), { ok: false, now: "unknown" });
  assert.deepEqual(await claudeStateMatches(f("idle", dialog), "waiting"), { ok: false, now: "unknown" });
  const fakeMenu = "Do you want to proceed?\n❯ 1. Yes\n  2. No";
  assert.equal((await claudeStateMatches(f("idle", fakeMenu), "idle")).ok, false, "dialog-like text while idle is not idle");
  // The prompt was answered elsewhere: a "1" meant for it must not land in an idle Claude.
  assert.deepEqual(await claudeStateMatches(f("idle"), "waiting"), { ok: false, now: "idle" });
  // Unreadable or unknown state never matches.
  assert.equal((await claudeStateMatches(f(new Error("iTerm2 down")), "idle")).ok, false);
  assert.equal((await claudeStateMatches(f(null), "idle")).ok, false);
  assert.equal((await claudeStateMatches(f("error"), "idle")).ok, false);
});

test("wire rule: requireClaude needs a valid expect (E_EXPECT_REQUIRED), expect needs requireClaude", async () => {
  const { checkClaudeOpts } = await import("../src/server/kinds.ts");
  assert.equal(checkClaudeOpts(undefined, undefined), null, "plain input");
  assert.equal(checkClaudeOpts(true, "idle"), null);
  assert.equal(checkClaudeOpts(true, "waiting", "a".repeat(64)), null);
  assert.equal(checkClaudeOpts(true, undefined)?.code, "E_EXPECT_REQUIRED");
  assert.equal(checkClaudeOpts(true, "busy")?.code, undefined, "invalid value is a plain error");
  assert.ok(checkClaudeOpts(true, "busy"));
  assert.ok(checkClaudeOpts(undefined, "idle"), "expect without requireClaude");
  assert.ok(checkClaudeOpts("true", "idle"), "only a literal true");
  assert.equal(checkClaudeOpts(false, undefined), null);
});

test("session locks: check+write of one session never interleave, other sessions run in parallel, errors do not jam", async () => {
  const { SessionLocks } = await import("../src/server/kinds.ts");
  const locks = new SessionLocks();
  const log: string[] = [];
  const step = (name: string, ms: number, fail = false) => async () => {
    log.push(`${name}:check`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`${name}:write`);
    if (fail) throw new Error(name);
    return name;
  };
  // "down" then "enter" on one session: enter's check must see the screen after down's write.
  const a = locks.run("s1", step("down", 30));
  const b = locks.run("s1", step("enter", 1));
  const c = locks.run("s2", step("other", 1));
  assert.deepEqual(await Promise.all([a, b, c]), ["down", "enter", "other"]);
  assert.deepEqual(log.filter((l) => !l.startsWith("other")), ["down:check", "down:write", "enter:check", "enter:write"]);
  assert.ok(log.indexOf("other:write") < log.indexOf("down:write"), "another session is not blocked");
  // A failed task does not block the next one, and the lock map empties.
  await assert.rejects(locks.run("s3", step("bad", 1, true)));
  assert.equal(await locks.run("s3", step("good", 1)), "good");
  await new Promise((r) => setImmediate(r));
  assert.equal(locks.size, 0);
});

test("claudeStartRefusal: only a plain shell may get `claude` typed into it", () => {
  for (const sh of ["zsh", "-zsh", "bash", "login", "/bin/zsh", "fish"]) assert.equal(claudeStartRefusal(sh), null, sh);
  assert.equal(claudeStartRefusal("claude")?.code, "E_ALREADY_CLAUDE");
  assert.equal(claudeStartRefusal("2.1.3")?.code, "E_ALREADY_CLAUDE");
  for (const other of ["vim", "node", "python3", "npm", "", null, undefined]) assert.equal(claudeStartRefusal(other)?.code, "E_NOT_SHELL", String(other));
  const tab = { isTabShell: true, inFront: true, sameUser: true };
  assert.equal(claudeStartRefusal("zsh", tab), null);
  assert.equal(claudeStartRefusal("bash", { ...tab, isTabShell: false })?.code, "E_NOT_SHELL", "bash script at read, nested shell");
  assert.equal(claudeStartRefusal("zsh", { ...tab, sameUser: false })?.code, "E_NOT_SHELL", "sudo -s root shell");
  assert.equal(claudeStartRefusal("zsh", null)?.code, "E_NOT_SHELL", "process facts unreadable");
  assert.equal(claudeStartRefusal("claude", tab)?.code, "E_ALREADY_CLAUDE");
  assert.match(claudeStartRefusal("zsh", { ...tab, inFront: false })!.message, /in front of the shell/, "iTerm2 says zsh, the kernel says something else is in front");
});

test("groups never go out with a null color (a tmux session without @pajama_color broke the phone's tree decode)", () => {
  const k = new SessionKinds(async () => false, () => {});
  const input: Tree = {
    groups: [
      { id: "s0", name: "main", color: null, collapsed: false, windowId: "tmux", tabIds: [], parentId: null },
      { id: "s1", name: "work", color: "#7f5af0", collapsed: false, windowId: "tmux", tabIds: [], parentId: null },
    ],
    tabs: [],
  };
  const t = k.annotate(input);
  assert.deepEqual(t.groups.map((g) => g.color), [DEFAULT_GROUP_COLOR, "#7f5af0"]);
  assert.match(DEFAULT_GROUP_COLOR, /^#[0-9a-f]{6}$/);
  assert.equal(input.groups[0].color, null, "the backend's tree is not mutated");
});

test("peerText: a close reason is logged without control, bidi or zero-width characters, clipped", () => {
  assert.equal(peerText(Buffer.from("bye\n\u001b[31mfake\u202e\u200b")), "bye??[31mfake??");
  assert.equal(peerText(undefined), "");
  assert.equal(peerText("x".repeat(500)).length, 123);
});
