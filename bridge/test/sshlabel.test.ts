import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_REMOTE_HOSTS, machineLabel } from "../src/config.ts";
import { remoteLabel, sshDestination } from "../src/server/sshlabel.ts";

/** A hosts map, set explicitly as config.json `remoteHosts` would (the `remoteHosts` key). */
const HOSTS: Record<string, string> = { "devbox-linux": "Devbox", devbox: "Devbox", "devbox-ubuntu": "Devbox", "100.64.0.10": "Devbox" };

test("no remote host is known by default: nothing is labelled without config", () => {
  assert.deepEqual(DEFAULT_REMOTE_HOSTS, {});
  assert.equal(remoteLabel("devbox-linux", DEFAULT_REMOTE_HOSTS), null);
  assert.equal(remoteLabel("100.64.0.10", DEFAULT_REMOTE_HOSTS), null);
});

const dest = (cmd: string) => sshDestination(cmd.split(" "));

test("sshDestination: options and their values are skipped, the remote command never counts", () => {
  assert.equal(dest("ssh devbox-linux"), "devbox-linux");
  assert.equal(dest("ssh devbox@Devbox-Linux"), "devbox-linux");
  assert.equal(dest("ssh -p 22 -i /k/id -o ServerAliveInterval=30 devbox"), "devbox");
  assert.equal(dest("ssh -p22 -vA -l user 100.64.0.10"), "100.64.0.10");
  assert.equal(dest("ssh -vp 2222 host.example"), "host.example", "value-taking option at the end of a flag cluster");
  assert.equal(dest("ssh -J devbox-linux other-box"), "other-box", "the jump host is not where the shell runs");
  assert.equal(dest("ssh ssh://me@devbox-ubuntu:2222"), "devbox-ubuntu");
  assert.equal(dest("ssh me@[fd7a::1]:22"), "fd7a::1");
  assert.equal(dest("ssh other-box ssh devbox-linux"), "other-box", "a host inside the remote command");
  assert.equal(dest("ssh other-box echo devbox"), "other-box");
  assert.equal(dest("ssh -- devbox"), "devbox");
  assert.equal(dest("ssh -o"), null);
  assert.equal(dest("ssh"), null);
});

test("remoteLabel matches configured hosts and their tailnet names only", () => {
  assert.equal(remoteLabel("devbox-linux", HOSTS), "Devbox");
  assert.equal(remoteLabel("devbox-ubuntu.tail0c0ffee.ts.net", HOSTS), "Devbox");
  assert.equal(remoteLabel("100.64.0.10", HOSTS), "Devbox");
  assert.equal(remoteLabel("notdevbox", HOSTS), null);
  assert.equal(remoteLabel("devbox-evil.com", HOSTS), null);
  assert.equal(remoteLabel(null, HOSTS), null);
});

test("machineLabel keeps machine names plain and short", () => {
  assert.equal(machineLabel("Devbox", "x"), "Devbox");
  assert.equal(machineLabel("Mac‮<script>", "x"), "Macscript");
  assert.equal(machineLabel("", "Linux"), "Linux");
  assert.equal(machineLabel("a".repeat(50), "x").length, 20);
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { literalTitle, SshLabels } from "../src/server/sshlabel.ts";

test("literalTitle keeps program text out of iTerm2's template engine; -o without = is ambiguous", () => {
  assert.equal(literalTitle("a\\(session.path)b"), "a\\\\(session.path)b");
  assert.equal(dest("ssh -o ProxyJump devbox otherbox"), null, "a quoted -o value split by ps");
  assert.equal(dest("ssh -oServerAliveInterval=5 devbox"), "devbox");
  assert.equal(remoteLabel("devbox.evil.com", HOSTS), null);
});

/** Fake iTerm2: tabs with a title format each, sessions with a job, set_title records calls. */
function fakeITerm() {
  const fmt = new Map<string, string>([["t1", ""], ["t2", "Mine \\(currentSession.name)"]]);
  const calls: string[] = [];
  let failSet = false;
  const it: any = {
    tree: { groups: [], tabs: [
      { id: "t1", title: "-zsh", groupId: null, windowId: "w", index: 0, sessions: [{ id: "s1", title: "", cwd: null, job: "ssh", cols: 80, rows: 24, claude: null }] },
      { id: "t2", title: "Mine x", groupId: null, windowId: "w", index: 1, sessions: [{ id: "s2", title: "", cwd: null, job: "zsh", cols: 80, rows: 24, claude: null }] },
    ] },
    sessionVars: async (sid: string) => [sid === "s1" ? 4242 : 77],
    call: async (_f: string, body: any) => ({ values: [JSON.stringify(fmt.get(body.tab_id) ?? "")] }),
    invoke: async (inv: string, ctx: any) => {
      calls.push(`${ctx.method.receiver}:${inv}`);
      if (failSet) throw new Error("iTerm2 said no");
      const m = /title: "((?:[^"\\]|\\.)*)"/.exec(inv)!;
      fmt.set(ctx.method.receiver, JSON.parse(`"${m[1]}"`));
    },
  };
  return { it, fmt, calls, fail: (v: boolean) => { failSet = v; } };
}

test("SshLabels: label, keep, restore the exact format; Lukáš's own title wins; labels off still restore; empty tree drops nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-ssh-"));
  const file = path.join(dir, "ssh-labels.json");
  const f = fakeITerm();
  let argv: string[] = ["/usr/bin/ssh", "-p", "22", "devbox@devbox-linux"];
  const mk = (setTitles = true) => new SshLabels(f.it, { hosts: HOSTS, file, setTitles, argv: async () => argv });
  let l = mk();
  assert.equal(await l.update(f.it.tree), true, "labels changed");
  assert.equal(l.label("s1"), "Devbox");
  assert.equal(l.label("s2"), null, "a zsh tab is never touched");
  assert.equal(f.fmt.get("t1"), "DEVBOX · -zsh");
  assert.equal(f.fmt.get("t2"), "Mine \\(currentSession.name)");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const n = f.calls.length;
  await l.update(f.it.tree);
  assert.equal(f.calls.length, n, "idempotent: no second set_title");

  // A bridge restart keeps the saved entry; the empty first tree (iTerm2 not up) restores nothing.
  l = mk();
  await l.update({ groups: [], tabs: [] });
  assert.ok(JSON.parse(fs.readFileSync(file, "utf8")).t1, "entry kept on an empty tree");
  // ssh ended: the original (empty) format comes back.
  f.it.tree.tabs[0].sessions[0].job = "zsh";
  await l.update(f.it.tree);
  assert.equal(f.fmt.get("t1"), "");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});

  // Labeled again, then Lukáš renames the tab: when the ssh ends his title stays.
  f.it.tree.tabs[0].sessions[0].job = "ssh";
  argv = ["/usr/bin/ssh", "devbox-linux"];
  l = mk();
  await l.update(f.it.tree);
  f.fmt.set("t1", "my own title");
  f.it.tree.tabs[0].sessions[0].job = "zsh";
  await l.update(f.it.tree);
  assert.equal(f.fmt.get("t1"), "my own title");

  // Labeled, then labels switched off: the next run restores even so.
  f.fmt.set("t1", "");
  f.it.tree.tabs[0].sessions[0].job = "ssh";
  await mk().update(f.it.tree);
  assert.equal(f.fmt.get("t1"), "DEVBOX · -zsh");
  await mk(false).update(f.it.tree);
  assert.equal(f.fmt.get("t1"), "", "restored with labels off");

  // A failed restore is tried once and left, no loop.
  await mk().update(f.it.tree);
  f.it.tree.tabs[0].sessions[0].job = "zsh";
  f.fail(true);
  const before = f.calls.length;
  l = mk();
  await l.update(f.it.tree);
  await l.update(f.it.tree);
  assert.equal(f.calls.length, before + 1, "one attempt");
  f.fail(false);

  // A program title with a template inside stays literal.
  f.fmt.set("t1", "");
  f.it.tree.tabs[0].title = "evil \\(session.path)";
  f.it.tree.tabs[0].sessions[0].job = "ssh";
  await mk().update(f.it.tree);
  assert.equal(f.fmt.get("t1"), "DEVBOX · evil \\\\(session.path)");
  fs.rmSync(dir, { recursive: true, force: true });
});
