// Claude accounts and usage (ROUND3). Temp homes only: never the real ~/.claude, ~/.claude.json or ~/.pajama.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  addAccount, claudeCommand, claudeJsonFor, installStatusLine, isAccountId, isSafeDir, labelAccount, listAccounts, removeAccount,
  resolveAccount, settingsFor, STATUSLINE_SCRIPT, statusLineCommand,
} from "../src/accounts.ts";
import { autoTrust } from "../src/server/trust.ts";
import { readUsage, UsageWatcher } from "../src/usage/usage.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-accounts-")));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
let n = 0;
function fresh(): { home: string; root: string } {
  const d = path.join(tmp, `case${n++}`);
  fs.mkdirSync(d);
  return { home: path.join(d, "pajama"), root: path.join(d, "claude-accounts") };
}
const code = (e: unknown) => (e as { code?: string }).code;
const mode = (f: string) => fs.statSync(f).mode & 0o777;

test("account ids: lowercase, digits, dashes, max 32. Hostile ids never pass", () => {
  for (const ok of ["work", "max-2", "a", "0", "x".repeat(32)]) assert.ok(isAccountId(ok), ok);
  for (const bad of ["", "Work", "-x", "../x", "a/b", "a b", "a'b", "a;rm", "x".repeat(33), "é", "a\n", 7, null]) assert.ok(!isAccountId(bad), String(bad));
});

test("safe dirs: absolute, canonical, nothing a shell or the Keychain key would read differently", () => {
  assert.ok(isSafeDir("/Users/x/.claude-accounts/work"));
  for (const bad of ["rel/dir", "/a/../b", "/a/b/", "/a/'b", "/a/\"b", "/a/$HOME", "/a/`id`", "/a/b\\c", "/a/\nb", "/a/\u0007", "/a/\u202eb", "/"]) {
    assert.ok(!isSafeDir(bad), JSON.stringify(bad));
  }
});

test("add, list, remove: 0700 folder, 0600 registry, status line set, remove keeps the folder", () => {
  const o = fresh();
  assert.deepEqual(listAccounts(o).map((a) => a.id), ["main"]);
  const { account: a, next } = addAccount("work", "Work (Max)", o);
  assert.equal(a.dir, path.join(fs.realpathSync(o.root), "work"));
  assert.equal(mode(a.dir!), 0o700);
  assert.equal(mode(path.join(o.home, "accounts.json")), 0o600);
  // The shared format the Mac island reads: {accounts: [{id, label, dir, createdAt}]}.
  const stored = JSON.parse(fs.readFileSync(path.join(o.home, "accounts.json"), "utf8"));
  assert.deepEqual(Object.keys(stored), ["accounts"]);
  assert.deepEqual({ ...stored.accounts[0], createdAt: "x" }, { id: "work", label: "Work (Max)", dir: a.dir, createdAt: "x" });
  assert.equal(next, `CLAUDE_CONFIG_DIR='${a.dir}' claude`);
  const settings = JSON.parse(fs.readFileSync(path.join(a.dir!, "settings.json"), "utf8"));
  assert.deepEqual(settings, { statusLine: { type: "command", command: statusLineCommand("work"), padding: 0 } });
  assert.deepEqual(listAccounts(o).map((x) => [x.id, x.label]), [["main", "Main"], ["work", "Work (Max)"]]);
  assert.throws(() => addAccount("work", undefined, o), (e) => code(e) === "E_ACCOUNT_EXISTS");
  assert.throws(() => addAccount("main", undefined, o), (e) => code(e) === "E_BAD_ACCOUNT_ID");
  assert.throws(() => addAccount("../evil", undefined, o), (e) => code(e) === "E_BAD_ACCOUNT_ID");
  assert.equal(removeAccount("work", o)?.id, "work");
  assert.ok(fs.statSync(a.dir!).isDirectory(), "the folder (and its login) stay");
  assert.deepEqual(listAccounts(o).map((x) => x.id), ["main"]);
  assert.equal(removeAccount("work", o), null);
  // Re-adding the kept folder works and keeps the same canonical path (same Keychain item).
  assert.equal(addAccount("work", undefined, o).account.dir, a.dir);
});

test("resolve: main has no env var, unknown or hostile ids are E_UNKNOWN_ACCOUNT, a swapped folder is refused", () => {
  const o = fresh();
  assert.deepEqual(resolveAccount(undefined, o), { id: "main", label: "Main", dir: null });
  assert.equal(resolveAccount("main", o).dir, null);
  for (const bad of ["nope", "../../etc", "/etc", "a'b", 5]) assert.throws(() => resolveAccount(bad, o), (e) => code(e) === "E_UNKNOWN_ACCOUNT", String(bad));
  const { account: a } = addAccount("swap", undefined, o);
  assert.equal(resolveAccount("swap", o).dir, a.dir);
  // The folder replaced by a symlink to somewhere else after registration.
  fs.renameSync(a.dir!, a.dir + ".old");
  fs.symlinkSync(path.join(tmp), a.dir!);
  assert.throws(() => resolveAccount("swap", o), (e) => code(e) === "E_ACCOUNT_DIR");
  fs.unlinkSync(a.dir!);
  assert.throws(() => resolveAccount("swap", o), (e) => code(e) === "E_ACCOUNT_DIR");
});

test("a hand-edited registry (bare array, configDir): a quote, control character, relative path or duplicate is dropped, main keeps only its label", () => {
  const o = fresh();
  fs.mkdirSync(o.home, { recursive: true });
  const ok = path.join(tmp, "okdir");
  fs.mkdirSync(ok, { mode: 0o700 });
  fs.writeFileSync(path.join(o.home, "accounts.json"), JSON.stringify([
    { id: "q", label: "x", configDir: "/tmp/a'; rm -rf ~; '" },
    { id: "c", label: "x", configDir: "/tmp/a\nclaude" },
    { id: "r", label: "x", configDir: "relative/dir" },
    { id: "main", label: "fake main", configDir: ok },
    { id: "Bad", label: "x", configDir: ok },
    { id: "good", label: "Good\u202e<b>", configDir: ok },
    { id: "good", label: "dup", configDir: ok },
    "junk",
    ]));
  const list = listAccounts(o);
  assert.deepEqual(list.map((a) => [a.id, a.label, a.dir]), [["main", "fake main", null], ["good", "Goodb", ok]]);
  assert.equal(resolveAccount("main", o).dir, null, "a main entry never gets a folder");
  assert.throws(() => resolveAccount("q", o), (e) => code(e) === "E_UNKNOWN_ACCOUNT");
});

test("typed command and trust file per account", () => {
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }), "claude --permission-mode default");
  assert.equal(claudeCommand({ id: "w", label: "W", dir: "/Users/x/.claude-accounts/w" }), "CLAUDE_CONFIG_DIR='/Users/x/.claude-accounts/w' claude --permission-mode default");
  assert.throws(() => claudeCommand({ id: "w", label: "W", dir: "/x/'y" }), (e) => code(e) === "E_ACCOUNT_DIR");
  // ROUND4 resume: `claude --continue`, same prefix, and an unsafe folder still refuses.
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { resume: true }), "claude --continue --permission-mode default");
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { resume: false }), "claude --permission-mode default");
  assert.equal(claudeCommand({ id: "w", label: "W", dir: "/Users/x/.claude-accounts/w" }, { resume: true }), "CLAUDE_CONFIG_DIR='/Users/x/.claude-accounts/w' claude --continue --permission-mode default");
  assert.throws(() => claudeCommand({ id: "w", label: "W", dir: "/x/'y" }, { resume: true }), (e) => code(e) === "E_ACCOUNT_DIR");
  // config.json claude.permissionMode: the listed modes go through, anything else is "default".
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { permissionMode: "auto" }), "claude --permission-mode auto");
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { resume: true, permissionMode: "plan" }), "claude --continue --permission-mode plan");
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { permissionMode: "acceptEdits" }), "claude --permission-mode acceptEdits");
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { permissionMode: "bypassPermissions" as never }), "claude --permission-mode default");
  assert.equal(claudeCommand({ id: "main", label: "Main", dir: null }, { permissionMode: "auto; rm -rf ~" as never }), "claude --permission-mode default");
  assert.equal(claudeJsonFor({ id: "main", label: "Main", dir: null }, "/home/u"), "/home/u/.claude.json");
  assert.equal(claudeJsonFor({ id: "w", label: "W", dir: "/d/w" }, "/home/u"), "/d/w/.claude.json");
  assert.equal(settingsFor({ id: "main", label: "Main", dir: null }, "/home/u"), "/home/u/.claude/settings.json");
});

test("auto-trust for an account goes into the account's own .claude.json, never the main one", () => {
  const o = fresh();
  const home = path.dirname(o.home);
  const codeRoot = path.join(home, "code");
  fs.mkdirSync(path.join(codeRoot, "work", "repo", ".git"), { recursive: true });
  fs.writeFileSync(path.join(codeRoot, "work", "repo", ".git", "config"), '[remote "origin"]\n\turl = git@github.com:TheXik/repo.git\n');
  const mainJson = path.join(home, ".claude.json");
  fs.writeFileSync(mainJson, JSON.stringify({ projects: {} }));
  const { account: a } = addAccount("work", undefined, o);
  fs.writeFileSync(claudeJsonFor(a), JSON.stringify({ projects: {}, other: 1 }));
  const r = autoTrust(path.join(codeRoot, "work", "repo"), { roots: [codeRoot], claudeJson: claudeJsonFor(a, home), owners: ["TheXik"] });
  assert.equal(r.trusted, true);
  const acc = JSON.parse(fs.readFileSync(claudeJsonFor(a), "utf8"));
  assert.equal(acc.projects[path.join(codeRoot, "work", "repo")].hasTrustDialogAccepted, true);
  assert.equal(acc.other, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(mainJson, "utf8")), { projects: {} }, "main ~/.claude.json untouched");
  // A fresh account before its first run has no .claude.json: no trust, Claude's own prompt shows.
  const { account: b } = addAccount("fresh", undefined, o);
  const r2 = autoTrust(path.join(codeRoot, "work", "repo"), { roots: [codeRoot], claudeJson: claudeJsonFor(b, home), owners: ["TheXik"] });
  assert.equal(r2.trusted, false);
  assert.ok(!fs.existsSync(claudeJsonFor(b)));
});

test("installStatusLine: only the statusLine key, backup first, keeps indent and order, refuses an existing one", () => {
  const d = path.join(tmp, "settings-case");
  fs.mkdirSync(d);
  const file = path.join(d, "settings.json");
  const original = '{\n    "model": "opus",\n    "hooks": {\n        "Stop": []\n    },\n    "theme": "dark"\n}\n';
  fs.writeFileSync(file, original, { mode: 0o644 });
  const r = installStatusLine(file, "'/n' '/s' main", { backup: true, now: new Date("2026-11-19T18:00:00Z") });
  assert.equal(r.changed, true);
  assert.equal(r.backup, file + ".pajama-backup-20261119T180000");
  assert.equal(fs.readFileSync(r.backup!, "utf8"), original);
  const text = fs.readFileSync(file, "utf8");
  const cfg = JSON.parse(text);
  assert.deepEqual(Object.keys(cfg), ["model", "hooks", "theme", "statusLine"]);
  assert.deepEqual({ ...cfg, statusLine: undefined }, { ...JSON.parse(original), statusLine: undefined });
  assert.ok(text.startsWith('{\n    "model"'), "4-space indent kept");
  assert.equal(mode(file), 0o644, "mode kept");
  // Same command again: nothing changes, no second backup.
  assert.equal(installStatusLine(file, "'/n' '/s' main", { backup: true }).changed, false);
  assert.equal(fs.readdirSync(d).filter((f) => f.includes("backup")).length, 1);
  // A different statusLine is never replaced.
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => installStatusLine(file, "'/other' main", { backup: true }), (e) => code(e) === "E_STATUSLINE_EXISTS");
  assert.equal(fs.readFileSync(file, "utf8"), before);
  // Not JSON: untouched.
  const bad = path.join(d, "bad.json");
  fs.writeFileSync(bad, "{ nope");
  assert.throws(() => installStatusLine(bad, "x"), (e) => code(e) === "E_SETTINGS");
  assert.equal(fs.readFileSync(bad, "utf8"), "{ nope");
  // A symlinked settings.json (dotfiles) is edited at its target, the link stays.
  const real = path.join(d, "dotfiles-settings.json");
  fs.writeFileSync(real, '{"a":1}');
  const link = path.join(d, "linked.json");
  fs.symlinkSync(real, link);
  installStatusLine(link, "cmd");
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(real, "utf8")).statusLine.command, "cmd");
});

test("status line script: keeps only rate limits, model id and ts, prints one short line, 0600", () => {
  const home = path.join(tmp, "sl-home");
  const run = (id: string, input: unknown) => spawnSync(process.execPath, [STATUSLINE_SCRIPT, id], {
    input: typeof input === "string" ? input : JSON.stringify(input), env: { ...process.env, PAJAMA_HOME: home, TZ: "UTC" }, encoding: "utf8",
  });
  const resets = Date.UTC(2026, 10, 19, 14, 10) / 1000;
  const t0 = Date.now();
  const r = run("work", {
    session_id: "secret-session", transcript_path: "/Users/x/.claude/projects/p/t.jsonl", cwd: "/Users/x/code/secret",
    workspace: { current_dir: "/Users/x/code/secret" }, cost: { total_cost_usd: 1.23 }, version: "2.1.328",
    model: { id: "claude-opus-5-5", display_name: "Opus" },
    rate_limits: { five_hour: { used_percentage: 42.4, resets_at: resets, extra: "drop me" }, seven_day: { used_percentage: 18, resets_at: resets + 86400 * 3 }, other: {} },
  });
  const ms = Date.now() - t0;
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "work · 5h 42% · resets 14:10 · 7d 18%\n");
  const file = path.join(home, "usage", "work.json");
  assert.equal(mode(file), 0o600);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(saved).sort(), ["model", "rate_limits", "ts"]);
  assert.deepEqual(saved.rate_limits, { five_hour: { used_percentage: 42.4, resets_at: resets }, seven_day: { used_percentage: 18, resets_at: resets + 86400 * 3 } });
  assert.equal(saved.model, "claude-opus-5-5");
  const text = fs.readFileSync(file, "utf8");
  for (const leak of ["secret", "transcript", "cost", "2.1.328", "Opus"]) assert.ok(!text.includes(leak), `no ${leak} kept`);
  assert.ok(ms < 2000, `fast enough (${ms} ms)`);
  // No rate limits yet (API key, first turn): the line still prints, the last real numbers stay.
  const r2 = run("work", { model: { id: "x" } });
  assert.equal(r2.stdout, "work\n");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), saved);
  // Junk stdin and a bad id never write and never fail the session.
  assert.equal(run("work", "not json").status, 0);
  assert.equal(run("../x", { rate_limits: { five_hour: { used_percentage: 1 } } }).stdout, "pajama: bad account id\n");
  assert.deepEqual(fs.readdirSync(path.join(home, "usage")), ["work.json"], "no temp files left, nothing outside the id");
});

test("readUsage: wire shape in ms, malformed files give an entry without numbers", () => {
  const home = path.join(tmp, "ru-home");
  fs.mkdirSync(path.join(home, "usage"), { recursive: true });
  fs.writeFileSync(path.join(home, "usage", "main.json"), JSON.stringify({ rate_limits: { five_hour: { used_percentage: 42.44, resets_at: 1_800_000_000 } }, ts: 1_799_990_000_000 }));
  fs.writeFileSync(path.join(home, "usage", "work.json"), "{bad");
  fs.writeFileSync(path.join(home, "usage", "big.json"), JSON.stringify({ rate_limits: { five_hour: { used_percentage: "50" }, seven_day: { used_percentage: -3 } } }));
  const accts = [{ id: "main", label: "Main", dir: null }, { id: "work", label: "Work", dir: "/x" }, { id: "big", label: "Big", dir: "/y" }, { id: "none", label: "None", dir: "/z" }];
  assert.deepEqual(readUsage(accts, home), [
    { id: "main", label: "Main", fiveHour: { pct: 42.4, resetsAt: 1_800_000_000_000 }, updatedAt: 1_799_990_000_000 },
    { id: "work", label: "Work" },
    { id: "big", label: "Big" },
    { id: "none", label: "None" },
  ]);
});

test("usage push: the watcher fires once per change, debounced, and not for an unchanged file", async () => {
  const o = fresh();
  const seen: unknown[] = [];
  const w = new UsageWatcher((u) => seen.push(u), { ...o, debounceMs: 50 });
  w.start();
  await new Promise((r) => setTimeout(r, 150)); // macOS FSEvents arms a moment after fs.watch
  try {
    const file = path.join(o.home, "usage", "main.json");
    const write = (pct: number) => {
      const t = file + ".tmp";
      fs.writeFileSync(t, JSON.stringify({ rate_limits: { five_hour: { used_percentage: pct, resets_at: 1_800_000_000 } }, ts: 1 }));
      fs.renameSync(t, file);
    };
    write(10); write(11); write(12);
    const end = Date.now() + 5000;
    while (!seen.length && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seen.length, 1, "three writes, one push");
    assert.equal((seen[0] as { fiveHour?: { pct: number } }[])[0].fiveHour?.pct, 12);
    w.poll();
    assert.equal(seen.length, 1, "unchanged: no push");
    addAccount("work", undefined, o);
    w.poll();
    assert.equal(seen.length, 2, "a new account is a change");
  } finally {
    w.stop();
  }
});

test("CLI `usage install` on a temp HOME: backs up, adds only statusLine, refuses a second different one", () => {
  const home = path.join(tmp, "cli-home");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  const env = { ...process.env, HOME: home, PAJAMA_HOME: path.join(home, ".pajama") };
  // Guard: the CLI must see the temp home, or this test would touch the real ~/.claude.
  const seenHome = execFileSync(process.execPath, ["-e", "process.stdout.write(require('os').homedir())"], { env, encoding: "utf8" });
  assert.equal(seenHome, home);
  const settings = path.join(home, ".claude", "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ model: "opus" }, null, 2) + "\n");
  const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "usage", "install"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const cfg = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(cfg.model, "opus");
  assert.match(cfg.statusLine.command, /statusline\.mjs' main$/);
  assert.equal(fs.readdirSync(path.join(home, ".claude")).filter((f) => f.startsWith("settings.json.pajama-backup-")).length, 1);
  fs.writeFileSync(settings, JSON.stringify({ statusLine: { type: "command", command: "mine" } }));
  const r2 = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, "usage", "install"], { env, encoding: "utf8" });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /already has a statusLine/);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).statusLine.command, "mine");
});

test("account label: works for main (stored as {id: main, dir: null}) and registered ids, main defaults to Main", () => {
  const o = fresh();
  assert.equal(listAccounts(o)[0].label, "Main");
  assert.equal(labelAccount("main", "personal", o).label, "personal");
  assert.deepEqual(listAccounts(o)[0], { id: "main", label: "personal", dir: null });
  const stored = JSON.parse(fs.readFileSync(path.join(o.home, "accounts.json"), "utf8")).accounts;
  assert.deepEqual({ ...stored[0], createdAt: "x" }, { id: "main", label: "personal", dir: null, createdAt: "x" });
  addAccount("work", undefined, o);
  assert.equal(labelAccount("work", "Work Max", o).label, "Work Max");
  assert.deepEqual(listAccounts(o).map((a) => a.label), ["personal", "Work Max"]);
  assert.throws(() => labelAccount("nope", "x", o), (e) => code(e) === "E_UNKNOWN_ACCOUNT");
  assert.throws(() => labelAccount("work", "\u202e<>", o), (e) => code(e) === "E_BAD_LABEL");
  assert.equal(removeAccount("main", o), null, "main is never removed");
  assert.equal(listAccounts(o)[0].label, "personal");
});
