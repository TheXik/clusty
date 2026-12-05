import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { claimsClaude, claudeInstallRoots, Provenance } from "../src/agent/provenance.ts";

function world() {
  const home = mkdtempSync(path.join(os.tmpdir(), "prov-"));
  const versions = path.join(home, ".local", "share", "claude", "versions");
  mkdirSync(versions, { recursive: true });
  mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  writeFileSync(path.join(versions, "2.1.327"), "bin");
  symlinkSync(path.join(versions, "2.1.327"), path.join(home, ".local", "bin", "claude"));
  writeFileSync(path.join(home, "fake-2.1.327"), "evil");
  return { home, versions, roots: claudeInstallRoots(home, "") };
}

/** The backend surface over a raw iTerm2-style call(), same parsing as ITerm. */
function backend(call: (field: string, body: any) => Promise<any>) {
  const parse = (v: unknown) => { try { return v === undefined ? null : JSON.parse(String(v)); } catch { return null; } };
  return {
    sessionVars: async (sid: string, names: string[]) => {
      const values = (await call("variable_request", { session_id: sid, get: names })).values ?? [];
      return names.map((_, i) => parse(values[i]));
    },
    programNamedTabs: async () => {
      const ls = await call("list_sessions_request", {});
      const tabs = new Set<string>();
      for (const w of ls.windows ?? []) for (const t of w.tabs ?? []) if (t.tmux_connection_id) tabs.add(String(t.tab_id));
      return tabs;
    },
  };
}

function iterm(pids: Record<string, number>, tmuxTabIds: string[] = []) {
  let calls = 0;
  return {
    calls: () => calls,
    ...backend(async (field: string, body: any) => {
      calls++;
      if (field === "variable_request") return { values: [JSON.stringify(pids[body.session_id] ?? null)] };
      if (field === "list_sessions_request") return { windows: [{ tabs: [{ tab_id: "1" }, ...tmuxTabIds.map((id) => ({ tab_id: id, tmux_connection_id: "c1" }))] }] };
      throw new Error("unexpected");
    }),
  };
}

test("claimsClaude", () => {
  assert.ok(claimsClaude("claude") && claimsClaude("2.1.327"));
  assert.ok(!claimsClaude("zsh") && !claimsClaude("2.1") && !claimsClaude(null));
});

test("a version-named job counts as Claude only when its pid resolves to the Claude install", async () => {
  const w = world();
  const exes: Record<number, string> = { 100: path.join(w.versions, "2.1.327"), 200: path.join(w.home, "fake-2.1.327"), 300: path.join(w.home, ".local", "bin", "claude") };
  let lsofRuns = 0;
  const exec = async (_f: string, args: string[]) => {
    lsofRuns++;
    const pid = Number(args[args.indexOf("-p") + 1]);
    return exes[pid] ? `p${pid}\nfcwd\nn${exes[pid]}\nn/usr/lib/dyld\n` : "";
  };
  const it = iterm({ real: 100, fake: 200, viaLink: 300, nopid: 0 });
  // exec mocks lsof, which is the macOS path (Linux reads /proc/<pid>/exe).
  const p = new Provenance(it as never, { exec, roots: w.roots, platform: "darwin" });
  assert.equal(await p.isClaude("real", "2.1.327"), true);
  assert.equal(await p.isClaude("fake", "2.1.327"), false, "binary outside the install");
  assert.equal(await p.isClaude("viaLink", "claude"), true, "the PATH symlink target");
  assert.equal(await p.isClaude("nopid", "2.1.327"), false);
  assert.equal(await p.isClaude("real", "zsh"), false, "not even checked");
  const before = lsofRuns;
  await p.isClaude("real", "2.1.327");
  assert.equal(lsofRuns, before, "cached per pid");
});

test("lsof or iTerm2 errors fail closed", async () => {
  const w = world();
  const p = new Provenance(backend(async () => { throw new Error("down"); }) as never, { roots: w.roots, exec: async () => "" });
  assert.equal(await p.isClaude("s", "2.1.327"), false);
  assert.equal(await p.tmuxTabs(), null);
});

test("tmuxTabs lists tmux integration tabs", async () => {
  const p = new Provenance(iterm({}, ["7", "9"]) as never, { roots: { dirs: [], files: [] } });
  assert.deepEqual([...(await p.tmuxTabs())!], ["7", "9"]);
});

test("K1: isClaudeFresh reads jobName and jobPid now and runs lsof every time", async () => {
  const w = world();
  let job = "2.1.327";
  let lsofRuns = 0;
  const it = backend(async (_f: string, body: any) => ({ values: body.get.includes("jobName") ? [JSON.stringify(job), "100"] : ["100"] }));
  const exec = async () => (lsofRuns++, `p100\nn${path.join(w.versions, "2.1.327")}\n`);
  // exec mocks lsof, which is the macOS path (Linux reads /proc/<pid>/exe).
  const p = new Provenance(it as never, { exec, roots: w.roots, platform: "darwin" });
  assert.equal(await p.isClaude("s", "2.1.327"), true);
  assert.equal(await p.isClaudeFresh("s"), true);
  assert.equal(lsofRuns, 2, "no cache on the fresh path");
  job = "zsh"; // Claude exited, the shell is in front, the cached verdict would still say yes
  assert.equal(await p.isClaudeFresh("s"), false);
});
