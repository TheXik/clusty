// "Any terminal" (PLAN.md): the composite backend, the holder's passthrough and size rules with a
// fake PTY, shims on temp rc files, hook mapping through CLUSTY_SESSION_ID, the new providers.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

// Short paths: a unix socket path is capped at 104 bytes on macOS.
const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-at-"));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const { CompositeBackend } = await import("../src/terminal/composite.ts");
const { Holder, exitCodeOf } = await import("../src/pty/holder.ts");
const { encode, FrameDecoder, T, parseJson, endpointFor, metaFor } = await import("../src/pty/protocol.ts");
const { installShims, uninstallShims, shimsStatus, renderBlock, renderPowerShell, BEGIN, END, SHIM_AGENTS, writePowerShellBlock } = await import("../src/pty/shims.ts");
const { mapToPane, parseHookLine, HookServer } = await import("../src/hooks/server.ts");
const { mapInput } = await import("../src/hooks/agent-hook.mjs");
const { installAgentHooks, agentHooksStatus, uninstallAgentHooks, installOpenCodePlugin, openCodePluginStatus, uninstallOpenCodePlugin, renderOpenCodePlugin } = await import("../src/hooks/agent-install.ts");
const { agentTweaks, parseRunArgs } = await import("../src/pty/run.ts");
const { ampStatus } = await import("../src/pty/backend.ts");
const { Screen } = await import("../src/pty/screen.ts");
const { PROVIDERS } = await import("../src/providers/registry.ts");
const { cleanHookEvent } = await import("../../agent/src/hookstate.ts");

// ---------- composite ----------

type Calls = Array<[string, ...unknown[]]>;
function fakeSource(name: string, o: { groups?: boolean; connected?: boolean } = {}) {
  const calls: Calls = [];
  const src = Object.assign(new EventEmitter(), {
    calls,
    connected: o.connected ?? true,
    permissionProblem: o.connected === false ? `${name} is down` : null,
    tree: {
      groups: o.groups ? [{ id: "g1", name: "G", color: null, collapsed: false, windowId: "w1", tabIds: ["t1"], parentId: null }] : [],
      tabs: [{ id: "t1", title: `${name} tab`, groupId: o.groups ? "g1" : null, windowId: "w1", index: 0, sessions: [{ id: "s1", title: "", cwd: null, job: "zsh", cols: 80, rows: 24, claude: null }] }],
    },
    async start() { calls.push(["start"]); },
    stop() { calls.push(["stop"]); },
    async relist() {},
    findTab(id: string) { return src.tree.tabs.find((t) => t.id === id); },
    findGroup(id: string) { return src.tree.groups.find((g) => g.id === id); },
    findSession(id: string) { return src.tree.tabs[0].sessions.find((s) => s.id === id); },
    async sessionVars(sid: string, names: string[]) { calls.push(["sessionVars", sid, names]); return names.map(() => name); },
    async freshStatus(sid: string) { calls.push(["freshStatus", sid]); return null; },
    async freshScreenText(sid: string) { calls.push(["freshScreenText", sid]); return name; },
    async screenFrame(sid: string) { calls.push(["screenFrame", sid]); return { cols: 1, rows: 1, cursor: { x: 0, y: 0 }, ansi: name }; },
    async trailingLines(sid: string) { calls.push(["trailingLines", sid]); return []; },
    async subscribeScreen(sid: string) { calls.push(["sub", sid]); },
    async unsubscribeScreen(sid: string) { calls.push(["unsub", sid]); },
    async sendText(sid: string, text: string) { calls.push(["sendText", sid, text]); },
    async createTab(opts: unknown) { calls.push(["createTab", opts]); return { tabId: "t9", sessionId: "s9", windowId: "w1" }; },
    async closeTab(id: string) { calls.push(["closeTab", id]); },
    async renameTab(id: string, t: string) { calls.push(["renameTab", id, t]); },
    async focusTab(id: string) { calls.push(["focusTab", id]); },
    async sessionPids() { return new Map([[100, "s1"]]); },
  });
  if (o.groups) {
    Object.assign(src, {
      nestedGroups: true,
      async moveTab(id: string, g: unknown, i: unknown) { calls.push(["moveTab", id, g, i]); },
      async createGroup(n: string, c: string, ids?: string[], p?: string) { calls.push(["createGroup", n, c, ids, p]); return { groupId: "g2", tabIds: ids ?? ["t5"] }; },
      async renameGroup(id: string, n: string) { calls.push(["renameGroup", id, n]); },
      async colorGroup(id: string, c: string) { calls.push(["colorGroup", id, c]); },
      async deleteGroup(id: string) { calls.push(["deleteGroup", id]); },
      async setGroupParent(id: string, p: string | null) { calls.push(["setGroupParent", id, p]); },
      async programNamedTabs() { return new Set(["t1"]); },
    });
  }
  return src;
}

test("composite: merges trees with per-source prefixes, the first source keeps its ids", async () => {
  const a = fakeSource("iterm2", { groups: true });
  const b = fakeSource("pty");
  const c = new CompositeBackend([{ name: "iterm2", prefix: "", source: a as never }, { name: "pty", prefix: "pty-", source: b as never }]);
  await c.start();
  assert.deepEqual(c.tree.tabs.map((t) => [t.id, t.groupId, t.windowId, t.sessions[0].id]), [["t1", "g1", "w1", "s1"], ["pty-t1", null, "pty-w1", "pty-s1"]]);
  assert.deepEqual(c.tree.groups.map((g) => [g.id, g.tabIds, g.windowId]), [["g1", ["t1"], "w1"]]);
  assert.equal(c.findSession("pty-s1")?.id, "pty-s1");
  assert.equal(c.idOf("pty", "s1"), "pty-s1");
  // An id of the unprefixed source that looks like another source's is dropped, never shared.
  a.tree.tabs.push({ id: "pty-t1", title: "evil", groupId: null, windowId: "w1", index: 1, sessions: [{ id: "pty-s1", title: "", cwd: null, job: "zsh", cols: 1, rows: 1, claude: null }] });
  a.emit("tree");
  assert.equal(c.tree.tabs.filter((t) => t.id === "pty-t1").length, 1);
  assert.equal(c.tree.tabs.find((t) => t.id === "pty-t1")!.title, "pty tab");
  assert.equal(c.idOf("iterm2", "pty-s1"), null);
});

test("composite: every call routes to its source with the prefix stripped", async () => {
  const a = fakeSource("iterm2", { groups: true });
  const b = fakeSource("pty");
  const c = new CompositeBackend([{ name: "iterm2", prefix: "", source: a as never }, { name: "pty", prefix: "pty-", source: b as never }]);
  await c.start();
  assert.deepEqual(await c.sessionVars("pty-s1", ["jobName"]), ["pty"]);
  assert.deepEqual(await c.sessionVars("s1", ["jobName"]), ["iterm2"]);
  await c.sendText("pty-s1", "hi\r");
  assert.deepEqual(b.calls.at(-1), ["sendText", "s1", "hi\r"]);
  assert.equal((await c.screenFrame("pty-s1")).ansi, "pty");
  assert.equal(await c.freshScreenText("s1"), "iterm2");
  const screens: string[] = [];
  c.on("screen", (sid: string) => screens.push(sid));
  b.emit("screen", "s1");
  a.emit("screen", "s1");
  assert.deepEqual(screens, ["pty-s1", "s1"]);
  await c.closeTab("pty-t1");
  assert.deepEqual(b.calls.at(-1), ["closeTab", "t1"]);
  await c.renameTab("t1", "x");
  assert.deepEqual(a.calls.at(-1), ["renameTab", "t1", "x"]);
  assert.deepEqual([...(await c.sessionPids())].sort(), [[100, "pty-s1"]], "same pid in both fakes: one wins, ids are prefixed");
  // New tabs: a group picks its source, else the first connected one.
  assert.deepEqual(await c.createTab({ groupId: "g1", cwd: "/tmp" }), { tabId: "t9", sessionId: "s9", windowId: "w1" });
  assert.deepEqual(a.calls.at(-1), ["createTab", { groupId: "g1", cwd: "/tmp" }]);
  assert.deepEqual(await c.createTab({ windowId: "pty-w1" }), { tabId: "pty-t9", sessionId: "pty-s9", windowId: "pty-w1" });
  assert.deepEqual(b.calls.at(-1), ["createTab", { windowId: "w1" }]);
  // Groups: only where they exist, and never across sources.
  await c.moveTab("t1", "g1", 0);
  assert.deepEqual(a.calls.at(-1), ["moveTab", "t1", "g1", 0]);
  await assert.rejects(c.moveTab("pty-t1", "g1"), { code: "E_SOURCE_MISMATCH", message: "That tab is in another terminal and this group is in iTerm2, so it can't move there." });
  await assert.rejects(c.moveTab("pty-t1", null), { code: "E_UNSUPPORTED" });
  assert.deepEqual(await c.createGroup("N", "#ffffff", ["t1"]), { groupId: "g2", tabIds: ["t1"] });
  await assert.rejects(c.createGroup("N", "#ffffff", ["pty-t1"]), { code: "E_UNSUPPORTED" });
  await assert.rejects(c.createGroup("N", "#ffffff", ["t1", "pty-t1"]), { code: "E_SOURCE_MISMATCH" });
  await c.renameGroup("g1", "R");
  await c.colorGroup("g1", "#000000");
  await c.setGroupParent("g1", null);
  await c.deleteGroup("g1");
  assert.deepEqual(a.calls.slice(-4).map((x) => x[0]), ["renameGroup", "colorGroup", "setGroupParent", "deleteGroup"]);
  assert.equal(c.nestedGroups, true);
  assert.deepEqual([...(await c.programNamedTabs())!], ["t1"], "a source without groups names no tabs");
  // A session rename on a source that cannot name panes stays on the bridge, no error.
  await c.renameSession("pty-s1", "x");
});

test("composite: a source that fails to start never keeps the others off, connection notices come from the first", async () => {
  const a = fakeSource("tmux", { connected: false });
  a.start = async () => { throw new Error("no tmux"); };
  const b = fakeSource("pty");
  const c = new CompositeBackend([{ name: "tmux", prefix: "", source: a as never }, { name: "pty", prefix: "pty-", source: b as never }]);
  const ev: string[] = [];
  c.on("connected", () => ev.push("c"));
  c.on("disconnected", () => ev.push("d"));
  await c.start();
  assert.equal(c.connected, true);
  assert.equal(c.permissionProblem, null);
  assert.equal(c.tree.tabs.length, 2);
  b.connected = false;
  b.emit("disconnected");
  assert.deepEqual(ev, [], "only the first source's own events pass through");
  assert.equal(c.permissionProblem, "tmux is down");
  // A new tab with no group goes to the first connected source.
  b.connected = true;
  await c.createTab({});
  assert.equal(b.calls.at(-1)![0], "createTab");
  assert.throws(() => new CompositeBackend([{ name: "x", prefix: "pty-", source: a as never }, { name: "y", prefix: "", source: b as never }]), /bad prefix/);
});

// ---------- holder (fake PTY) ----------

function fakePty() {
  const written: Buffer[] = [];
  const sizes: Array<[number, number]> = [];
  const kills: string[] = [];
  let onData: (d: Buffer) => void = () => {};
  let onExit: (e: { exitCode: number; signal?: number }) => void = () => {};
  const child = {
    pid: 4242, ttyPath: "/dev/ttys999",
    onData: (cb: typeof onData) => { onData = cb; },
    onExit: (cb: typeof onExit) => { onExit = cb; },
    write: (d: Buffer) => { written.push(Buffer.from(d)); },
    resize: (c: number, r: number) => { sizes.push([c, r]); },
    kill: (s?: string) => { kills.push(s ?? "SIGHUP"); },
  };
  let spawned: { file: string; args: string[]; o: { cols: number; rows: number; env: NodeJS.ProcessEnv; name: string } } | null = null;
  const spawn = (file: string, args: string[], o: never) => { spawned = { file, args, o }; return child; };
  return { child, written, sizes, kills, spawn, out: (d: Buffer) => onData(d), exit: (e: { exitCode: number; signal?: number }) => onExit(e), get spawned() { return spawned!; } };
}

/** A protocol client over the holder's endpoint, collecting frames. */
async function client(ep: string, hello: Record<string, unknown>) {
  const sock = net.createConnection(ep);
  const frames: Array<{ type: number; payload: Buffer }> = [];
  const dec = new FrameDecoder((type, payload) => frames.push({ type, payload }));
  sock.on("data", (d: Buffer) => dec.push(d));
  await new Promise<void>((r) => sock.once("connect", () => r()));
  sock.write(encode(T.HELLO, { v: 1, ...hello }));
  const output = () => Buffer.concat(frames.filter((f) => f.type === T.OUTPUT).map((f) => f.payload));
  const until = async (pred: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!pred()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 10)); }
  };
  return { sock, frames, output, until };
}

const ALL_BYTES = Buffer.from(Array.from({ length: 256 }, (_, i) => i));

test("holder: every byte passes through both ways unchanged, the env carries the session id, TERM and TERM_PROGRAM stay", async () => {
  const p = fakePty();
  const input = new PassThrough();
  const output = new PassThrough();
  const got: Buffer[] = [];
  output.on("data", (d: Buffer) => got.push(d));
  const h = new Holder({ argv: ["claude", "--x"], cwd: root, env: { TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", PATH: "/bin" }, spawn: p.spawn as never, home: process.env.PAJAMA_HOME!, detached: false, local: { input, output, size: () => ({ cols: 90, rows: 30 }) } });
  await h.start();
  assert.equal(p.spawned.file, "claude");
  assert.deepEqual(p.spawned.args, ["--x"]);
  assert.equal(p.spawned.o.env.CLUSTY_SESSION_ID, h.id);
  assert.equal(p.spawned.o.env.TERM_PROGRAM, "ghostty");
  assert.equal(p.spawned.o.name, "xterm-ghostty");
  assert.deepEqual([p.spawned.o.cols, p.spawned.o.rows], [90, 30]);
  input.write(ALL_BYTES);
  input.write(Buffer.from("\x1b[200~paste\x1b[201~"));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(Buffer.concat(p.written), Buffer.concat([ALL_BYTES, Buffer.from("\x1b[200~paste\x1b[201~")]));
  p.out(ALL_BYTES);
  p.out(Buffer.from([0xe2, 0x9c])); // a UTF-8 character split across two reads stays split, never re-encoded
  p.out(Buffer.from([0xb3]));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(Buffer.concat(got), Buffer.concat([ALL_BYTES, Buffer.from([0xe2, 0x9c, 0xb3])]));
  // The bridge connects later and gets the replay, then live output, and its input reaches the agent.
  const ep = endpointFor(h.id);
  assert.equal(fs.statSync(ep).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(ep)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(metaFor(h.id)).mode & 0o777, 0o600);
  const b = await client(ep, { role: "bridge" });
  await b.until(() => b.output().length >= 259);
  const info = parseJson<Record<string, unknown>>(b.frames[0].payload)!;
  assert.equal(b.frames[0].type, T.INFO);
  assert.equal(info.childPid, 4242);
  assert.equal(info.holderPid, process.pid);
  assert.equal(info.tty, "/dev/ttys999");
  assert.deepEqual(b.output(), Buffer.concat([ALL_BYTES, Buffer.from([0xe2, 0x9c, 0xb3])]));
  b.sock.write(encode(T.INPUT, Buffer.from("from phone\r")));
  await b.until(() => Buffer.concat(p.written).toString("latin1").endsWith("from phone\r"));
  p.out(Buffer.from("live"));
  await b.until(() => b.output().toString("latin1").endsWith("live"));
  // Exit: code to every client, files gone.
  p.exit({ exitCode: 3 });
  assert.deepEqual(await h.done, { code: 3, signal: null });
  await b.until(() => b.frames.some((f) => f.type === T.EXIT));
  assert.equal(parseJson<{ code: number }>(b.frames.find((f) => f.type === T.EXIT)!.payload)!.code, 3);
  assert.equal(fs.existsSync(ep), false);
  assert.equal(fs.existsSync(metaFor(h.id)), false);
});

test("holder: the most recently active terminal sets the size, the bridge never does, KILL ends the agent", async () => {
  const p = fakePty();
  let localSize = { cols: 100, rows: 30 };
  const input = new PassThrough();
  let now = 1000;
  const h = new Holder({ argv: ["codex"], cwd: root, env: {}, spawn: p.spawn as never, home: process.env.PAJAMA_HOME!, detached: false, local: { input, output: new PassThrough(), size: () => localSize }, now: () => now });
  await h.start();
  const ep = endpointFor(h.id);
  const bridge = await client(ep, { role: "bridge", cols: 10, rows: 5 });
  await bridge.until(() => bridge.frames.length > 0);
  assert.deepEqual(h.currentSize, { cols: 100, rows: 30 }, "the bridge has no size");
  now = 2000;
  const att = await client(ep, { role: "attach", cols: 80, rows: 24 });
  await att.until(() => p.sizes.length === 1);
  assert.deepEqual(p.sizes.at(-1), [80, 24], "a fresh attach takes over");
  await bridge.until(() => bridge.frames.some((f) => f.type === T.SIZE));
  now = 3000;
  input.write("x");
  await att.until(() => p.sizes.length === 2);
  assert.deepEqual(p.sizes.at(-1), [100, 30], "typing in the outer terminal takes it back");
  now = 4000;
  att.sock.write(encode(T.RESIZE, { cols: 132, rows: 50 }));
  await att.until(() => p.sizes.length === 3);
  assert.deepEqual(p.sizes.at(-1), [132, 50]);
  now = 5000;
  localSize = { cols: 120, rows: 40 };
  h.localResized();
  assert.deepEqual(p.sizes.at(-1), [120, 40], "SIGWINCH of the outer terminal");
  now = 6000;
  att.sock.write(encode(T.INPUT, Buffer.from("y")));
  await att.until(() => p.sizes.length === 5);
  att.sock.destroy();
  await att.until(() => p.sizes.length === 6);
  assert.deepEqual(p.sizes.at(-1), [120, 40], "the attach left: back to the outer terminal");
  bridge.sock.write(encode(T.KILL, {}));
  await bridge.until(() => p.kills.length === 1);
  assert.deepEqual(p.kills, ["SIGHUP"]);
  h.signal("SIGTERM");
  assert.deepEqual(p.kills, ["SIGHUP", "SIGTERM"]);
  p.exit({ exitCode: 0, signal: 1 });
  assert.deepEqual(await h.done, { code: 129, signal: 1 });
});

test("holder: a bad hello or a silent client is dropped, exit codes follow the shell rule", async () => {
  assert.equal(exitCodeOf({ exitCode: 0, signal: 15 }), 143);
  assert.equal(exitCodeOf({ exitCode: 7 }), 7);
  const p = fakePty();
  const h = new Holder({ argv: ["x"], cwd: root, env: {}, spawn: p.spawn as never, home: process.env.PAJAMA_HOME!, detached: true, cols: 70, rows: 20 });
  await h.start();
  assert.deepEqual(h.currentSize, { cols: 70, rows: 20 });
  const bad = await client(endpointFor(h.id), { role: "root" });
  await new Promise<void>((r) => bad.sock.on("close", () => r()));
  const raw = net.createConnection(endpointFor(h.id));
  await new Promise<void>((r) => raw.once("connect", () => r()));
  raw.write(encode(T.INPUT, Buffer.from("no hello")));
  await new Promise<void>((r) => raw.on("close", () => r()));
  assert.equal(p.written.length, 0, "nothing reaches the agent before a hello");
  p.exit({ exitCode: 0 });
  await h.done;
});

test("run args and agent tweaks: aider gets the notification hook, amp rings the bell, nothing else changes", () => {
  assert.deepEqual(parseRunArgs(["--", "claude", "--continue"], "/x"), { detached: false, cwd: "/x", argv: ["claude", "--continue"] });
  assert.deepEqual(parseRunArgs(["--detached", "--id", "0123456789abcdef", "--cwd", "/tmp", "--cols", "80", "--rows", "24", "--", "zsh", "-l"]).argv, ["zsh", "-l"]);
  assert.throws(() => parseRunArgs(["--id", "nope", "--", "x"]), /16 hex/);
  assert.throws(() => parseRunArgs([]), /usage/);
  const o = { node: "/usr/bin/node", hookScript: "/h/hooks/agent-hook.mjs", hookSock: "/h/hooks/hooks.sock", exists: () => true };
  const a = agentTweaks(["aider", "--model", "x"], {}, o);
  assert.deepEqual(a.argv, ["aider", "--notifications", "--notifications-command", "exec '/usr/bin/node' '/h/hooks/agent-hook.mjs' '/h/hooks/hooks.sock' aider </dev/null", "--model", "x"]);
  assert.deepEqual(agentTweaks(["aider", "--notifications-command", "say hi"], {}, o).argv, ["aider", "--notifications-command", "say hi"], "the user's own command wins");
  assert.deepEqual(agentTweaks(["aider"], {}, { ...o, exists: () => false }).argv, ["aider"], "no hook copy, no flag");
  assert.deepEqual(agentTweaks(["aider"], {}, { ...o, hookSock: "/a b/hooks.sock" }).argv, ["aider"], "a path a shell would split is never written");
  assert.equal(agentTweaks(["/opt/bin/amp"], {}, o).env.AMP_FORCE_BEL, "1");
  assert.equal(agentTweaks(["amp"], { AMP_FORCE_BEL: "0" }, o).env.AMP_FORCE_BEL, "0");
  assert.deepEqual(agentTweaks(["claude", "-p"], { A: "1" }, o), { argv: ["claude", "-p"], env: { A: "1" } });
});

test("amp status from the bell, screen frames from the headless emulator", async () => {
  assert.equal(ampStatus({ bellAt: 0, inAt: 100, outAt: 200 }, 1000), "working");
  assert.equal(ampStatus({ bellAt: 300, inAt: 100, outAt: 200 }, 1000), "idle");
  assert.equal(ampStatus({ bellAt: 0, inAt: 100, outAt: 200 }, 9000), "idle");
  const s = new Screen(20, 3);
  s.write(Buffer.from("plain \x1b[1;31mred\x1b[0m\r\nline2 \x1b[38;2;1;2;3mrgb\x1b[0m\x07\x1b]0;my title\x07"));
  const f = await s.frame();
  assert.equal(f.cols, 20);
  assert.equal(f.rows, 3);
  assert.ok(f.ansi.startsWith("\x1b[H\x1b[2J"));
  assert.ok(f.ansi.includes("\x1b[0;1;31mred"), JSON.stringify(f.ansi));
  assert.ok(f.ansi.includes("\x1b[0;38;2;1;2;3mrgb"), JSON.stringify(f.ansi));
  assert.deepEqual(f.cursor, { x: 9, y: 1 });
  assert.equal((await s.text()).split("\n")[1], "line2 rgb");
  assert.equal(s.title, "my title");
  assert.ok(s.bellAt > 0);
  const tail = await s.trailing(2);
  assert.equal(tail.length, 2);
  s.dispose();
});

// ---------- shims ----------

test("shims: one marker block per rc file, backup first, idempotent, uninstall restores the file exactly", () => {
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const zshrc = path.join(home, ".zshrc");
  const original = "export PATH=/x:$PATH\nalias ll='ls -l'\n";
  fs.writeFileSync(zshrc, original, { mode: 0o640 });
  const clusty = "/opt/clusty it's/bin/clusty";
  const env = { SHELL: "/bin/zsh" };
  const now = new Date("2026-12-04T10:00:00Z");
  const r1 = installShims({ home, clusty, env, now });
  assert.deepEqual(r1.map((r) => [r.shell, r.changed]), [["zsh", true]], "only the login shell and existing rc files");
  assert.ok(r1[0].backup && fs.readFileSync(r1[0].backup, "utf8") === original);
  const once = fs.readFileSync(zshrc, "utf8");
  assert.ok(once.startsWith(original));
  assert.equal(once.split(BEGIN).length, 2);
  assert.equal(fs.statSync(zshrc).mode & 0o777, 0o640, "mode kept");
  for (const a of SHIM_AGENTS) assert.ok(once.includes(`${a}() { __clusty_run ${a} "$@"; }`), a);
  assert.ok(once.includes(`'/opt/clusty it'\\''s/bin/clusty' run -- "$@"`), "the launcher path is single-quoted");
  const r2 = installShims({ home, clusty, env, now: new Date("2026-12-04T11:00:00Z") });
  assert.equal(r2[0].changed, false);
  assert.equal(r2[0].backup, undefined, "no change, no backup");
  assert.equal(fs.readFileSync(zshrc, "utf8"), once);
  // A newer launcher path replaces the block in place of adding a second one.
  installShims({ home, clusty: "/new/bin/clusty", env, now: new Date("2026-12-04T12:00:00Z") });
  const twice = fs.readFileSync(zshrc, "utf8");
  assert.equal(twice.split(BEGIN).length, 2);
  assert.ok(twice.includes("'/new/bin/clusty'"));
  assert.deepEqual(shimsStatus({ home, clusty: "/new/bin/clusty", env }).map((s) => [s.shell, s.state]), [["zsh", "current"], ["bash", "absent"], ["fish", "absent"]]);
  assert.equal(shimsStatus({ home, clusty, env })[0].state, "outdated");
  // fish and bash on request, fish in its config.fish.
  installShims({ home, clusty, env, shells: ["bash", "fish"], now });
  const fish = fs.readFileSync(path.join(home, ".config", "fish", "config.fish"), "utf8");
  assert.ok(fish.includes("function cursor-agent; __clusty_run cursor-agent $argv; end"));
  assert.ok(fs.readFileSync(path.join(home, ".bashrc"), "utf8").includes("__clusty_run()"));
  const u = uninstallShims({ home, env, now: new Date("2026-12-04T13:00:00Z") });
  assert.deepEqual(u.map((r) => [r.shell, r.changed]), [["zsh", true], ["bash", true], ["fish", true]]);
  assert.equal(fs.readFileSync(zshrc, "utf8"), original, "the user's file is back byte for byte");
  assert.equal(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), "");
  assert.equal(uninstallShims({ home, env })[0].changed, false);
  // A broken block (no end marker) is never guessed at.
  fs.writeFileSync(zshrc, `${original}${BEGIN}\nfoo\n`);
  assert.throws(() => installShims({ home, clusty, env }), /no end marker/);
  assert.ok(!fs.readFileSync(zshrc, "utf8").includes(END));
});

test("shims: a symlinked rc file is edited at its target, PowerShell is a generated file only", () => {
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const dots = fs.mkdtempSync(path.join(root, "dots-"));
  fs.writeFileSync(path.join(dots, "bashrc"), "# mine\n");
  fs.symlinkSync(path.join(dots, "bashrc"), path.join(home, ".bashrc"));
  installShims({ home, clusty: "/c/bin/clusty", env: { SHELL: "/bin/bash" } });
  assert.ok(fs.lstatSync(path.join(home, ".bashrc")).isSymbolicLink(), "the link stays a link");
  assert.ok(fs.readFileSync(path.join(dots, "bashrc"), "utf8").includes(BEGIN));
  const ps = renderPowerShell("C:\\Users\\me\\clusty.cmd");
  assert.ok(ps.includes("function claude { __ClustyRun 'claude' $args }"));
  assert.ok(ps.includes("Get-Command $Name -CommandType Application, ExternalScript"));
  const file = writePowerShellBlock(path.join(root, "pj-ps"), "C:\\c.cmd");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.throws(() => renderBlock("zsh", "relative/clusty"), /absolute/);
});

// ---------- hooks ----------

function ptyBackend() {
  return {
    tree: { groups: [], tabs: [{ id: "pty-tX", title: "", groupId: null, windowId: "pty-pty", index: 0, sessions: [{ id: "pty-0123456789abcdef", title: "", cwd: null, job: "2.1.329", cols: 80, rows: 24, claude: null }, { id: "s-tty", title: "", cwd: null, job: "2.1.329", cols: 80, rows: 24, claude: null }] }] },
    findSession: (sid: string) => ({ id: sid, job: sid === "s-oc" ? "opencode" : "2.1.329" }) as never,
    sessionVars: async () => [null],
  };
}

test("hook lines: CLUSTY_SESSION_ID and the new providers parse, anything else is refused", () => {
  const base = { v: 1, event: "Stop", sessionId: "c1" };
  assert.equal(parseHookLine(JSON.stringify({ ...base, clusty: "0123456789abcdef" }))!.clusty, "0123456789abcdef");
  assert.equal(parseHookLine(JSON.stringify({ ...base, clusty: "../../etc" }))!.clusty, undefined);
  for (const p of ["gemini", "opencode", "aider"]) assert.equal(parseHookLine(JSON.stringify({ ...base, provider: p }))!.provider, p);
  assert.equal(parseHookLine(JSON.stringify({ ...base, provider: "amp" })), null, "amp has no hooks, a line claiming it is forged");
  assert.equal(cleanHookEvent({ sessionId: "pty-0123456789abcdef", claudeSessionId: "x", event: "Stop", ts: 1, verified: true, provider: "opencode" })!.provider, "opencode");
});

test("hook mapping: CLUSTY_SESSION_ID picks the PTY session, the parent must be one of the holder's pids and the verified CLI", async () => {
  const CID = "0123456789abcdef";
  const SID = `pty-${CID}`;
  const provenance = { isClaude: async () => true, verifiedPid: (sid: string) => (sid === SID ? 900 : sid === "s-tty" ? 500 : null), agentOf: async () => "gemini", verifiedAgentPid: () => 901 };
  const pty = async (id: string) => (id === CID ? { sessionId: SID, pids: [800, 900, 901] } : null);
  const d = { backend: ptyBackend(), kind: "iterm2" as const, provenance, ttyOf: async (sid: string) => (sid === "s-tty" ? "/dev/ttys004" : null), pty };
  const line = (o: Record<string, unknown>) => parseHookLine(JSON.stringify({ v: 1, event: "Stop", sessionId: "c1", ...o }))!;
  assert.deepEqual(await mapToPane(line({ clusty: CID }), d, 900), { sessionId: SID, verified: true });
  assert.deepEqual(await mapToPane(line({ clusty: CID }), d, 777), { sessionId: SID, verified: false }, "a process outside the holder");
  // The holder's pid list alone is not enough for Claude: the parent must also be the verified Claude.
  assert.deepEqual(await mapToPane(line({ clusty: CID }), d, 800), { sessionId: SID, verified: false });
  assert.deepEqual(await mapToPane(line({ clusty: CID, provider: "gemini" }), d, 901), { sessionId: SID, verified: true });
  // OpenCode and Aider have no install check: the holder's pids are the proof, and without a holder nothing counts.
  assert.deepEqual(await mapToPane(line({ clusty: CID, provider: "opencode" }), d, 800), { sessionId: SID, verified: true });
  assert.deepEqual(await mapToPane(line({ clusty: CID, provider: "aider" }), d, 4), { sessionId: SID, verified: false });
  assert.equal(await mapToPane(line({ provider: "opencode", tty: "ttys004" }), d, 500), null);
  assert.equal(await mapToPane(line({ clusty: "ffffffffffffffff", provider: "aider" }), d, 500), null);
  // An id no holder has falls back to the other ids (here the tty).
  assert.deepEqual(await mapToPane(line({ clusty: "ffffffffffffffff", tty: "ttys004" }), d, 500), { sessionId: "s-tty", verified: true });
});

test("hook server: an OpenCode line through a holder reaches the agent with its provider", async () => {
  const events: Array<Record<string, unknown>> = [];
  const srv = new HookServer({
    socketPath: path.join(root, "unused.sock"),
    verifyPeer: async () => ({ pid: 50, ppid: 800 }),
    map: (ev, parent) => mapToPane(ev, { backend: ptyBackend(), kind: "pty", provenance: { isClaude: async () => false, verifiedPid: () => null }, pty: async () => ({ sessionId: "pty-0123456789abcdef", pids: [800] }) }, parent),
    onEvent: (e) => events.push(e as never),
  });
  assert.equal(await srv.handle(JSON.stringify({ v: 1, event: "Notification", notificationType: "permission_prompt", message: "OpenCode needs your permission", sessionId: "ses_1", provider: "opencode", clusty: "0123456789abcdef", pid: 50 })), true);
  assert.equal(events[0].provider, "opencode");
  assert.equal(events[0].sessionId, "pty-0123456789abcdef");
  assert.equal(events[0].verified, true);
});

test("agent hook: Gemini CLI, OpenCode and Aider inputs map to HookState events, never prompts or tool input", () => {
  const common = { session_id: "8f1c2d3e-aaaa-bbbb-cccc-111122223333", transcript_path: "/secret/t.json", cwd: "/w", timestamp: "2026-12-04T10:00:00Z" };
  assert.deepEqual(mapInput("gemini", { ...common, hook_event_name: "BeforeTool", tool_name: "run_shell_command", tool_input: { command: "rm -rf /" } }),
    { sessionId: common.session_id, cwd: "/w", event: "PreToolUse", toolName: "run_shell_command" });
  assert.deepEqual(mapInput("gemini", { ...common, hook_event_name: "AfterAgent", prompt: "my secret prompt", prompt_response: "All done." }),
    { sessionId: common.session_id, cwd: "/w", event: "Stop", lastMessage: "All done." });
  assert.deepEqual(mapInput("gemini", { ...common, hook_event_name: "Notification", notification_type: "ToolPermission", message: "Allow run_shell_command?", details: { x: 1 } }),
    { sessionId: common.session_id, cwd: "/w", event: "Notification", notificationType: "permission_prompt", message: "Allow run_shell_command?" });
  assert.equal(mapInput("gemini", { ...common, hook_event_name: "Notification", notification_type: "Other" }), null);
  assert.deepEqual(mapInput("gemini", { ...common, hook_event_name: "SessionEnd", reason: "exit" }), { sessionId: common.session_id, cwd: "/w", event: "SessionEnd" });
  assert.equal(mapInput("gemini", { ...common, hook_event_name: "BeforeModel" }), null);
  assert.deepEqual(mapInput("opencode", { type: "session.idle", sessionID: "ses_abc", cwd: "/w" }), { sessionId: "ses_abc", cwd: "/w", event: "Stop" });
  assert.equal(mapInput("opencode", { type: "permission.asked", sessionID: "ses_abc" }).notificationType, "permission_prompt");
  assert.equal(mapInput("opencode", { type: "message.updated", sessionID: "ses_abc" }), null);
  const old = process.env.CLUSTY_SESSION_ID;
  process.env.CLUSTY_SESSION_ID = "0123456789abcdef";
  try {
    assert.deepEqual(mapInput("aider", {}), { sessionId: "0123456789abcdef", event: "Stop" });
  } finally {
    if (old === undefined) delete process.env.CLUSTY_SESSION_ID; else process.env.CLUSTY_SESSION_ID = old;
  }
  assert.deepEqual(PROVIDERS.gemini.hookEvents, ["BeforeTool", "AfterAgent", "Notification", "SessionEnd"]);
});

test("installers: Gemini CLI hooks in settings.json keep every other setting, the OpenCode plugin file is idempotent and never replaces a foreign file", () => {
  const dir = fs.mkdtempSync(path.join(root, "gem-"));
  const file = path.join(dir, "settings.json");
  fs.writeFileSync(file, JSON.stringify({ theme: "Dracula", hooks: { BeforeTool: [{ matcher: "write_file", hooks: [{ type: "command", command: "mine.sh" }] }] } }, null, 2) + "\n");
  const t = { node: "/usr/local/bin/node", script: "/p/hooks/agent-hook.mjs", sock: "/p/hooks/hooks.sock" };
  const r = installAgentHooks("gemini", file, t, { backup: true });
  assert.deepEqual(r.added, ["BeforeTool", "AfterAgent", "Notification", "SessionEnd"]);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.theme, "Dracula");
  assert.equal(cfg.hooks.BeforeTool.length, 2);
  assert.deepEqual(cfg.hooks.AfterAgent, [{ hooks: [{ type: "command", command: "exec '/usr/local/bin/node' '/p/hooks/agent-hook.mjs' '/p/hooks/hooks.sock' gemini", timeout: 5000 }] }]);
  assert.equal(installAgentHooks("gemini", file, t).changed, false, "idempotent");
  assert.equal(agentHooksStatus("gemini", file, t).installed.length, 4);
  uninstallAgentHooks("gemini", file);
  const back = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(back.hooks, { BeforeTool: [{ matcher: "write_file", hooks: [{ type: "command", command: "mine.sh" }] }] });

  const plug = path.join(dir, "plugins", "clusty-status.js");
  assert.equal(openCodePluginStatus(plug, t), "absent");
  assert.equal(installOpenCodePlugin(plug, t).changed, true);
  assert.equal(installOpenCodePlugin(plug, t).changed, false);
  const text = fs.readFileSync(plug, "utf8");
  assert.ok(text.includes(`const NODE = "/usr/local/bin/node";`) && !text.includes("__CLUSTY_"));
  assert.ok(text.includes("export const ClustyStatus"));
  assert.equal(openCodePluginStatus(plug, t), "current");
  assert.equal(openCodePluginStatus(plug, { ...t, sock: "/q/hooks.sock" }), "outdated");
  assert.throws(() => renderOpenCodePlugin({ ...t, node: "/a b/node" }), /E_UNSAFE_PATH/);
  const foreign = path.join(dir, "plugins", "other.js");
  fs.writeFileSync(foreign, "export const Mine = 1;\n");
  assert.throws(() => installOpenCodePlugin(foreign, t), /E_HOOKS_CONFLICT/);
  assert.equal(uninstallOpenCodePlugin(foreign).changed, false);
  assert.equal(uninstallOpenCodePlugin(plug).changed, true);
  assert.equal(fs.existsSync(plug), false);
});

test("composite: an iTerm2 window id that starts with pty- still routes to iTerm2", async () => {
  const a = fakeSource("iterm2", { groups: true });
  // iTerm2's own window ids look like "pty-<uuid>", the PTY source's prefix.
  a.tree.tabs[0].windowId = "pty-4F2A";
  a.tree.groups[0].windowId = "pty-4F2A";
  const b = fakeSource("pty");
  const c = new CompositeBackend([{ name: "iterm2", prefix: "", source: a as never }, { name: "pty", prefix: "pty-", source: b as never }]);
  await c.start();
  await c.createTab({ windowId: "pty-4F2A" });
  assert.deepEqual(a.calls.find((x) => x[0] === "createTab"), ["createTab", { windowId: "pty-4F2A" }]);
  assert.equal(b.calls.some((x) => x[0] === "createTab"), false);
  await c.createTab({ windowId: "pty-w1" });
  assert.deepEqual(b.calls.find((x) => x[0] === "createTab"), ["createTab", { windowId: "w1" }]);
});

test("composite: tabs carry the terminal app's name for the phone", async () => {
  const a = fakeSource("iterm2", { groups: true });
  const b = Object.assign(fakeSource("pty"), { terminalLabel: (id: string): string | null => (id === "t1" ? "Ghostty" : null) });
  const c = new CompositeBackend([{ name: "iterm2", prefix: "", source: a as never }, { name: "pty", prefix: "pty-", source: b as never }]);
  await c.start();
  assert.deepEqual(c.tree.tabs.map((t) => t.terminal), ["iTerm2", "Ghostty"]);
  b.terminalLabel = () => "a background session";
  b.emit("tree");
  assert.equal(c.tree.tabs[1].terminal, "Background");
  b.terminalLabel = () => null;
  b.emit("tree");
  assert.equal("terminal" in c.tree.tabs[1], false);
});
