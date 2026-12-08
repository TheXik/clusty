// "Any terminal" end to end with real PTYs: `clusty run` inside an outer terminal (itself a node-pty),
// the bridge's PtyBackend reading it, detached phone tabs that survive a bridge restart, attach,
// and the shell shims in a real bash. Everything lives in a temp HOME and PAJAMA_HOME.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pty from "node-pty";

const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-pty-"));
const HOME = path.join(root, "home");
const PH = path.join(root, ".pajama");
fs.mkdirSync(HOME, { recursive: true });
process.env.PAJAMA_HOME = PH;
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAIN = path.join(HERE, "..", "src", "pty", "main.ts");
const CHILD = path.join(HERE, "fixtures", "pty-child.mjs");
// CLUSTY_TEST_BIN=<compiled clusty> runs every `clusty run` here through that binary instead of node
// (scripts/build-binary.mjs gate). The bridge side (PtyBackend) stays in this node process.
const BIN = process.env.CLUSTY_TEST_BIN;
const CLUSTY = BIN ?? path.join(HERE, "..", "bin", "clusty");

const { PtyBackend, spawnDetachedHolder, holderErrPath } = await import("../src/pty/backend.ts");
const { encode, FrameDecoder, T, endpointFor } = await import("../src/pty/protocol.ts");
const { renderBlock } = await import("../src/pty/shims.ts");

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

/** The outer terminal: a node-pty running `clusty run -- <argv>`, bytes collected raw. */
function outerRun(argv: string[], env: Record<string, string> = {}) {
  const [file, pre] = BIN ? [BIN, []] : [process.execPath, ["--disable-warning=ExperimentalWarning", MAIN]];
  const p = pty.spawn(file, [...pre, "run", "--", ...argv], {
    cols: 100, rows: 30, cwd: HOME, encoding: null,
    env: { PATH: process.env.PATH ?? "", HOME, PAJAMA_HOME: PH, TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", ...env },
  });
  let buf = Buffer.alloc(0);
  p.onData((d: Buffer | string) => { buf = Buffer.concat([buf, typeof d === "string" ? Buffer.from(d) : d]); });
  const exit = new Promise<number>((r) => p.onExit((e) => r(e.exitCode)));
  return { p, exit, text: () => buf.toString("latin1"), bytes: () => buf, waitFor: (re: RegExp) => until(() => re.test(buf.toString("latin1")), String(re)) };
}

test("clusty run: exact bytes both ways, resize, TERM kept, session id set, exit code returned, the bridge sees and types into it", async (t) => {
  const o = outerRun([process.execPath, CHILD, "7"]);
  t.after(() => { try { o.p.kill(); } catch { /* gone */ } });
  await o.waitFor(/READY 100x30 SID=[0-9a-f]{16} TERM=xterm-ghostty TP=ghostty\r\n/);
  const sid = /SID=([0-9a-f]{16})/.exec(o.text())![1];
  // Input: every byte value the line discipline does not own (raw mode on both ptys).
  const input = Buffer.from([0x01, 0x03, 0x04, 0x1a, 0x1c, 0x1b, 0x5b, 0x41, 0x7f, 0x00, 0x80, 0xc3, 0xa9, 0xff, 0x0d]);
  o.p.write(input);
  await o.waitFor(new RegExp(`IN ${input.toString("hex")}\r\n`));
  // Output: 255 byte values (all but \n) arrive exactly, no "\r\r\n" from the outer tty.
  o.p.write("o");
  await o.waitFor(/>END\r\n/);
  const all = Buffer.from(Array.from({ length: 256 }, (_, i) => i).filter((i) => i !== 0x0a));
  assert.ok(o.bytes().includes(Buffer.concat([Buffer.from("BYTES<"), all, Buffer.from(">END\r\n")])), "output bytes unchanged");
  assert.ok(!o.text().includes("\r\r\n"));
  o.p.resize(120, 40);
  await o.waitFor(/SIZE 120x40/);

  // The bridge side: the session shows up, its screen reads, phone input reaches the agent.
  const b = new PtyBackend({ home: PH, relistMs: 200, shell: "/bin/sh" });
  t.after(() => b.stop());
  await b.start();
  const tab = await until(() => b.tree.tabs.find((x) => x.sessions[0].id === sid), "tab in the tree");
  assert.equal(tab.id, `t${sid}`);
  assert.equal(tab.groupId, null);
  assert.deepEqual([tab.sessions[0].cols, tab.sessions[0].rows], [120, 40]);
  await until(async () => (await b.freshScreenText(sid)).includes("SIZE 120x40"), "replayed screen");
  const frame = await b.screenFrame(sid);
  assert.equal(frame.cols, 120);
  assert.ok(frame.ansi.includes("READY 100x30"));
  await b.subscribeScreen(sid);
  let screens = 0;
  b.on("screen", () => screens++);
  await b.sendText(sid, "phone");
  await o.waitFor(/IN 70686f6e65\r\n/);
  await until(() => screens > 0, "screen event");
  const [job, jobPid, holderPid, tty] = await b.sessionVars(sid, ["jobName", "jobPid", "pid", "tty"]);
  assert.equal(job, path.basename(process.execPath));
  assert.ok(Number(jobPid) > 1 && Number(holderPid) > 1 && Number(jobPid) !== Number(holderPid));
  assert.match(String(tty), /^\/dev\/(ttys\d+|pts\/\d+)$/);
  const hp = await b.hookPids(sid);
  assert.ok(hp && hp.pids.includes(Number(jobPid)), "the hook parent may be the agent the holder spawned");
  assert.equal(await b.hookPids("ffffffffffffffff"), null);
  assert.ok([...(await b.sessionPids()).values()].includes(sid));

  o.p.write("q");
  assert.equal(await o.exit, 7);
  await until(() => !b.tree.tabs.some((x) => x.sessions[0].id === sid), "tab gone after exit");
  assert.equal(fs.existsSync(endpointFor(sid, PH)), false);
});

test("clusty run: a missing command exits 127 like a shell, nothing is left behind", async () => {
  const o = outerRun(["clusty-no-such-agent-xyz"]);
  assert.equal(await o.exit, 127);
  assert.match(o.text(), /command not found/);
});

test("phone tab: a detached holder outlives the bridge, attach takes the size, closing the tab ends the agent", async (t) => {
  const spawned: string[][] = [];
  const spawnDetached = (id: string, cwd: string, argv: string[], home: string) => {
    spawned.push(argv);
    const child = [process.execPath, CHILD, "5"];
    if (!BIN) { spawnDetachedHolder(id, cwd, child, home); return; }
    // The compiled binary as the holder, started like spawnDetachedHolder does in the binary.
    const err = fs.openSync(holderErrPath(home, id), "a", 0o600);
    const c = spawn(BIN, ["run", "--detached", "--id", id, "--cwd", cwd, "--", ...child], { cwd, detached: true, stdio: ["ignore", "ignore", err], env: { ...process.env, PAJAMA_HOME: home } });
    fs.closeSync(err);
    c.unref();
  };
  const b1 = new PtyBackend({ home: PH, relistMs: 200, shell: "/bin/zsh", spawnDetached });
  t.after(() => b1.stop());
  await b1.start();
  const r = await b1.createTab({ cwd: HOME });
  assert.deepEqual(spawned, [["/bin/zsh", "-l"]], "a phone tab runs the login shell");
  assert.equal(r.windowId, "pty");
  await until(async () => (await b1.freshScreenText(r.sessionId)).includes("READY 120x40"), "detached child up at the default size");
  await b1.sendText(r.sessionId, "abc");
  await until(async () => (await b1.freshScreenText(r.sessionId)).includes("IN 616263"), "input echoed");
  await assert.rejects(b1.createTab({ groupId: "g1" }), { code: "E_NOT_FOUND" });

  // Bridge restart: the holder never notices, a new bridge rebuilds the screen from the replay.
  b1.stop();
  const b2 = new PtyBackend({ home: PH, relistMs: 200, spawnDetached });
  t.after(() => b2.stop());
  await b2.start();
  await until(async () => b2.findSession(r.sessionId) && (await b2.freshScreenText(r.sessionId)).includes("IN 616263"), "same session after restart");

  // Attach like dtach: its size wins while it is the most recently active terminal.
  const sock = net.createConnection(endpointFor(r.sessionId, PH));
  let out = Buffer.alloc(0);
  const dec = new FrameDecoder((type, payload) => { if (type === T.OUTPUT) out = Buffer.concat([out, payload]); });
  sock.on("data", (d: Buffer) => dec.push(d));
  await new Promise<void>((res) => sock.once("connect", () => res()));
  sock.write(encode(T.HELLO, { v: 1, role: "attach", cols: 77, rows: 21 }));
  await until(() => out.toString("latin1").includes("SIZE 77x21"), "attach size reached the agent");
  await until(() => b2.findSession(r.sessionId)?.cols === 77, "bridge emulator follows the size");
  sock.write(encode(T.INPUT, Buffer.from("z")));
  await until(() => out.toString("latin1").includes("IN 7a"), "attach input");
  sock.destroy();

  await b2.closeTab(r.tabId);
  await until(() => !b2.findTab(r.tabId), "tab closed");
  await until(() => !fs.existsSync(endpointFor(r.sessionId, PH)), "holder cleaned up");
});

test("shims in a real bash: wrap on a terminal, fall through when not a tty, already wrapped, opted out or not installed", async () => {
  const bin = path.join(root, "fakebin");
  fs.mkdirSync(bin, { recursive: true });
  const fakeClusty = path.join(root, "fake-clusty");
  fs.writeFileSync(fakeClusty, "#!/bin/sh\necho \"WRAPPED $*\"\n", { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\necho \"REAL $*\"\n", { mode: 0o755 });
  const rc = path.join(root, "shims.bash");
  fs.writeFileSync(rc, renderBlock("bash", fakeClusty));
  const runIn = (script: string, env: Record<string, string> = {}) => new Promise<string>((resolve) => {
    const p = pty.spawn("/bin/bash", ["--norc", "--noprofile", "-c", `. '${rc}'; ${script}`], { cols: 80, rows: 24, cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME, ...env } });
    let s = "";
    p.onData((d: string) => { s += d; });
    p.onExit(() => resolve(s));
  });
  assert.match(await runIn("claude --resume x"), /WRAPPED run -- claude --resume x/);
  assert.match(await runIn("claude -p hi | cat"), /REAL -p hi/, "a pipe is not a terminal");
  assert.match(await runIn("claude a", { CLUSTY_SESSION_ID: "0123456789abcdef" }), /REAL a/, "never wrap twice");
  assert.match(await runIn("claude a", { CLUSTY_NO_WRAP: "1" }), /REAL a/);
  assert.match(await runIn("claude a", { ITERM_SESSION_ID: "w0t0p0:X" }), /REAL a/, "iTerm2 is read natively");
  assert.match(await runIn("claude a", { ITERM_SESSION_ID: "w0t0p0:X", CLUSTY_WRAP_ITERM: "1" }), /WRAPPED/);
  assert.match(await runIn("claude a", { TMUX: "/tmp/tmux-501/pajama,123,0" }), /REAL a/, "the bridge's own tmux");
  // tmux or pty mode: the bridge reads no iTerm2, so an agent in an iTerm2 tab is wrapped.
  fs.writeFileSync(rc, renderBlock("bash", fakeClusty, "pajama", false));
  assert.match(await runIn("claude a", { ITERM_SESSION_ID: "w0t0p0:X" }), /WRAPPED run -- claude a/, "iTerm2 tab in tmux mode");
  assert.match(await runIn("claude a", { TMUX: "/tmp/tmux-501/pajama,123,0" }), /REAL a/, "the bridge's own tmux still runs it directly");
  fs.writeFileSync(rc, renderBlock("bash", fakeClusty));
  fs.rmSync(fakeClusty);
  assert.match(await runIn("claude a"), /REAL a/, "no launcher, no wrapper");
  // The real launcher with no node on PATH still starts the agent.
  const noNode = await new Promise<string>((resolve) => {
    const p = BIN ? pty.spawn(BIN, ["run", "--", "claude", "x"], { cols: 80, rows: 24, cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME } })
      : pty.spawn("/bin/sh", [CLUSTY, "run", "--", "claude", "x"], { cols: 80, rows: 24, cwd: root, env: { PATH: `${bin}:/usr/bin:/bin`, HOME } });
    let s = "";
    p.onData((d: string) => { s += d; });
    p.onExit(() => resolve(s));
  });
  if (!fs.existsSync("/usr/bin/node") && !fs.existsSync("/bin/node")) assert.match(noNode, /REAL x/);
});
