// tmux mode: the backend switch, tmux binary and socket settings, the shipped server config, the
// shims' socket check, and a real BridgeServer that starts its own tmux server on a private socket.
// Temp PAJAMA_HOME only, never the user's tmux servers or ~/.pajama.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pj-tmuxmode-")));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
delete process.env.PAJAMA_BACKEND;
delete process.env.PAJAMA_TMUX_SOCKET;
delete process.env.PAJAMA_TMUX_CONF;
delete process.env.PAJAMA_TMUX_BIN;
// Pane shells: a plain sh, no user rc files.
process.env.SHELL = "/bin/sh";
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const { defaultTmuxBin, loadConfig, paths, pickBackend, tmuxSocketName, TMUX_CANDIDATES } = await import("../src/config.ts");
const { configCmd, setBackend } = await import("../src/backendcmd.ts");
const { renderBlock, installShims, shimsStatus } = await import("../src/pty/shims.ts");
const { SHIPPED_CONF, TmuxBackend } = await import("../src/tmux/backend.ts");

const tmuxBin = defaultTmuxBin();
let hasTmux = true;
try { execFileSync(tmuxBin, ["-V"]); } catch { hasTmux = false; }
const tmux = (socket: string, ...a: string[]) => execFileSync(tmuxBin, ["-L", socket, "-f", "/dev/null", ...a], { encoding: "utf8" });
function killServer(socket: string): void {
  let sock = "";
  try { sock = tmux(socket, "display", "-p", "#{socket_path}").trim(); } catch { /* no server */ }
  try { tmux(socket, "kill-server"); } catch { /* already gone */ }
  if (sock.includes("pj-tmuxmode-")) fs.rmSync(sock, { force: true });
}
const sockName = (tag: string) => `pj-tmuxmode-${tag}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;

test("backend names, auto, the tmux binary order and the socket name", () => {
  assert.equal(pickBackend("tmux", "darwin"), "tmux");
  assert.equal(pickBackend("pty", "linux"), "pty");
  assert.equal(pickBackend("auto", "darwin"), "iterm2");
  assert.equal(pickBackend(undefined, "linux"), "tmux");
  assert.equal(pickBackend("screen", "darwin"), "iterm2");
  assert.deepEqual([...TMUX_CANDIDATES], ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]);
  assert.equal(defaultTmuxBin(() => true), "/opt/homebrew/bin/tmux");
  assert.equal(defaultTmuxBin((p) => p === "/usr/bin/tmux"), "/usr/bin/tmux");
  assert.equal(defaultTmuxBin((p) => p !== "/opt/homebrew/bin/tmux"), "/usr/local/bin/tmux");
  assert.equal(defaultTmuxBin(() => false), "tmux", "PATH last");
  assert.equal(tmuxSocketName({}, {}), "pajama");
  assert.equal(tmuxSocketName({}, { tmuxSocket: "mine_2" }), "mine_2");
  assert.equal(tmuxSocketName({ PAJAMA_TMUX_SOCKET: "env-wins" }, { tmuxSocket: "mine" }), "env-wins");
  assert.equal(tmuxSocketName({}, { tmuxSocket: "a b;rm" }), "pajama", "never a name a shell pattern could break on");
});

test("config defaults: the shipped tmux config, autostart on macOS only, a real tmux binary", () => {
  const c = loadConfig();
  assert.equal(c.tmuxConf, "", "empty = the shipped pajama.conf");
  assert.equal(c.tmuxAutostart, process.platform === "darwin");
  assert.equal(c.tmuxBin, defaultTmuxBin());
  assert.equal(c.tmuxSocket, "pajama");
});

test("clusty config backend: sets, keeps other keys, auto removes, refuses a broken file", () => {
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.config, JSON.stringify({ machineName: "Desk", relay: { enabled: false } }));
  assert.equal(setBackend("tmux", "darwin"), "tmux");
  let saved = JSON.parse(fs.readFileSync(paths.config, "utf8"));
  assert.deepEqual(saved, { machineName: "Desk", relay: { enabled: false }, backend: "tmux" });
  assert.equal(fs.statSync(paths.config).mode & 0o777, 0o600);
  assert.equal(loadConfig().backend, "tmux");
  assert.equal(setBackend("auto", "darwin"), "iterm2");
  saved = JSON.parse(fs.readFileSync(paths.config, "utf8"));
  assert.equal("backend" in saved, false);
  assert.equal(saved.machineName, "Desk");
  assert.throws(() => setBackend("screen"), /unknown backend/);
  fs.writeFileSync(paths.config, "{ not json");
  assert.throws(() => setBackend("tmux"), /not valid JSON/);
  assert.equal(fs.readFileSync(paths.config, "utf8"), "{ not json", "nothing changed");
  fs.rmSync(paths.config);
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.join(" ")); };
  try {
    assert.equal(configCmd(["backend", "tmux"]), 0);
    assert.equal(configCmd(["backend"]), 0);
    assert.equal(configCmd(["nope"]), 2);
  } finally {
    console.log = log;
  }
  assert.ok(out.some((l) => l.includes(`-L pajama attach`)), out.join("\n"));
  assert.ok(out.some((l) => /^backend: tmux$/.test(l)), out.join("\n"));
  fs.rmSync(paths.config);
});

test("shims skip the bridge's own tmux socket, whatever its name", () => {
  const clusty = "/opt/clusty/bin/clusty";
  assert.match(renderBlock("bash", clusty), /\*\/pajama,\*\) command "\$@"; return ;;/);
  const bash = renderBlock("bash", clusty, "work-mux");
  assert.match(bash, /\*\/work-mux,\*\) command "\$@"; return ;;/);
  assert.doesNotMatch(bash, /pajama,/);
  assert.match(renderBlock("fish", clusty, "work-mux"), /string match -q '\*\/work-mux,\*' -- "\$TMUX"/);
  assert.throws(() => renderBlock("zsh", clusty, "a*"), /bad tmux socket/);
  // installShims and shimsStatus read the socket from the bridge's config.
  const home = path.join(root, "shimhome");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(paths.home, { recursive: true });
  fs.writeFileSync(paths.config, JSON.stringify({ tmuxSocket: "from-config" }));
  try {
    const env = { SHELL: "/bin/bash" };
    installShims({ home, clusty, env, shells: ["bash"] });
    assert.match(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), /\*\/from-config,\*\)/);
    assert.equal(shimsStatus({ home, clusty, env }).find((s) => s.shell === "bash")?.state, "current");
    fs.writeFileSync(paths.config, "{}");
    assert.equal(shimsStatus({ home, clusty, env }).find((s) => s.shell === "bash")?.state, "outdated", "a socket change asks for a reinstall");
  } finally {
    fs.rmSync(paths.config, { force: true });
  }
});

test("tmux and pty mode: the shims wrap agents in iTerm2 tabs too (the bridge does not read iTerm2 there)", () => {
  const clusty = "/opt/clusty/bin/clusty";
  const iterm = /ITERM_SESSION_ID/;
  assert.match(renderBlock("bash", clusty), iterm);
  assert.doesNotMatch(renderBlock("bash", clusty, "pajama", false), iterm);
  assert.doesNotMatch(renderBlock("fish", clusty, "pajama", false), iterm);
  const home = path.join(root, "shimhome-iterm");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(paths.home, { recursive: true });
  const env = { SHELL: "/bin/bash" };
  const state = () => shimsStatus({ home, clusty, env }).find((s) => s.shell === "bash")?.state;
  try {
    installShims({ home, clusty, env, shells: ["bash"] });
    assert.match(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), iterm, "default (iTerm2 on macOS): steps aside in iTerm2");
    setBackend("tmux", "darwin");
    assert.equal(state(), "outdated", "switching to tmux asks for a reinstall");
    installShims({ home, clusty, env, shells: ["bash"] });
    assert.doesNotMatch(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), iterm, "tmux mode: iTerm2 tabs are wrapped");
    assert.equal(state(), "current");
    setBackend("pty", "darwin");
    assert.equal(state(), "current", "pty mode reads no iTerm2 either");
    setBackend("iterm2", "darwin");
    assert.equal(state(), "outdated");
  } finally {
    fs.rmSync(paths.config, { force: true });
  }
});

test("the shipped config is written only when a server can start, and keeps the server up", { skip: !hasTmux && "tmux not installed" }, async (t) => {
  const socket = sockName("conf");
  const b = new TmuxBackend({ socket, config: "", bin: tmuxBin, autostart: true, relistMs: 60_000 });
  t.after(() => { b.stop(); killServer(socket); });
  await b.relist().catch(() => {});
  assert.equal(fs.existsSync(paths.tmuxConf), false, "listing a missing server writes nothing");
  await b.start();
  assert.equal(b.connected, true);
  assert.equal(fs.readFileSync(paths.tmuxConf, "utf8"), fs.readFileSync(path.join(import.meta.dirname, "..", "..", SHIPPED_CONF), "utf8"));
  assert.equal(fs.statSync(paths.tmuxConf).mode & 0o777, 0o600);
  assert.equal(tmux(socket, "show", "-gv", "exit-empty").trim(), "off");
  assert.equal(tmux(socket, "show", "-gv", "allow-rename").trim(), "off");
  assert.equal(tmux(socket, "show", "-gv", "history-limit").trim(), "20000");
  // No config errors (an older tmux skips unknown options quietly): the main pane is not in a mode.
  assert.equal(tmux(socket, "display", "-p", "-t", "main:", "#{pane_in_mode}").trim(), "0");
  // The last session closes: the server stays (exit-empty off), the phone can open tabs again.
  tmux(socket, "kill-session", "-t", "main");
  assert.equal(tmux(socket, "list-sessions", "-F", "#{session_name}").trim(), "");
  const tab = await b.createTab({});
  assert.ok(b.findTab(tab.tabId), "a new tab in a fresh main");
});

test("tmux mode end to end: the bridge starts its server, sessions are groups, windows are tabs", { skip: !hasTmux && "tmux not installed", timeout: 60_000 }, async (t) => {
  const { BridgeServer } = await import("../src/server/server.ts");
  const { createAgent } = await import("../src/agent/echo.ts");
  const socket = sockName("e2e");
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: socket, tmuxAutostart: true, ptySource: false, relistMs: 60_000 }, agentFactory: createAgent });
  t.after(async () => { await server.stop(); killServer(socket); });
  await server.iterm.start();
  assert.equal(server.iterm.connected, true, "the bridge started its own server");
  assert.equal(tmux(socket, "show", "-gv", "exit-empty").trim(), "off", "with the shipped config");
  const tree = () => server.iterm.tree;
  const main = tree().groups.find((g) => g.name === "main");
  assert.ok(main, "the main session is a group");
  assert.equal(tree().tabs.filter((x) => x.groupId === main.id).length, 1, "its window is a tab");

  const sent: Record<string, unknown>[] = [];
  const conn = { deviceId: "PAJAMA-TEST", send: (o: unknown) => sent.push(JSON.parse(JSON.stringify(o))) };
  const s = server as unknown as { dispatch(c: unknown, m: unknown): Promise<void> };
  let n = 0;
  const call = async (m: Record<string, unknown>) => {
    const at = sent.length;
    await s.dispatch(conn, { ...m, id: String(++n) });
    assert.equal(sent[at]?.t, "ok", JSON.stringify(sent[at]));
    return sent[at];
  };

  const g = await call({ t: "group.create", name: "Work", color: "#7F5AF0" });
  const gid = String(g.groupId);
  assert.equal(tmux(socket, "display", "-p", "-t", `=Work:`, "#{session_id}").trim().replace("$", "s"), gid, "a real tmux session");
  assert.equal(tree().groups.find((x) => x.id === gid)?.color, "#7f5af0");
  const tab = await call({ t: "tab.create", groupId: gid, cwd: root });
  const tid = String(tab.tabId);
  assert.equal(tree().tabs.find((x) => x.id === tid)?.groupId, gid);
  await call({ t: "group.rename", groupId: gid, name: "Work 2" });
  assert.equal(tree().groups.find((x) => x.id === gid)?.name, "Work 2");
  assert.ok(tmux(socket, "list-sessions", "-F", "#{session_name}").split("\n").includes("Work 2"), "renamed in tmux too");
  await call({ t: "group.color", groupId: gid, color: "#2cb67d" });
  assert.equal(tree().groups.find((x) => x.id === gid)?.color, "#2cb67d");
  await call({ t: "tab.rename", tabId: tid, title: "build" });
  assert.equal(tree().tabs.find((x) => x.id === tid)?.title, "build");
  await call({ t: "tab.move", tabId: tid, groupId: null });
  assert.equal(tree().tabs.find((x) => x.id === tid)?.groupId, main.id, "ungrouped = back in main");
  await call({ t: "tab.move", tabId: tid, groupId: gid, index: 0 });
  assert.equal(tree().tabs.find((x) => x.id === tid)?.groupId, gid);
  assert.equal(tree().tabs.filter((x) => x.groupId === gid)[0]?.id, tid, "first in its group");
  await call({ t: "group.delete", groupId: gid });
  assert.equal(tree().groups.find((x) => x.id === gid), undefined);
  assert.equal(tree().tabs.find((x) => x.id === tid)?.groupId, main.id, "the tab survived the group");
});
