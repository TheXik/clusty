// TmuxBackend against a real tmux on a private, throwaway socket. Never the user's tmux server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fromId, sessionName, statusFromScreen, TmuxBackend, toId } from "../src/tmux/backend.ts";

let hasTmux = true;
try { execFileSync("tmux", ["-V"]); } catch { hasTmux = false; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const socket = `pajama-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-tmux-")));

// Generous: a fresh zsh with a heavy .zshrc can take many seconds on a loaded Mac.
async function until<T>(f: () => Promise<T | null | undefined | false>, what: string, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

test("ids, names and screen status are pure", () => {
  assert.equal(toId("$3"), "s3");
  assert.equal(toId("@12"), "w12");
  assert.equal(toId("%7"), "p7");
  assert.equal(fromId("p7", "p"), "%7");
  assert.throws(() => fromId("w7", "p"));
  assert.throws(() => fromId("p7;kill-server", "p"));
  assert.equal(sessionName("a:b.c"), "a-b-c");
  assert.equal(sessionName("\u0007"), "group");
  const dialog = (s: string) => s.includes("Do you want to proceed?");
  assert.equal(statusFromScreen("Do you want to proceed?\n❯ 1. Yes", dialog), "waiting");
  assert.equal(statusFromScreen("✻ Thinking… (esc to interrupt)", dialog), "working");
  assert.equal(statusFromScreen("> \n? for shortcuts", dialog), "idle");
});

test("tmux backend on a private socket: tree, groups, tabs, exact bytes, screen, vars", { skip: !hasTmux && "tmux not installed" }, async (t) => {
  const b = new TmuxBackend({ socket, autostart: true, relistMs: 60_000, screenPollMs: 50 });
  t.after(() => {
    b.stop();
    let sock = "";
    try { sock = execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "display", "-p", "#{socket_path}"], { encoding: "utf8" }).trim(); } catch { /* no server */ }
    try { execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "kill-server"]); } catch { /* already gone */ }
    if (sock.includes("pajama-test-")) fs.rmSync(sock, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await b.start();
  assert.equal(b.connected, true);
  const main = b.tree.groups.find((g) => g.name === "main");
  assert.ok(main, "autostarted main session is a group");

  // A group with a fresh tab, a tab with cwd and a command, then move, rename, color.
  const g = await b.createGroup("WORK:1", "#7F5AF0");
  assert.equal(b.findGroup(g.groupId)?.name, "WORK-1");
  assert.equal(b.findGroup(g.groupId)?.color, "#7f5af0");
  const tab = await b.createTab({ groupId: g.groupId, cwd: dir, command: "echo pajama-tmux-ok" });
  assert.equal(b.findTab(tab.tabId)?.groupId, g.groupId);
  await until(async () => (await b.freshScreenText(tab.sessionId)).split("\n").some((l) => l.trim() === "pajama-tmux-ok"), "echo output");
  const [job, jobPid, pid, cwd] = await b.sessionVars(tab.sessionId, ["jobName", "jobPid", "pid", "path"]);
  assert.match(String(job), /sh$/, "a shell is in front");
  assert.equal(fs.realpathSync(String(cwd)), dir, "cwd from the kernel");
  const ps = execFileSync("ps", ["-o", "ppid=,pgid=,tpgid=", "-p", String(jobPid)], { encoding: "utf8" }).trim().split(/\s+/).map(Number);
  assert.equal(ps[0], pid, "the tab shell's parent is what `pid` reports (the tmux server)");
  assert.equal(ps[1], jobPid, "jobPid leads the foreground group");
  assert.equal(ps[2], jobPid);

  // A folder name is never expanded: "#(cmd)" in it does not run, and the tab opens in that folder.
  const ran = path.join(dir, "ran");
  const hostile = path.join(dir, `C#x${`#(touch ran)`.repeat(12)}`);
  fs.mkdirSync(hostile);
  const odd = await b.createTab({ groupId: g.groupId, cwd: hostile });
  const oddCwd = await until(async () => (await b.sessionVars(odd.sessionId, ["path"]))[0], "cwd of the odd folder");
  assert.equal(fs.realpathSync(String(oddCwd)), hostile);
  // "#[" is not doubled by tmux, and a ";" at the end would end its command.
  for (const name of ["a#[b", "a##[b", "x##y", "semi;", "semi\\;", "#[#(touch ran)", "##{pid}"]) {
    const folder = path.join(dir, name);
    fs.mkdirSync(folder);
    const t = await b.createTab({ groupId: g.groupId, cwd: folder });
    const at = await until(async () => (await b.sessionVars(t.sessionId, ["path"]))[0], `cwd of ${name}`);
    assert.equal(fs.realpathSync(String(at)), folder);
    await b.closeTab(t.tabId);
  }
  await b.renameGroup(g.groupId, "g;");
  assert.equal(b.findGroup(g.groupId)?.name, "g;");
  await sleep(500); // tmux runs #() jobs in the background
  assert.deepEqual([ran, path.join(hostile, "ran"), path.join(os.homedir(), "ran"), path.resolve("ran")].filter((f) => fs.existsSync(f)), []);
  await b.closeTab(odd.tabId);

  await b.renameTab(tab.tabId, "renamed\u0007 tab");
  assert.equal(b.findTab(tab.tabId)?.title, "renamed  tab", "control characters become spaces");
  await b.colorGroup(g.groupId, "#2cb67d");
  assert.equal(b.findGroup(g.groupId)?.color, "#2cb67d");
  await b.renameGroup(g.groupId, "WORK2");
  assert.equal(b.findGroup(g.groupId)?.name, "WORK2");

  // Exact bytes: a raw-mode recorder in the pane gets every key byte for byte, nothing wrapped.
  const rec = path.join(dir, "rec.hex");
  const script = path.join(dir, "rec.mjs");
  fs.writeFileSync(script, `import fs from "node:fs";process.stdout.write("\\x1b[?2004h");process.stdin.setRawMode(true);process.stdin.on("data",(d)=>{fs.appendFileSync(${JSON.stringify(rec)},d.toString("hex")+"\\n");if(d.toString()==="q")process.exit(0)});fs.writeFileSync(${JSON.stringify(rec)},"ready\\n");`);
  await b.sendText(tab.sessionId, `${process.execPath} ${script}\r`);
  await until(async () => fs.existsSync(rec) && fs.readFileSync(rec, "utf8").includes("ready"), "recorder");
  for (const k of ["\x1b[A", "\x1b[Z", "\r", "\x03", "héllo ✓"]) {
    await b.sendText(tab.sessionId, k);
    await sleep(150);
  }
  await b.sendText(tab.sessionId, "q");
  const got = await until(async () => {
    const l = fs.readFileSync(rec, "utf8").trim().split("\n").slice(1);
    return l.length >= 6 ? l : null;
  }, "recorded keys");
  assert.deepEqual(got, ["1b5b41", "1b5b5a", "0d", "03", Buffer.from("héllo ✓").toString("hex"), "71"]);

  // Screen frames, push on change, scrollback.
  await b.sendText(tab.sessionId, "printf '\\033[1;31mRED\\033[0m line\\n'\r");
  const frame = await until(async () => { const f = await b.screenFrame(tab.sessionId); return f.ansi.includes("\x1b[1m\x1b[31mRED") ? f : null; }, "styled frame");
  assert.ok(frame.ansi.startsWith("\x1b[H\x1b[2J"));
  assert.equal(frame.rows, b.findSession(tab.sessionId)!.rows);
  let pushed = 0;
  b.on("screen", (sid) => { if (sid === tab.sessionId) pushed++; });
  await b.subscribeScreen(tab.sessionId);
  await sleep(150);
  const before = pushed;
  await b.sendText(tab.sessionId, "echo changed\r");
  await until(async () => pushed > before, "screen push after a change");
  await b.unsubscribeScreen(tab.sessionId);
  const tail = await b.trailingLines(tab.sessionId, 200);
  assert.ok(tail.some((l) => l.text.trim() === "pajama-tmux-ok"), "scrollback text");
  assert.ok(tail.every((l) => !l.text.includes("\x1b")), "text has no escapes");

  // Ungroup = move to main, the group goes away, nothing is closed.
  await b.moveTab(tab.tabId, null);
  assert.equal(b.findTab(tab.tabId)?.groupId, b.tree.groups.find((x) => x.name === "main")!.id);
  const g2 = await b.createGroup("SIDE", "#ff0000", [tab.tabId]);
  assert.deepEqual(b.findGroup(g2.groupId)?.tabIds, [tab.tabId], "placeholder window removed");
  await b.deleteGroup(g2.groupId);
  assert.equal(b.findGroup(g2.groupId), undefined);
  assert.ok(b.findTab(tab.tabId), "the tab survived");
  await assert.rejects(b.deleteGroup(b.tree.groups.find((x) => x.name === "main")!.id), /cannot be deleted/);
  assert.deepEqual([...(await b.programNamedTabs())!].sort(), b.tree.tabs.map((x) => x.id).sort(), "every tmux name is program-settable");

  // Names stay literal (no #{...} expansion), a leading "-" is a name, not a flag.
  await b.renameTab(tab.tabId, "#{pid}-x");
  assert.equal(b.findTab(tab.tabId)?.title, "#{pid}-x");
  await b.renameTab(tab.tabId, "-x");
  assert.equal(b.findTab(tab.tabId)?.title, "-x");
  const g3 = await b.createGroup("#{session_id}", "#123456");
  assert.equal(b.findGroup(g3.groupId)?.name, "#{session_id}");
  await b.renameGroup(g3.groupId, "-n ##{pid}");
  assert.equal(b.findGroup(g3.groupId)?.name, "-n ##{pid}");

  // A directory name with tabs and newlines (a fake pane row) cannot inject panes or fields.
  const evil = path.join(dir, `x\t$9\tFAKE\t\t@99\t0\tfake\t%99\t0\t/\tzsh\t80\t24\t1\n$9\tFAKE`);
  fs.mkdirSync(evil, { recursive: true });
  // Opened in that folder directly (typing a tab into zsh would trigger completion instead).
  const panesBefore = b.tree.tabs.flatMap((x) => x.sessions).length;
  const et = await b.createTab({ groupId: g.groupId, cwd: evil });
  await until(async () => { await b.relist(); return String(b.findSession(et.sessionId)?.cwd).includes("FAKE"); }, "cwd with tabs");
  assert.equal(b.tree.tabs.flatMap((x) => x.sessions).length, panesBefore + 1, "exactly the one new pane, none injected");
  assert.ok(!b.tree.groups.some((x) => x.name === "FAKE") && !b.findSession("p99"), "no fake group or pane");
  const [, , srv] = await b.sessionVars(et.sessionId, ["jobName", "jobPid", "pid"]);
  assert.equal(srv, pid, "the server pid is not replaceable through the cwd");
  await b.closeTab(et.tabId);

  await b.closeTab(tab.tabId);
  assert.equal(b.findTab(tab.tabId), undefined);
});

test("no server and no autostart: not connected, and no request ever starts a server", { skip: !hasTmux && "tmux not installed" }, async () => {
  const none = `pajama-none-${process.pid}`;
  const b = new TmuxBackend({ socket: none, relistMs: 60_000 });
  await b.start();
  assert.equal(b.connected, false);
  assert.match(String(b.permissionProblem), /not running/);
  await assert.rejects(b.createGroup("X", "#000000"), /not running/);
  await assert.rejects(b.createTab({}), /not running/);
  let alive = true;
  try { execFileSync("tmux", ["-L", none, "-f", "/dev/null", "list-sessions"], { stdio: "ignore" }); } catch { alive = false; }
  assert.equal(alive, false, "the bridge started no tmux server");
  b.stop();
});
