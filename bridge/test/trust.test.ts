import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { autoTrust, insideRoot } from "../src/server/trust.ts";

// Throwaway home: <tmp>/code is the root, <tmp>/.claude.json the config. Never the real ones.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-trust-")));
const code = path.join(home, "code");
const cj = path.join(home, ".claude.json");
fs.mkdirSync(path.join(code, "proj", "sub"), { recursive: true });
fs.mkdirSync(path.join(code, "proj", ".git"));
const OWN_CONFIG = '[remote "origin"]\n\turl = git@github.com:TheXik/x.git\n';
fs.writeFileSync(path.join(code, "proj", ".git", "config"), OWN_CONFIG); // his own remote
fs.mkdirSync(path.join(code, "work", "lib", "src"), { recursive: true });
fs.writeFileSync(path.join(code, "work", "lib", ".git"), "gitdir: elsewhere\n"); // worktree style .git file
// Excluded folders: real repos inside, so only the exclusion refuses them.
for (const d of ["oss", "archive", "ossfoo"]) {
  fs.mkdirSync(path.join(code, d, "repo", "src"), { recursive: true });
  fs.mkdirSync(path.join(code, d, "repo", ".git"));
  fs.writeFileSync(path.join(code, d, "repo", ".git", "config"), OWN_CONFIG);
}
fs.symlinkSync(path.join(code, "oss", "repo"), path.join(code, "proj", "vendored")); // symlink into oss from a trusted repo
fs.mkdirSync(path.join(home, "code-evil"));
fs.mkdirSync(path.join(home, "outside"));
fs.symlinkSync(path.join(home, "outside"), path.join(code, "escape"));
fs.symlinkSync(path.join(code, "proj"), path.join(home, "outside", "into-code"));
fs.symlinkSync(path.join(code, "oss", "repo"), path.join(home, "outside", "into-oss"));
// A typical setup, set explicitly: one root, oss and archive excluded, owner TheXik.
const EXCL = ["oss", "archive"];
const opts = { roots: [code], claudeJson: cj, excluded: EXCL, owners: ["TheXik"] };

function seed(extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(cj, JSON.stringify({ numStartups: 7, oauthAccount: { x: 1 }, projects: { "/other": { allowedTools: ["a"] } }, ...extra }, null, 2), { mode: 0o644 });
  fs.chmodSync(cj, 0o644);
}
const read = () => JSON.parse(fs.readFileSync(cj, "utf8"));

test("insideRoot: by segment after realpath, root itself and escapes refused", () => {
  assert.equal(insideRoot(path.join(code, "proj"), code).ok, true);
  assert.equal(insideRoot(path.join(code, "proj", "sub"), code).ok, true);
  assert.deepEqual(insideRoot(code, code), { ok: false, real: code, reason: "cwd is the code root itself" });
  assert.equal(insideRoot(path.join(home, "code-evil"), code).ok, false, "~/code-evil shares the string prefix only");
  assert.equal(insideRoot(path.join(code, "proj", "..", "..", "outside"), code).ok, false, ".. traversal");
  const esc = insideRoot(path.join(code, "escape"), code);
  assert.equal(esc.ok, false, "symlink inside ~/code pointing out");
  assert.equal(esc.real, path.join(home, "outside"));
  const inn = insideRoot(path.join(home, "outside", "into-code"), code);
  assert.deepEqual(inn, { ok: true, real: path.join(code, "proj") }, "symlink from outside into ~/code resolves to the real folder");
  assert.equal(insideRoot(path.join(code, "nope"), code).ok, false, "missing folder");
  assert.deepEqual(insideRoot(path.join(code, "work"), code), { ok: false, real: path.join(code, "work"), reason: "cwd is not inside a git repo under the code root" }, "category folder");
  assert.equal(insideRoot(path.join(code, "work", "lib"), code).ok, true, "repo with a .git file");
  assert.equal(insideRoot(path.join(code, "work", "lib", "src"), code).ok, true, "subfolder of a repo");
  fs.mkdirSync(path.join(code, ".git"));
  try { assert.equal(insideRoot(path.join(code, "work"), code).ok, false, "a .git on the root itself does not count"); } finally { fs.rmdirSync(path.join(code, ".git")); }
  fs.writeFileSync(path.join(code, "file.txt"), "x");
  assert.equal(insideRoot(path.join(code, "file.txt"), code).ok, false, "a file is not a folder");
});

test("insideRoot: excluded folders (~/code/oss, ~/code/archive) are never auto-trusted, by segment after realpath", () => {
  for (const d of ["oss", "archive"]) {
    for (const p of [path.join(code, d), path.join(code, d, "repo"), path.join(code, d, "repo", "src")]) {
      const r = insideRoot(p, code, EXCL);
      assert.deepEqual(r, { ok: false, real: p, reason: `cwd is under ${path.join(code, d)}, never auto-trusted` }, p);
    }
  }
  assert.deepEqual(insideRoot(path.join(code, "ossfoo", "repo"), code, EXCL), { ok: true, real: path.join(code, "ossfoo", "repo") }, "sibling ~/code/ossfoo is still trusted");
  assert.equal(insideRoot(path.join(code, "ossfoo", "repo", "src"), code, EXCL).ok, true, "subfolder of the sibling");
  const v = insideRoot(path.join(code, "proj", "vendored"), code, EXCL);
  assert.equal(v.ok, false, "symlink from a trusted repo into oss");
  assert.equal(v.real, path.join(code, "oss", "repo"), "judged by its realpath");
  assert.equal(insideRoot(path.join(home, "outside", "into-oss"), code, EXCL).ok, false, "symlink from outside into oss");
  if (process.platform === "darwin") {
    // Case-insensitive volume: ~/code/OSS is the same folder and stays excluded.
    assert.equal(insideRoot(path.join(code, "OSS", "repo"), code, EXCL).ok, false, "OSS spelled in capitals");
  }
});

test("insideRoot: nothing is excluded by default, no founder folder names", async () => {
  const { EXCLUDED_DIRS, OWN_OWNERS } = await import("../src/server/trust.ts");
  assert.deepEqual(EXCLUDED_DIRS, []);
  assert.deepEqual(OWN_OWNERS, []);
  assert.equal(insideRoot(path.join(code, "oss", "repo"), code).ok, true, "oss is an ordinary folder without config");
});

test("autoTrust is off by default: no roots, refused, nothing written", () => {
  seed();
  const before = fs.readFileSync(cj, "utf8");
  for (const o of [{ claudeJson: cj }, { claudeJson: cj, roots: [] }]) {
    assert.deepEqual(autoTrust(path.join(code, "proj"), o), { trusted: false, path: null, reason: "auto-trust is off" });
  }
  assert.equal(fs.readFileSync(cj, "utf8"), before, "file untouched");
});

test("autoTrust: a remote under a configured owner is required, no remote or no owner refused", () => {
  seed();
  const mine = path.join(code, "mine-remote");
  fs.mkdirSync(path.join(mine, ".git"), { recursive: true });
  fs.writeFileSync(path.join(mine, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:TheXik/a.git\n');
  const r = autoTrust(mine, { roots: [code], claudeJson: cj });
  assert.equal(r.trusted, false, "a remote under nobody's configured owner");
  assert.equal(autoTrust(mine, { roots: [code], claudeJson: cj, owners: ["TheXik"] }).trusted, true, "the configured owner");
  const local = path.join(code, "local-only");
  fs.mkdirSync(path.join(local, ".git"), { recursive: true });
  fs.writeFileSync(path.join(local, ".git", "config"), "[core]\n\tbare = false\n");
  const before = fs.readFileSync(cj, "utf8");
  assert.deepEqual(autoTrust(local, opts), { trusted: false, path: local, reason: "repo has no remote, Claude asks for trust itself" }, "git init or an unzipped starter");
  assert.equal(autoTrust(local, { roots: [code], claudeJson: cj }).trusted, false, "no remote, no owner");
  assert.equal(fs.readFileSync(cj, "utf8"), before, "nothing written for a refused repo");
});

test("autoTrust: forks and .git files are refused, only a real .git folder counts", () => {
  seed();
  const before = fs.readFileSync(cj, "utf8");
  // A fork: origin is his, upstream is the original owner.
  const fork = path.join(code, "fork");
  fs.mkdirSync(path.join(fork, ".git"), { recursive: true });
  fs.writeFileSync(path.join(fork, ".git", "config"), '[remote "origin"]\n\turl = git@github.com:TheXik/lib.git\n[remote "upstream"]\n\turl = https://github.com/someone/lib.git\n');
  assert.equal(autoTrust(fork, opts).trusted, false, "fork with its upstream");
  // A worktree of his own repo: .git is a file. Refused even though the main repo would pass.
  const wtGit = path.join(code, "proj", ".git", "worktrees", "wt");
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(wtGit, "commondir"), "../..\n");
  const wt = path.join(code, "wt");
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${wtGit}\n`);
  assert.deepEqual(autoTrust(wt, opts), { trusted: false, path: wt, reason: "repo has no .git folder of its own, Claude asks for trust itself" });
  // A .git symlink to his own repo's .git folder.
  const linked = path.join(code, "linked");
  fs.mkdirSync(linked);
  fs.symlinkSync(path.join(code, "proj", ".git"), path.join(linked, ".git"));
  assert.equal(autoTrust(linked, opts).trusted, false, ".git symlink");
  assert.equal(fs.readFileSync(cj, "utf8"), before, "nothing written");
  assert.equal(autoTrust(path.join(code, "proj"), opts).trusted, true, "his own repo still passes");
});

test("autoTrust over several roots: outside all refused, an excluded folder in any root refused", async () => {
  const { insideRoots } = await import("../src/server/trust.ts");
  const other = path.join(home, "projects");
  fs.mkdirSync(path.join(other, "app", ".git"), { recursive: true });
  fs.writeFileSync(path.join(other, "app", ".git", "config"), "");
  const roots = [code, other];
  assert.deepEqual(insideRoots(path.join(other, "app"), roots, EXCL), { ok: true, real: path.join(other, "app") });
  assert.deepEqual(insideRoots(path.join(code, "proj"), roots, EXCL), { ok: true, real: path.join(code, "proj") });
  assert.equal(insideRoots(path.join(home, "outside"), roots, EXCL).ok, false);
  assert.equal((insideRoots(path.join(home, "outside"), roots, EXCL) as { reason: string }).reason, "cwd outside the auto-trust roots");
  assert.equal(insideRoots(path.join(code, "oss", "repo"), roots, EXCL).ok, false);
  assert.equal(insideRoots(other, roots, EXCL).ok, false, "a root itself");
  assert.equal(insideRoots(path.join(code, "proj"), [path.join(home, "missing"), code], EXCL).ok, true, "a missing root is skipped");
  // Nested roots fail closed: ~/code/work is a root of its own and a category folder of ~/code.
  assert.equal(insideRoots(path.join(code, "work"), [code, path.join(code, "work")], EXCL).ok, false);
  assert.deepEqual(insideRoots(path.join(code, "proj"), [], EXCL), { ok: false, real: null, reason: "auto-trust is off" });
  fs.rmSync(other, { recursive: true, force: true });
});

test("autoTrust never writes for oss or archive, still writes for ossfoo", () => {
  seed();
  const before = fs.readFileSync(cj, "utf8");
  for (const p of [path.join(code, "oss", "repo"), path.join(code, "archive", "repo"), path.join(code, "proj", "vendored")]) {
    const r = autoTrust(p, opts);
    assert.equal(r.trusted, false, p);
  }
  assert.equal(fs.readFileSync(cj, "utf8"), before, "file untouched");
  const ok = autoTrust(path.join(code, "ossfoo", "repo"), opts);
  assert.deepEqual(ok, { trusted: true, path: path.join(code, "ossfoo", "repo"), changed: true });
  assert.equal(read().projects[path.join(code, "ossfoo", "repo")].hasTrustDialogAccepted, true);
});

test("autoTrust sets only hasTrustDialogAccepted on the realpath key, keeps other fields and mode", () => {
  seed({ projects: { "/other": { allowedTools: ["a"] }, [path.join(code, "proj")]: { lastCost: 3, hasTrustDialogAccepted: false } } });
  const r = autoTrust(path.join(home, "outside", "into-code"), opts);
  assert.deepEqual(r, { trusted: true, path: path.join(code, "proj"), changed: true });
  const j = read();
  assert.equal(j.numStartups, 7);
  assert.deepEqual(j.oauthAccount, { x: 1 });
  assert.deepEqual(j.projects["/other"], { allowedTools: ["a"] });
  assert.deepEqual(j.projects[path.join(code, "proj")], { lastCost: 3, hasTrustDialogAccepted: true });
  assert.equal(fs.statSync(cj).mode & 0o777, 0o644);
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.includes("pajama.") || n.endsWith(".lock")), [], "no temp or lock left");
  const before = fs.readFileSync(cj, "utf8");
  assert.deepEqual(autoTrust(path.join(code, "proj"), opts), { trusted: true, path: path.join(code, "proj"), changed: false });
  assert.equal(fs.readFileSync(cj, "utf8"), before, "already trusted: no rewrite");
});

test("autoTrust refuses outside ~/code and never touches the file", () => {
  seed();
  const before = fs.readFileSync(cj, "utf8");
  for (const p of [path.join(home, "code-evil"), path.join(code, "escape"), path.join(code, "proj", "..", ".."), code, path.join(code, "missing"), "", null]) {
    const r = autoTrust(p, opts);
    assert.equal(r.trusted, false, String(p));
  }
  assert.equal(fs.readFileSync(cj, "utf8"), before);
});

test("missing, broken or non-object ~/.claude.json: refused, never created or clobbered", () => {
  fs.rmSync(cj, { force: true });
  const r = autoTrust(path.join(code, "proj"), opts);
  assert.equal(r.trusted, false);
  assert.match((r as { reason: string }).reason, /^no .*\.claude\.json \(Claude Code not set up/);
  assert.equal(fs.existsSync(cj), false);
  for (const bad of ["{not json", "[1,2]", "null"]) {
    fs.writeFileSync(cj, bad);
    assert.equal(autoTrust(path.join(code, "proj"), opts).trusted, false, bad);
    assert.equal(fs.readFileSync(cj, "utf8"), bad);
  }
});

test("a write by someone else between read and write is kept (re-read, retry on their version)", () => {
  seed();
  let n = 0;
  const r = autoTrust(path.join(code, "proj"), { ...opts, beforeWrite: () => {
    if (n++ === 0) { const j = read(); j.numStartups = 8; j.projects["/racer"] = { lastCost: 1 }; fs.writeFileSync(cj, JSON.stringify(j, null, 2)); }
  } });
  assert.equal(r.trusted, true);
  assert.equal(n, 2, "retried once");
  const j = read();
  assert.equal(j.numStartups, 8);
  assert.deepEqual(j.projects["/racer"], { lastCost: 1 });
  assert.equal(j.projects[path.join(code, "proj")].hasTrustDialogAccepted, true);
});

test("a held lock that never frees: refused, file untouched. A stale lock is broken.", () => {
  seed();
  const before = fs.readFileSync(cj, "utf8");
  fs.mkdirSync(cj + ".lock");
  try {
    const r = autoTrust(path.join(code, "proj"), opts);
    assert.deepEqual(r, { trusted: false, path: path.join(code, "proj"), reason: `${cj} is locked` });
    assert.equal(fs.readFileSync(cj, "utf8"), before);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(cj + ".lock", old, old);
    assert.equal(autoTrust(path.join(code, "proj"), opts).trusted, true);
  } finally { fs.rmSync(cj + ".lock", { recursive: true, force: true }); }
});

test("concurrent writers in separate processes: every folder ends up trusted, no field lost", async () => {
  seed();
  const dirs = Array.from({ length: 6 }, (_, i) => { const d = path.join(code, `c${i}`); fs.mkdirSync(path.join(d, ".git"), { recursive: true }); fs.writeFileSync(path.join(d, ".git", "config"), OWN_CONFIG); return d; });
  const mod = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src/server/trust.ts");
  const run = (d: string) => new Promise<void>((resolve, reject) => {
    const p = spawn(process.execPath, ["-e", `import(${JSON.stringify(mod)}).then(m=>{const r=m.autoTrust(${JSON.stringify(d)},{roots:[${JSON.stringify(code)}],claudeJson:${JSON.stringify(cj)},owners:["TheXik"]});process.exit(r.trusted?0:1)})`], { stdio: "inherit" });
    p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`writer for ${d} failed`))));
  });
  await Promise.all(dirs.map(run));
  const j = read();
  for (const d of dirs) assert.equal(j.projects[d]?.hasTrustDialogAccepted, true, d);
  assert.equal(j.numStartups, 7);
  assert.deepEqual(j.projects["/other"], { allowedTools: ["a"] });
});

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("auto-trust only his own repos: at least one remote, every remote under his GitHub owner", async () => {
  const { githubOwner, ownRepo } = await import("../src/server/trust.ts");
  assert.equal(githubOwner("git@github.com:TheXik/clusty.git"), "TheXik");
  assert.equal(githubOwner("https://github.com/cinconko/clusterbusters.git"), "cinconko");
  assert.equal(githubOwner("https://github.com.evil.example/TheXik/x"), null);
  assert.equal(githubOwner("git@gitlab.mff.cuni.cz:teaching/x.git"), null);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "trust-own-"));
  const repo = (name: string, config: string) => {
    const d = path.join(base, name);
    fs.mkdirSync(path.join(d, ".git"), { recursive: true });
    fs.writeFileSync(path.join(d, ".git", "config"), config);
    return d;
  };
  assert.deepEqual(ownRepo(repo("local", "[core]\n\tbare = false\n"), ["TheXik"]), { ok: false, reason: "repo has no remote, Claude asks for trust itself" }, "no remote = refused");
  const own = ["TheXik"];
  assert.deepEqual(ownRepo(repo("mine", '[remote "origin"]\n\turl = git@github.com:TheXik/a.git\n'), own), { ok: true });
  assert.equal(ownRepo(path.join(base, "mine")).ok, false, "no owner configured: a remote is never his own");
  assert.equal(ownRepo(repo("team", '[remote "origin"]\n\turl = https://github.com/cinconko/clusterbusters.git\n'), own).ok, false);
  assert.equal(ownRepo(repo("mixed", '[remote "origin"]\n\turl = git@github.com:TheXik/a.git\n[remote "up"]\n\turl = https://github.com/boppreh/x\n'), own).ok, false);
  assert.equal(ownRepo(repo("school", '[remote "origin"]\n\turl = git@gitlab.mff.cuni.cz:teaching/x.git\n')).ok, false);
  assert.equal(ownRepo(repo("incl", '[include]\n\tpath = ../x\n')).ok, false, "include = unknown, refused");
  // A worktree: .git is a file pointing into the main repo's worktrees folder.
  const main = repo("main", '[remote "origin"]\n\turl = https://github.com/samuelbagin1/x\n');
  fs.mkdirSync(path.join(main, ".git", "worktrees", "wt"), { recursive: true });
  fs.writeFileSync(path.join(main, ".git", "worktrees", "wt", "commondir"), "../..\n");
  const wt = path.join(base, "wt");
  fs.mkdirSync(wt);
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${path.join(main, ".git", "worktrees", "wt")}\n`);
  assert.equal(ownRepo(wt).ok, false, "a worktree reads the main repo's remotes");
});
