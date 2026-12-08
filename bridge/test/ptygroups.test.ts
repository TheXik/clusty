// Tab groups for "any terminal": the PTY group store, the composite's routing and its error
// sentences, and real `clusty run` holders driven through the composite (groups from --group and
// CLUSTY_GROUP, moves, nesting, titles to the outer terminal, show on computer, restart, prune),
// plus the server turning a terminal error into {error, code}. Temp HOME and PAJAMA_HOME only.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pty from "node-pty";

// Short paths: a unix socket path is capped at 104 bytes on macOS.
const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-pg-"));
const HOME = path.join(root, "home");
const PH = path.join(root, ".pajama");
fs.mkdirSync(HOME, { recursive: true });
process.env.PAJAMA_HOME = PH;
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.join(HERE, "..", "src", "pty", "main.ts");
const CHILD = path.join(HERE, "fixtures", "pty-child.mjs");

const { PtyGroupStore, ptyGroupsFile } = await import("../src/pty/groups.ts");
const { PtyBackend, spawnDetachedHolder, selectTabScript, outerTerminalName } = await import("../src/pty/backend.ts");
const { CompositeBackend, CompositeError } = await import("../src/terminal/composite.ts");
const { TerminalError, isSafeId } = await import("../src/terminal/types.ts");
const { parseRunArgs } = await import("../src/pty/run.ts");
const { termProgramOf } = await import("../src/pty/holder.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<X>(f: () => X | Promise<X>, what: string, ms = 8000): Promise<NonNullable<X>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v as NonNullable<X>;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

const H = (n: number) => n.toString(16).padStart(16, "0");

// ---------- store ----------

test("store: create, rename, color, move with index, nest one level, delete, all persisted 0600", () => {
  const file = path.join(root, "s1", "pty-groups.json");
  let n = 0;
  const s = new PtyGroupStore(file, { newId: () => `g${++n}` });
  for (const id of [H(1), H(2), H(3), H(4)]) assert.equal(s.place(id), true);
  assert.equal(s.place(H(1)), false, "a known holder is never placed again");
  assert.deepEqual(s.order(), [H(1), H(2), H(3), H(4)]);
  const a = s.create("  Build\u0007 ", "#AABBCC", [H(1), H(2)]);
  assert.ok(isSafeId(a.id));
  assert.deepEqual([a.name, a.color, a.byProgram], ["Build", "#aabbcc", false]);
  assert.deepEqual(s.order(), [H(1), H(2), H(3), H(4)]);
  s.move(H(4), a.id, 0);
  assert.deepEqual(s.get(a.id)!.members, [H(4), H(1), H(2)]);
  s.move(H(4), undefined, 9);
  assert.deepEqual(s.get(a.id)!.members, [H(1), H(2), H(4)], "undefined group keeps the group, the index clamps");
  s.move(H(2), null);
  assert.deepEqual(s.order(), [H(1), H(4), H(3), H(2)]);
  const b = s.create("Sub", null, [H(3)], a.id);
  assert.equal(b.parentId, a.id);
  assert.deepEqual(s.order(), [H(1), H(4), H(3), H(2)], "a sub-group's tabs follow its parent's");
  assert.throws(() => s.create("Deep", null, [H(2)], b.id), { code: "E_UNSUPPORTED" });
  assert.throws(() => s.setParent(a.id, b.id), { code: "E_UNSUPPORTED" });
  assert.throws(() => s.setParent(a.id, a.id), { code: "E_UNSUPPORTED" });
  assert.throws(() => s.move(H(1), "gone"), { code: "E_NOT_FOUND", message: "That group no longer exists." });
  assert.throws(() => s.create("x", "red", [H(1)]), { code: "E_INVALID" });
  assert.throws(() => s.create("x", null, []), { code: "E_INVALID" });
  s.rename(a.id, "Ship");
  s.color(b.id, "#010203");
  s.setTitle(H(1), "my\ttitle");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  // Everything survives a reload.
  const r = new PtyGroupStore(file);
  assert.deepEqual(r.list().map((g) => [g.id, g.name, g.color, g.parentId, g.members]), [[a.id, "Ship", "#aabbcc", null, [H(1), H(4)]], [b.id, "Sub", "#010203", a.id, [H(3)]]]);
  assert.equal(r.title(H(1)), "my title");
  // Delete ungroups (never closes), the sub-group becomes top-level.
  r.delete(a.id);
  assert.deepEqual(r.list().map((g) => [g.id, g.parentId]), [[b.id, null]]);
  assert.deepEqual(r.order(), [H(3), H(2), H(1), H(4)]);
  // The last tab leaving a group ends it, like iTerm2.
  r.move(H(3), null);
  assert.deepEqual(r.list(), []);
});

test("store: --group places by name (created once, program-named), prune drops dead holders, an empty tree prunes nothing, junk is ignored", () => {
  const file = path.join(root, "s2", "pty-groups.json");
  const s = new PtyGroupStore(file);
  s.place(H(1), "Workers");
  s.place(H(2), "workers");
  s.place(H(3), "");
  const w = s.list()[0];
  assert.deepEqual([s.list().length, w.name, w.members, w.byProgram], [1, "Workers", [H(1), H(2)], true]);
  assert.deepEqual([...s.programNamed()].sort(), [H(1), H(2)]);
  s.setTitle(H(2), "two");
  assert.equal(s.prune(new Set()), false, "empty: nothing pruned");
  assert.deepEqual(s.list()[0].members, [H(1), H(2)]);
  assert.equal(s.prune(new Set([H(1), H(3)])), true);
  assert.deepEqual(s.list()[0].members, [H(1)]);
  assert.equal(s.title(H(2)), null);
  s.rename(w.id, "Mine");
  assert.deepEqual([...s.programNamed()], [], "renamed from the phone: no longer program-named");
  assert.equal(s.prune(new Set([H(3)])), true);
  assert.deepEqual(s.list(), [], "the group went with its last tab");

  fs.writeFileSync(file, JSON.stringify({ v: 1, groups: [{ id: "bad id!", name: "x", members: [H(1)] }, { id: "g1", name: "\u001b[31m", members: [] }, { id: "g2", name: "ok", color: "nope", parentId: "g2", members: ["zz", H(5), H(5)] }], titles: { nothex: "t", [H(5)]: 3 }, ungrouped: [H(5), H(6)] }));
  const j = new PtyGroupStore(file);
  assert.deepEqual(j.list().map((g) => [g.id, g.name, g.color, g.parentId, g.members]), [["g1", "[31m", null, null, []], ["g2", "ok", null, null, [H(5)]]]);
  assert.deepEqual(j.order(), [H(5), H(6)], "a holder is in one place only");
  fs.writeFileSync(file, "{not json");
  assert.deepEqual(new PtyGroupStore(file).list(), []);
  assert.equal(ptyGroupsFile("/x"), "/x/pty-groups.json");
});

// ---------- composite ----------

function fakeSource(name: string, o: { groups?: boolean; label?: string; failNamed?: boolean } = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const src = Object.assign(new EventEmitter(), {
    calls, connected: true, permissionProblem: null,
    tree: {
      groups: o.groups ? [{ id: "g1", name: "G", color: null, collapsed: false, windowId: "w1", tabIds: ["t1"], parentId: null }] : [],
      tabs: [
        { id: "t1", title: name, groupId: o.groups ? "g1" : null, windowId: "w1", index: 0, sessions: [{ id: "s1", title: "", cwd: null, job: "zsh", cols: 80, rows: 24, claude: null }] },
        { id: "t2", title: name, groupId: null, windowId: "w1", index: 1, sessions: [{ id: "s2", title: "", cwd: null, job: "zsh", cols: 80, rows: 24, claude: null }] },
      ],
    },
    async start() {}, stop() {}, async relist() {},
    findTab(id: string) { return src.tree.tabs.find((t) => t.id === id); },
    findGroup(id: string) { return src.tree.groups.find((g) => g.id === id); },
    findSession() { return undefined; },
    async sessionVars() { return []; }, async freshStatus() { return null; }, async freshScreenText() { return ""; },
    async screenFrame() { return { cols: 1, rows: 1, cursor: { x: 0, y: 0 }, ansi: "" }; }, async trailingLines() { return []; },
    async subscribeScreen() {}, async unsubscribeScreen() {}, async sendText() {},
    async createTab() { return { tabId: "t9", sessionId: "s9", windowId: "w1" }; },
    async closeTab() {}, async renameTab() {}, async focusTab() {}, async sessionPids() { return new Map(); },
    nestedGroups: !!o.groups,
    async moveTab(id: string, g: unknown, i: unknown) { calls.push(["moveTab", id, g, i]); },
    async createGroup(n: string, c: string, ids?: string[], p?: string) { calls.push(["createGroup", n, c, ids, p]); return { groupId: "g2", tabIds: ids ?? [] }; },
    async renameGroup() {}, async colorGroup() {}, async deleteGroup() {},
    async setGroupParent(id: string, p: string | null) { calls.push(["setGroupParent", id, p]); },
    async programNamedTabs() { if (o.failNamed) throw new Error("iTerm2 is not connected"); return new Set(["t2"]); },
    ...(o.label ? { terminalLabel: (id: string) => (id === "t1" ? o.label! : null) } : {}),
  });
  return src;
}

test("composite: source and canNest on the wire, cross-source moves refused with a sentence naming both terminals", async () => {
  const it2 = fakeSource("iterm2", { groups: true });
  const p = fakeSource("pty", { groups: true, label: "Ghostty" });
  p.tree.groups[0].id = "gp";
  p.tree.tabs[0].groupId = "gp";
  p.tree.groups[0].tabIds = ["t1"];
  const c = new CompositeBackend([{ name: "iterm2", prefix: "", source: it2 as never }, { name: "pty", prefix: "pty-", source: p as never }]);
  await c.start();
  assert.deepEqual(c.tree.tabs.map((t) => [t.id, t.source]), [["t1", "iterm2"], ["t2", "iterm2"], ["pty-t1", "pty"], ["pty-t2", "pty"]]);
  assert.deepEqual(c.tree.groups.map((g) => [g.id, g.source, g.canNest, g.windowId]), [["g1", "iterm2", true, "w1"], ["pty-gp", "pty", true, "pty-w1"]]);
  assert.equal(c.groupsEverywhere, true);

  const mismatch = await c.moveTab("pty-t1", "g1").catch((e) => e);
  assert.ok(mismatch instanceof CompositeError && mismatch instanceof TerminalError);
  assert.equal(mismatch.code, "E_SOURCE_MISMATCH");
  assert.equal(mismatch.message, "That tab is in Ghostty and this group is in iTerm2, so it can't move there.");
  await assert.rejects(c.moveTab("t1", "pty-gp"), { code: "E_SOURCE_MISMATCH", message: "That tab is in iTerm2 and this group holds tabs from your other terminals, so it can't move there." });
  await assert.rejects(c.createGroup("N", "#000000", ["t1", "pty-t1"]), { code: "E_SOURCE_MISMATCH", message: "A group can only hold tabs from one terminal, and these tabs are in iTerm2 and Ghostty." });
  await assert.rejects(c.createGroup("N", "#000000", ["pty-t2"], "g1"), { code: "E_SOURCE_MISMATCH" });
  await assert.rejects(c.setGroupParent("pty-gp", "g1"), { code: "E_SOURCE_MISMATCH" });
  // A Clusty session inside iTerm2 (CLUSTY_WRAP_ITERM=1) is labeled iTerm2: never "iTerm2 and iTerm2".
  const wrapped = fakeSource("pty", { groups: true, label: "iTerm2" });
  const cw = new CompositeBackend([{ name: "iterm2", prefix: "", source: it2 as never }, { name: "pty", prefix: "pty-", source: wrapped as never }]);
  await cw.start();
  await assert.rejects(cw.moveTab("pty-t1", "g1"), { code: "E_SOURCE_MISMATCH", message: "That tab runs through Clusty inside iTerm2, so it can't join iTerm2's own groups, only groups of your other terminals." });
  await assert.rejects(cw.createGroup("N", "#000000", ["t1", "pty-t1"]), { code: "E_SOURCE_MISMATCH", message: "A group can only hold tabs from one terminal, and these tabs are in iTerm2 and iTerm2 through Clusty." });
  await assert.rejects(cw.createGroup("N", "#000000", ["pty-t1"], "g1"), { code: "E_SOURCE_MISMATCH", message: "These tabs run through Clusty inside iTerm2, so the new group can't go inside one of iTerm2's own groups." });
  // Same source: routed with the prefix stripped.
  await c.moveTab("pty-t2", "pty-gp", 0);
  assert.deepEqual(p.calls.at(-1), ["moveTab", "t2", "gp", 0]);
  await c.createGroup("N", "#000000", ["pty-t2"], "pty-gp");
  assert.deepEqual(p.calls.at(-1), ["createGroup", "N", "#000000", ["t2"], "gp"]);
  // A pty-only composite: an id of no source is E_NOT_FOUND with a sentence.
  const only = new CompositeBackend([{ name: "pty", prefix: "pty-", source: fakeSource("pty", { groups: true }) as never }]);
  await assert.rejects(async () => only.focusTab("t1"), { code: "E_NOT_FOUND", message: "That tab or group is gone." });
});

test("composite: one failing source never marks the others' groups program-named, notices name the source", async () => {
  const it2 = fakeSource("iterm2", { groups: true, failNamed: true });
  const p = fakeSource("pty", { groups: true });
  const c = new CompositeBackend([{ name: "iterm2", prefix: "", source: it2 as never }, { name: "pty", prefix: "pty-", source: p as never }]);
  await c.start();
  // iTerm2 down: its own tabs count as unknown (all of them), the pty source answers for itself.
  assert.deepEqual([...(await c.programNamedTabs())!].sort(), ["pty-t2", "t1", "t2"]);
  it2.tree.tabs = [];
  assert.deepEqual([...(await c.programNamedTabs())!], ["pty-t2"]);
  const ev: unknown[] = [];
  c.on("connected", (l: string) => ev.push(["c", l]));
  c.on("disconnected", (l: string) => ev.push(["d", l]));
  it2.emit("disconnected");
  it2.emit("connected");
  assert.deepEqual(ev, [["d", "iTerm2"], ["c", "iTerm2"]]);
  // A source without groups among the connected ones: no "groups.any".
  const bare = fakeSource("tmux") as unknown as Record<string, unknown>;
  delete bare.createGroup;
  const d = new CompositeBackend([{ name: "tmux", prefix: "", source: bare as never }, { name: "pty", prefix: "pty-", source: p as never }]);
  await d.start();
  assert.equal(d.groupsEverywhere, false);
  await assert.rejects(d.createGroup("N", "#000000", ["t1"]), { code: "E_UNSUPPORTED", message: "tmux has no tab groups." });
});

test("run args: --group takes a clean name, focus helpers name terminals and build safe scripts", () => {
  assert.equal(parseRunArgs(["--group", " Build\u0007 ", "--", "claude"]).group, "Build");
  assert.throws(() => parseRunArgs(["--group", "", "claude"]), /--group/);
  assert.equal(outerTerminalName({ termProgram: "ghostty", bundleId: "", term: "", detached: false }), "Ghostty");
  assert.equal(outerTerminalName({ termProgram: "vscode", bundleId: "com.todesktop.230313mzl4w4u92", term: "", detached: false }), "Cursor");
  assert.equal(outerTerminalName({ termProgram: "", bundleId: "", term: "xterm-kitty", detached: false }), "kitty");
  assert.equal(outerTerminalName({ termProgram: "ghostty", bundleId: "", term: "", detached: true }), null);
  // Linux terminals without TERM_PROGRAM are named from their own markers (seen as "This terminal" before).
  const named = (env: NodeJS.ProcessEnv) => outerTerminalName({ termProgram: termProgramOf(env), bundleId: "", term: String(env.TERM ?? ""), detached: false });
  assert.equal(named({ TERM: "xterm-256color", GNOME_TERMINAL_SCREEN: "/org/gnome/Terminal/screen/1", VTE_VERSION: "7600" }), "GNOME Terminal");
  assert.equal(named({ TERM: "xterm-256color", KONSOLE_VERSION: "230805" }), "Konsole");
  assert.equal(named({ TERM: "xterm-256color", KITTY_WINDOW_ID: "1" }), "kitty");
  assert.equal(named({ TERM: "xterm-256color", ALACRITTY_WINDOW_ID: "1" }), "Alacritty");
  assert.equal(named({ TERM: "xterm-256color", WT_SESSION: "5d0e1b2a-0000-4000-8000-000000000000" }), "Windows Terminal");
  assert.equal(named({ TERM: "xterm-256color", TERM_PROGRAM: "vscode", WT_SESSION: "x" }), "VS Code", "VS Code inside Windows Terminal's WSL keeps its own name");
  assert.equal(named({ TERM: "xterm-256color", TERM_PROGRAM: "tmux", KONSOLE_VERSION: "230805" }), "tmux", "TERM_PROGRAM wins");
  assert.equal(named({ TERM: "xterm-256color" }), null);
  assert.equal(selectTabScript("com.apple.Terminal", "/dev/ttys001\"; do shell script \"x"), null, "a tty is never quoted into a script unchecked");
  assert.equal(selectTabScript("com.mitchellh.ghostty", "/dev/ttys001"), null, "only Terminal and iTerm2 select tabs");
  assert.ok(selectTabScript("com.googlecode.iterm2", "/dev/ttys001")!.some((l) => l.includes('tty of s is "/dev/ttys001"')));
});

// ---------- real holders ----------

/** An outer terminal (a node-pty) running `clusty run [args] -- <fake agent>`. */
function outerRun(args: string[], env: Record<string, string> = {}) {
  const p = pty.spawn(process.execPath, ["--disable-warning=ExperimentalWarning", MAIN, "run", ...args, "--", process.execPath, CHILD, "0"], {
    cols: 100, rows: 30, cwd: HOME, encoding: null,
    env: { PATH: process.env.PATH ?? "", HOME, PAJAMA_HOME: PH, TERM: "xterm-256color", ...env },
  });
  let buf = Buffer.alloc(0);
  p.onData((d: Buffer | string) => { buf = Buffer.concat([buf, typeof d === "string" ? Buffer.from(d) : d]); });
  const exit = new Promise<number>((r) => p.onExit((e) => r(e.exitCode)));
  const text = () => buf.toString("latin1");
  return { p, exit, text, sid: () => /SID=([0-9a-f]{16})/.exec(text())?.[1] ?? null };
}

/** Real ps and lsof, recorded fake osascript and open (the test never raises a real app). */
function execWith(answers: { running?: string; select?: string } = {}) {
  const calls: string[][] = [];
  const exec = (file: string, args: string[]) => new Promise<string>((resolve) => {
    if (file === "/usr/bin/osascript" || file === "/usr/bin/open") {
      calls.push([file, ...args]);
      if (file === "/usr/bin/open") return resolve("");
      return resolve(args.length === 2 ? (answers.running ?? "true") + "\n" : (answers.select ?? "ok") + "\n");
    }
    execFile(file, args, { timeout: 3000 }, (_e, out) => resolve(String(out ?? "")));
  });
  return { calls, exec };
}

const detachedChild = (id: string, cwd: string, _argv: string[], home: string) => spawnDetachedHolder(id, cwd, [process.execPath, CHILD, "0"], home);

test("real holders: --group and CLUSTY_GROUP, moves, nesting, titles to the outer terminal, show on computer, restart and prune", { timeout: 60_000 }, async (t) => {
  const mac = process.platform === "darwin";
  const A = outerRun(["--group", "Build"], { __CFBundleIdentifier: "com.apple.Terminal", TERM_PROGRAM: "Apple_Terminal" });
  const B = outerRun([], { CLUSTY_GROUP: "Build", TERM_PROGRAM: "ghostty" });
  const C = outerRun([], { __CFBundleIdentifier: "com.mitchellh.ghostty", TERM_PROGRAM: "ghostty" });
  t.after(() => { for (const o of [A, B, C]) { try { o.p.kill(); } catch { /* gone */ } } });
  const [a, b, c] = await Promise.all([A, B, C].map((o, i) => until(o.sid, `outer ${i} ready`)));

  const fx = execWith();
  const pb = new PtyBackend({ home: PH, relistMs: 200, exec: fx.exec, spawnDetached: detachedChild });
  const comp = new CompositeBackend([{ name: "pty", prefix: "pty-", source: pb }]);
  t.after(() => comp.stop());
  await comp.start();
  await until(() => comp.tree.tabs.length === 3, "three tabs");
  const tab = (h: string) => comp.findTab(`pty-t${h}`)!;
  const build = await until(() => comp.tree.groups.find((g) => g.name === "Build" && g.tabIds.length === 2), "Build group from --group and CLUSTY_GROUP");
  assert.deepEqual(new Set(build.tabIds), new Set([`pty-t${a}`, `pty-t${b}`]));
  assert.deepEqual([build.source, build.canNest, build.windowId], ["pty", true, tab(a).windowId], "group and tab share the window (the agent adapter checks it)");
  assert.deepEqual([tab(c).groupId, tab(c).source, tab(a).canFocus, tab(b).canFocus], [null, "pty", mac, false], "B has no bundle id: it cannot be raised");
  assert.deepEqual([...(await comp.programNamedTabs())!].sort(), [`pty-t${a}`, `pty-t${b}`].sort(), "a --group name came from a program");

  // Phone group ops through the composite.
  const solo = await comp.createGroup("Solo", "#112233", [`pty-t${c}`]);
  assert.deepEqual(solo.tabIds, [`pty-t${c}`]);
  await comp.setGroupParent(solo.groupId, build.id);
  await comp.moveTab(`pty-t${b}`, solo.groupId, 0);
  await comp.moveTab(`pty-t${a}`, null);
  assert.deepEqual(comp.findGroup(solo.groupId)!.tabIds, [`pty-t${b}`, `pty-t${c}`]);
  assert.equal(comp.findGroup(solo.groupId)!.parentId, build.id);
  assert.deepEqual(comp.findGroup(build.id)!.tabIds, [], "a parent whose tabs all sit in a sub-group has none of its own");
  assert.deepEqual(comp.tree.tabs.map((x) => x.id), [`pty-t${b}`, `pty-t${c}`, `pty-t${a}`], "tree order: groups first, then ungrouped");
  assert.deepEqual(comp.tree.tabs.map((x) => x.index), [0, 1, 2]);
  await assert.rejects(comp.createGroup("Deep", "#000000", [`pty-t${a}`], solo.groupId), { code: "E_UNSUPPORTED", message: "Groups nest only one level deep." });
  await comp.renameGroup(build.id, "Ship");
  await comp.colorGroup(build.id, "#abcdef");
  assert.deepEqual([comp.findGroup(build.id)!.name, comp.findGroup(build.id)!.color], ["Ship", "#abcdef"]);
  assert.deepEqual([...(await comp.programNamedTabs())!], [], "renamed from the phone");

  // A phone title reaches the outer terminal as OSC 2, never the agent's input.
  await comp.renameTab(`pty-t${c}`, "Deploy\u0007 box");
  await until(() => C.text().includes("\x1b]2;Deploy  box\x07"), "OSC 2 title in the outer terminal");
  assert.equal(tab(c).title, "Deploy  box");
  C.p.write("z");
  await until(() => C.text().includes("IN 7a"), "the agent still reads its input");
  assert.ok(!/IN [0-9a-f]*1b5d32/.test(C.text()), "the title never went to the agent");

  // Show on computer.
  if (mac) {
    await comp.focusTab(`pty-t${a}`);
    assert.equal(fx.calls.length, 2);
    assert.deepEqual(fx.calls[0], ["/usr/bin/osascript", "-e", 'application id "com.apple.Terminal" is running']);
    assert.match(fx.calls[1].join("\n"), /if tty of t is "\/dev\/ttys\d+" then/, "Terminal.app: the exact tab by the outer tty");
    await comp.focusTab(`pty-t${c}`);
    assert.deepEqual(fx.calls.slice(2), [["/usr/bin/osascript", "-e", 'application id "com.mitchellh.ghostty" is running'], ["/usr/bin/open", "-b", "com.mitchellh.ghostty"]], "Ghostty: the app comes to the front");
    const down = execWith({ running: "false" });
    const pb2 = new PtyBackend({ home: PH, relistMs: 60_000, exec: down.exec });
    await pb2.start();
    await until(() => pb2.findTab(`t${c}`), "second view");
    await assert.rejects(pb2.focusTab(`t${c}`), { code: "E_UNSUPPORTED", message: "Ghostty isn't open on the computer anymore, so the tab can't be shown." });
    assert.ok(!down.calls.some((x) => x[0] === "/usr/bin/open"), "never launches an app that is not running");
    pb2.stop();
  } else {
    await assert.rejects(comp.focusTab(`pty-t${a}`), { code: "E_UNSUPPORTED" });
  }
  await assert.rejects(comp.focusTab(`pty-t${b}`), { code: "E_UNSUPPORTED" });

  // Yap Lord's spawn_worker on a pty-only machine: a tab, then a group of it. And a tab straight into a group.
  const w = await comp.createTab({ cwd: HOME });
  const wg = await comp.createGroup("Workers", "#00ff00", [w.tabId]);
  const w2 = await comp.createTab({ groupId: wg.groupId, cwd: HOME });
  assert.deepEqual(comp.findGroup(wg.groupId)!.tabIds, [w.tabId, w2.tabId]);
  assert.equal(comp.findTab(w2.tabId)!.canFocus, false, "a phone tab has no window on the computer");
  await assert.rejects(comp.focusTab(w2.tabId), { code: "E_UNSUPPORTED", message: "This tab runs in the background on the computer, it has no window to show." });

  // Bridge restart: groups, nesting, colors and titles come back.
  comp.stop();
  const pb3 = new PtyBackend({ home: PH, relistMs: 200, exec: fx.exec });
  const comp3 = new CompositeBackend([{ name: "pty", prefix: "pty-", source: pb3 }]);
  t.after(() => comp3.stop());
  await comp3.start();
  await until(() => comp3.tree.tabs.length === 5, "all five tabs after the restart");
  assert.deepEqual(comp3.tree.groups.map((g) => [g.name, g.color, g.parentId, g.tabIds.length]).sort(), [["Ship", "#abcdef", null, 0], ["Solo", "#112233", build.id, 2], ["Workers", "#00ff00", null, 2]]);
  assert.equal(comp3.findTab(`pty-t${c}`)!.title, "Deploy  box");

  // A holder that ends leaves its group, the empty group goes, the title is forgotten.
  await comp3.closeTab(w.tabId);
  await comp3.closeTab(w2.tabId);
  C.p.write("q");
  await C.exit;
  await until(() => !comp3.tree.groups.some((g) => g.name === "Workers") && comp3.tree.tabs.length === 2, "closed tabs pruned");
  await until(() => !JSON.parse(fs.readFileSync(ptyGroupsFile(PH), "utf8")).titles[c], "title pruned from the file");
  await comp3.deleteGroup(build.id);
  assert.equal(comp3.findGroup(solo.groupId)!.parentId, null, "a deleted parent's sub-group becomes top-level");
  assert.equal(fs.statSync(ptyGroupsFile(PH)).mode & 0o777, 0o600);
});

test("server: a terminal error reaches the phone as a sentence plus a code, hello says groups.any", { timeout: 60_000 }, async (t) => {
  const D = outerRun(["--group", "One"]);
  const E = outerRun(["--group", "Two"]);
  t.after(() => { for (const o of [D, E]) { try { o.p.kill(); } catch { /* gone */ } } });
  await Promise.all([D, E].map((o) => until(o.sid, "outer ready")));
  const { loadConfig } = await import("../src/config.ts");
  const { BridgeServer } = await import("../src/server/server.ts");
  const { createAgent } = await import("../src/agent/echo.ts");
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "pty", relistMs: 200 }, agentFactory: createAgent });
  t.after(() => server.stop());
  await server.iterm.start();
  const one = await until(() => server.iterm.tree.groups.find((g) => g.name === "One"), "group One");
  const two = await until(() => server.iterm.tree.groups.find((g) => g.name === "Two"), "group Two");
  assert.ok(server.machine.features.includes("groups.any"));
  await server.iterm.setGroupParent(two.id, one.id);

  const sent: Array<Record<string, unknown>> = [];
  const conn = { authed: true, deviceId: "PAJAMA-TEST", touchedAt: Date.now(), send: (o: Record<string, unknown>) => sent.push(o), wire: { close() {} } };
  const s = server as unknown as { devices: unknown; onText(c: unknown, text: string): void };
  s.devices = { get: () => ({ id: "PAJAMA-TEST" }), touch() {}, liveIds: () => ["PAJAMA-TEST"] };
  s.onText(conn, JSON.stringify({ t: "group.parent", id: "7", groupId: one.id, parentId: two.id }));
  const r = await until(() => sent.find((m) => m.id === "7"), "reply");
  assert.deepEqual(r, { t: "err", id: "7", error: "Groups nest only one level deep.", code: "E_UNSUPPORTED" });
});
