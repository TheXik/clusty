// Account detection for any Claude tab (ROUND3 decision 6). Temp homes only, fake ps for the parsing
// cases, one real child process for the macOS ps path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addAccount } from "../src/accounts.ts";
import { AccountDetector, colorOf, configDirOf, hueOf, planOf } from "../src/usage/detect.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-detect-")));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const uid = process.getuid!();

test("plan and color from oauthAccount metadata", () => {
  assert.equal(planOf({ organizationType: "claude_max", organizationRateLimitTier: "default_claude_max_5x", userRateLimitTier: null }), "Max 5x");
  assert.equal(planOf({ userRateLimitTier: "default_claude_max_20x" }), "Max 20x");
  assert.equal(planOf({ organizationType: "claude_pro" }), "Pro");
  assert.equal(planOf({ organizationType: "something_new" }), null);
  // Same vectors as the Mac island's FNV-1a hue with HSB(h, 0.62, 0.92), computed independently.
  assert.equal(Math.round(hueOf("uuid-main") * 360), 144);
  assert.equal(colorOf("uuid-main"), "#59eb93");
  assert.equal(colorOf("main"), "#59ebe1");
  assert.equal(colorOf("6f1c2a52-0000-4000-8000-000000000001"), "#93eb59");
});

test("configDirOf (macOS ps): own user only, the env value, last one wins, unset is empty", async () => {
  const fake = (uidOut: string, line: string) => async (_f: string, args: string[]) => (args.includes("uid=") ? uidOut : line);
  const o = { platform: "darwin" as const, uid };
  assert.equal(await configDirOf(42, { ...o, exec: fake(` ${uid}\n`, "claude --x TERM=xterm CLAUDE_CONFIG_DIR=/Users/u/.claude-accounts/work HOME=/Users/u\n") }), "/Users/u/.claude-accounts/work");
  assert.equal(await configDirOf(42, { ...o, exec: fake(` ${uid}\n`, "claude TERM=xterm HOME=/Users/u\n") }), "");
  assert.equal(await configDirOf(42, { ...o, exec: fake(` ${uid}\n`, "claude CLAUDE_CONFIG_DIR=/arg PATH=/bin CLAUDE_CONFIG_DIR=/env\n") }), "/env");
  assert.equal(await configDirOf(42, { ...o, exec: fake(` ${uid + 1}\n`, "claude CLAUDE_CONFIG_DIR=/x\n") }), null, "another user's process");
  assert.equal(await configDirOf(42, { ...o, exec: async () => { throw new Error("no such pid"); } }), null);
});

test("configDirOf on this machine reads a real child's environment", { skip: process.platform !== "darwin" && process.platform !== "linux" && "no ps" }, async (t) => {
  const dir = path.join(tmp, "realenv");
  // Not /bin/sleep: macOS hides the environment of Apple platform binaries (Claude is not one).
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, stdio: "ignore" });
  const plain = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "CLAUDE_CONFIG_DIR")), stdio: "ignore" });
  t.after(() => { child.kill(); plain.kill(); });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await configDirOf(child.pid!), dir);
  assert.equal(await configDirOf(plain.pid!), "");
  assert.equal(await configDirOf(1), null, "launchd/init is not ours");
});

function setup() {
  const base = fs.mkdtempSync(path.join(tmp, "case-"));
  const userHome = path.join(base, "home");
  const o = { home: path.join(base, "pajama"), root: path.join(base, "accounts") };
  fs.mkdirSync(path.join(userHome, ".claude"), { recursive: true });
  const oauth = (email: string, uuid: string, extra: Record<string, unknown> = {}) => ({ oauthAccount: { emailAddress: email, accountUuid: uuid, organizationName: "Org", organizationType: "claude_max", organizationRateLimitTier: "default_claude_max_5x", ...extra }, projects: {} });
  fs.writeFileSync(path.join(userHome, ".claude.json"), JSON.stringify(oauth("main@example.com", "uuid-main")));
  // Never read: the detector must not need credentials.
  fs.writeFileSync(path.join(userHome, ".claude", ".credentials.json"), "SECRET", { mode: 0 });
  return { base, userHome, o, oauth };
}

test("detect: registry account, default ~/.claude, an unregistered folder, a folder not logged in", async () => {
  const { base, userHome, o, oauth } = setup();
  const { account: work } = addAccount("work", "Work", o);
  fs.writeFileSync(path.join(work.dir!, ".claude.json"), JSON.stringify(oauth("w@corp.example", "uuid-work", { organizationType: "claude_pro", organizationRateLimitTier: null })));
  const other = path.join(base, "elsewhere");
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, ".claude.json"), JSON.stringify(oauth("x@example.com", "uuid-x")));
  const empty = path.join(base, "fresh");
  fs.mkdirSync(empty);
  const env: Record<number, string> = { 1: "", 2: work.dir!, 3: other, 4: empty, 5: "relative/dir" };
  const exec = async (_f: string, args: string[]) => (args.includes("uid=") ? `${uid}\n` : `claude ${env[Number(args[args.length - 1])] ? `CLAUDE_CONFIG_DIR=${env[Number(args[args.length - 1])]}` : ""}\n`);
  const d = new AccountDetector(() => null, () => {}, { ...o, exec, platform: "darwin", uid, userHome });
  assert.deepEqual(await d.detect(1), { id: "main", label: "Main", plan: "Max 5x", color: colorOf("uuid-main"), email: "main@example.com", organizationName: "Org" });
  assert.deepEqual(await d.detect(2), { id: "work", label: "Work", plan: "Pro", color: colorOf("uuid-work"), email: "w@corp.example", organizationName: "Org" });
  assert.deepEqual(await d.detect(3), { id: null, label: "Other account", plan: "Max 5x", color: colorOf("uuid-x"), email: "x@example.com", organizationName: "Org" });
  assert.deepEqual(await d.detect(4), { id: null, label: "Other account", plan: null, color: colorOf(empty), email: null, organizationName: null });
  assert.equal(await d.detect(5), null, "a relative CLAUDE_CONFIG_DIR is unknown, never guessed");
});

test("the tree view has no email, refresh pushes once per change and re-checks after maxAge", async () => {
  const { userHome, o } = setup();
  let now = 1_000_000;
  let pid: number | null = 7;
  let changes = 0;
  const exec = async (_f: string, args: string[]) => (args.includes("uid=") ? `${uid}\n` : "claude\n");
  const d = new AccountDetector(() => pid, () => changes++, { ...o, exec, platform: "darwin", uid, userHome, now: () => now, maxAgeMs: 30_000 });
  d.refresh(["s1"]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(changes, 1);
  const v = d.get("s1");
  assert.deepEqual(Object.keys(v!).sort(), ["color", "id", "label", "plan"]);
  assert.ok(!JSON.stringify(v).includes("@"), "no email in the tree");
  d.refresh(["s1"]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(changes, 1, "same pid, fresh result: no work, no push");
  now += 31_000;
  d.refresh(["s1"]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(changes, 1, "re-checked after maxAge, unchanged: no push");
  // /login as another account in the running Claude: the file changes, the next check pushes.
  fs.writeFileSync(path.join(userHome, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "b@example.com", accountUuid: "uuid-b", organizationType: "claude_pro" } }));
  now += 31_000;
  d.refresh(["s1"]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(changes, 2);
  assert.equal(d.get("s1")?.plan, "Pro");
  assert.equal((await d.details("s1"))?.email, "b@example.com", "the email only through details");
  d.refresh([]);
  assert.equal(d.get("s1"), null, "a session that stopped running Claude is forgotten");
  pid = null;
  d.refresh(["s2"]);
  assert.equal(d.get("s2"), null, "no verified pid, nothing detected");
});
