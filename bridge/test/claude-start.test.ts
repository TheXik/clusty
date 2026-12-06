// claude.start and tab.create {claude:true} end to end on the tmux backend (ROUND4 resume): the real
// BridgeServer dispatch, a real tmux on a private socket, a temp HOME and PAJAMA_HOME, and a fake
// `claude` on PATH that records its argv and CLAUDE_CONFIG_DIR. Never the user's tmux, ~/.claude or ~/.pajama.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

let hasTmux = true;
try { execFileSync("tmux", ["-V"]); } catch { hasTmux = false; }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-claude-start-")));
const home = path.join(root, "home");
const bin = path.join(root, "bin");
const work = path.join(root, "work");
const rec = path.join(root, "claude-argv.txt");
for (const d of [home, bin, work]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
// Without a ~/.zshrc, zsh on Linux opens its new-user menu and eats the typed command (macOS has /etc/zshrc).
fs.writeFileSync(path.join(home, ".zshrc"), "");
// Skip the distro's global zprofile and zshrc (Ubuntu runners run compinit, which prompts, and reset PATH).
fs.writeFileSync(path.join(home, ".zshenv"), `unsetopt GLOBAL_RCS\nexport PATH='${bin}':"$PATH"\n`);
// Records "<CLAUDE_CONFIG_DIR or -> | <args>" per run, then exits back to the shell.
fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\nprintf '%s|%s\\n' "\${CLAUDE_CONFIG_DIR:--}" "$*" >> '${rec}'\n`, { mode: 0o755 });
// A login zsh runs path_helper after .zshenv, so the fake goes first in .zshrc (read last).
fs.writeFileSync(path.join(home, ".zshrc"), `export PATH='${bin}':"$PATH"\nPS1='pj%# '\n`);
process.env.HOME = home;
process.env.PAJAMA_HOME = path.join(home, ".pajama");
process.env.SHELL = "/bin/zsh";
process.env.PAJAMA_TMUX_CONF = "/dev/null";
const socket = `pajama-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

async function until<T>(f: () => T | null | undefined | false | Promise<T | null | undefined | false>, what: string, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}
const runs = () => (fs.existsSync(rec) ? fs.readFileSync(rec, "utf8").trim().split("\n").filter(Boolean) : []);

test("resume types claude --continue on tmux, with and without an account, and old phones still get plain claude", { skip: (!hasTmux && "tmux not installed") || (!fs.existsSync("/bin/zsh") && "zsh not installed"), timeout: 120_000 }, async (t) => {
  const { loadConfig } = await import("../src/config.ts");
  const { addAccount } = await import("../src/accounts.ts");
  const { BridgeServer } = await import("../src/server/server.ts");
  const { createAgent } = await import("../src/agent/echo.ts");
  const { account } = addAccount("work", "Work");
  assert.ok(account.dir?.startsWith(home), "the account folder is in the temp HOME");

  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: socket, relistMs: 60_000 }, agentFactory: createAgent });
  t.after(async () => {
    await server.stop();
    let sock = "";
    try { sock = execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "display", "-p", "#{socket_path}"], { encoding: "utf8" }).trim(); } catch { /* no server */ }
    try { execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "kill-server"]); } catch { /* already gone */ }
    if (sock.includes("pajama-test-")) fs.rmSync(sock, { force: true });
    // zsh exits after kill-server and may still write into the temp HOME: retry instead of racing it.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // The bridge never starts a tmux server itself: start the private one like Devbox' systemd unit does.
  execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "new-session", "-d", "-s", "main", "-c", work], { env: process.env });
  await server.iterm.start();

  // The wire: JSON text in, JSON text out, like the phone's socket.
  const sent: string[] = [];
  const conn = { deviceId: "PAJAMA-TEST", send: (o: unknown) => sent.push(JSON.stringify(o)) };
  const s = server as unknown as { dispatch(c: unknown, m: unknown): Promise<void>; claudeStarted: Map<string, number> };
  const call = async (wire: string): Promise<Record<string, unknown>> => {
    const n = sent.length;
    await s.dispatch(conn, JSON.parse(wire));
    assert.equal(sent.length, n + 1, "exactly one reply");
    return JSON.parse(sent[n]);
  };

  // 1. New tab on the work account with resume.
  const created = await call(JSON.stringify({ t: "tab.create", id: "1", claude: true, account: "work", resume: true, cwd: work }));
  assert.equal(created.t, "ok");
  assert.equal(created.id, "1");
  assert.equal(created.account, "work");
  assert.equal(created.resume, true);
  assert.equal(created.trusted, false, "a temp folder outside ~/code is never auto-trusted");
  assert.equal(fs.realpathSync(String(created.cwd)), work);
  const sid = String(created.sessionId);
  await until(() => runs().length === 1, "fake claude ran after tab.create").catch((e) => {
    // Show what the shell printed instead (a zsh first-run menu, a missing PATH, a prompt that never came).
    let panes = "";
    try { panes = execFileSync("tmux", ["-L", socket, "-f", "/dev/null", "capture-pane", "-p", "-t", String(created.sessionId).replace(/^p/, "%")], { encoding: "utf8" }); } catch (x) { panes = String(x); }
    throw new Error(`${(e as Error).message}\n--- pane ---\n${panes.trim().slice(-1500)}`);
  });
  assert.deepEqual(runs(), [`${account.dir}|--continue --permission-mode default`]);

  // 2. claude.start with resume and no account: main, so no CLAUDE_CONFIG_DIR.
  const idle = async () => {
    s.claudeStarted.clear(); // the 10 s double-tap guard, the fake already exited
    await until(async () => { const [j] = await server.iterm.sessionVars(sid, ["jobName"]); return j === "zsh"; }, "shell back in front");
  };
  await idle();
  const resumed = await call(JSON.stringify({ t: "claude.start", id: "2", sessionId: sid, resume: true }));
  assert.equal(resumed.account, "main");
  assert.equal(resumed.resume, true);
  await until(() => runs().length === 2, "fake claude ran after claude.start resume");
  assert.equal(runs()[1], "-|--continue --permission-mode default");

  // 3. An old phone never sends resume: plain claude, the reply says resume false.
  await idle();
  const old = await call(JSON.stringify({ t: "claude.start", id: "3", sessionId: sid, account: "work" }));
  assert.equal(old.resume, false);
  await until(() => runs().length === 3, "fake claude ran for the old phone");
  assert.equal(runs()[2], `${account.dir}|--permission-mode default`);

  // 4. Bad input types nothing.
  await idle();
  await assert.rejects(s.dispatch(conn, { t: "claude.start", id: "4", sessionId: sid, resume: "yes" }), /resume must be a boolean/);
  await assert.rejects(s.dispatch(conn, { t: "tab.create", id: "5", resume: true }), /resume needs claude:true/);
  await sleep(500);
  assert.equal(runs().length, 3, "no extra claude runs");
  assert.ok(server.machine.features.includes("resume"), "hello advertises resume");

  // 5. Watch scope (finding #1): Claude only in folders the iPhone itself started Claude in lately.
  const other = path.join(root, "other");
  fs.mkdirSync(other, { recursive: true });
  const watchConn = { deviceId: "PAJAMA-TEST", scope: "watch", send: (o: unknown) => sent.push(JSON.stringify(o)) };
  const strangerWatch = { deviceId: "OTHER-DEVICE", scope: "watch", send: (o: unknown) => sent.push(JSON.stringify(o)) };
  await assert.rejects(s.dispatch(watchConn, { t: "tab.create", id: "6", claude: true, cwd: other }), /folder you used from the iPhone recently/);
  await assert.rejects(s.dispatch(watchConn, { t: "tab.create", id: "7", claude: true }), /folder you used from the iPhone recently/, "no cwd: refused");
  await assert.rejects(s.dispatch(strangerWatch, { t: "tab.create", id: "8", claude: true, cwd: work }), /recently/, "another device's folders do not count");
  const n = sent.length;
  await s.dispatch(watchConn, { t: "tab.create", id: "10", claude: true, cwd: work });
  assert.equal(JSON.parse(sent[n]).t, "ok", "a recent folder from the iPhone");
  // A plain tab (no Claude start) in another folder: claude.start from the watch is refused there.
  const plain = await call(JSON.stringify({ t: "tab.create", id: "11", cwd: other }));
  await until(async () => { const [j] = await server.iterm.sessionVars(String(plain.sessionId), ["jobName"]); return j === "zsh"; }, "plain tab shell");
  await sleep(3500);
  await assert.rejects(s.dispatch(watchConn, { t: "claude.start", id: "12", sessionId: plain.sessionId }), /folder you used from the iPhone recently/);
  const before = runs().length;
  await sleep(500);
  assert.equal(runs().length, before, "nothing typed for a refused watch start");
});
