// ROUND7 item 1: the Claude Code hook script, the 0600 unix socket server, event to pane mapping on
// iTerm2 and tmux, and `pajama hooks install|uninstall` on a temp settings.json and a temp HOME.
// Never touches the real ~/.claude, ~/.pajama or a running bridge.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Short paths: a unix socket path is capped at 104 bytes on macOS.
const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-hk-"));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const { HOOK_SOURCE, hookEntry, hookSourceSha256, hooksStatus, installHookCopy, installHooks, uninstallHooks, INSTALLED_EVENTS } = await import("../src/hooks/install.ts");
const { verifyPeer } = await import("../src/hooks/peer.ts");
const { HookServer, mapToPane, parseHookLine, prepareSocket, toPaneEvent } = await import("../src/hooks/server.ts");
const { loadConfig, paths } = await import("../src/config.ts");
const { BridgeServer } = await import("../src/server/server.ts");
const { EventEmitter } = await import("node:events");

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
const UUID = "C1B566E4-E1EC-4B5A-B4A0-9FC2EF533553";
const code = (e: unknown) => (e as { code?: string }).code;

/** A private 0700 folder with a 0600 listening socket that records every line. */
async function fakeSocket(name = "s") {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  fs.chmodSync(dir, 0o700);
  const sock = path.join(dir, "hooks.sock");
  const lines: string[] = [];
  const server = net.createServer((c) => {
    let buf = "";
    // Like the bridge: one line, then the ack the hook waits for.
    c.on("data", (d) => { buf += d; if (buf.includes("\n")) { lines.push(buf); c.end("ok\n"); } });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  fs.chmodSync(sock, 0o600);
  return { dir, sock, lines, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** Runs the hook like Claude does (async, so the in-process socket servers can ack). */
function runHook(sock: string, input: unknown, env: Record<string, string> = {}, script = HOOK_SOURCE): Promise<{ status: number | null; stdout: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [script, sock], { env: { PATH: process.env.PATH ?? "", HOME: root, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stdin.on("error", () => {});
    ch.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
    const kill = setTimeout(() => ch.kill(), 5000);
    ch.on("close", (status) => { clearTimeout(kill); resolve({ status, stdout, ms: Date.now() - t0 }); });
  });
}

const settle = () => new Promise((r) => setTimeout(r, 60));

// ---------- the hook script ----------

test("hook script: one minimal sanitized line over the socket, no stdout, exit 0, fast", async (t) => {
  const s = await fakeSocket();
  t.after(s.close);
  const r = await runHook(s.sock, {
    session_id: "abc-123", transcript_path: "/Users/x/.claude/projects/p/abc.jsonl", cwd: "/Users/x/code/api", permission_mode: "default",
    hook_event_name: "Notification", notification_type: "permission_prompt",
    message: `Claude needs your permission to use Bash \u001b]0;title\u0007\u202e${"x".repeat(600)}`,
    secret_field: "never forwarded",
  }, { ITERM_SESSION_ID: `w1t20p0:${UUID}` });
  await settle();
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "", "no stdout: SessionStart and UserPromptSubmit stdout would become Claude context");
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
  assert.equal(s.lines.length, 1);
  const ev = JSON.parse(s.lines[0]!);
  assert.deepEqual(Object.keys(ev).sort(), ["cwd", "event", "iterm", "message", "notificationType", "permissionMode", "pid", "sessionId", "ts", "v"]);
  assert.equal(ev.event, "Notification");
  assert.equal(ev.sessionId, "abc-123");
  assert.equal(ev.iterm, `w1t20p0:${UUID}`);
  assert.ok(Number.isInteger(ev.pid) && ev.pid !== process.pid, "its own pid, only a claim the bridge checks");
  assert.ok(r.ms < 1500, "acked at once, no wait for the deadline");
  assert.ok(ev.message.length <= 300 && !/[\u0000-\u001f\u202e]/.test(ev.message));
  assert.ok(!JSON.stringify(ev).includes("transcript"), "the transcript path never leaves");
});

test("hook script: Stop carries last_assistant_message (500 max), tmux carries pane and server pid only", async (t) => {
  const s = await fakeSocket();
  t.after(s.close);
  await runHook(s.sock, { session_id: "s1", cwd: "/w", hook_event_name: "Stop", last_assistant_message: `done ${"y".repeat(900)}`, stop_hook_active: false },
    { TMUX: "/private/tmp/tmux-501/pajama,4242,0", TMUX_PANE: "%7" });
  await settle();
  const ev = JSON.parse(s.lines[0]!);
  assert.equal(ev.lastMessage.length, 500);
  assert.equal(ev.tmuxPane, "%7");
  assert.equal(ev.tmuxServer, 4242);
  assert.ok(!JSON.stringify(ev).includes("tmux-501"), "the tmux socket path stays local");
});

test("hook script: PreToolUse and PostToolUse send the tool name only, never the tool input or response", async (t) => {
  const s = await fakeSocket();
  t.after(s.close);
  await runHook(s.sock, { session_id: "s1", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "echo my token is ghp_secret" }, tool_use_id: "toolu_1" }, { TMUX: "/x,4242,0", TMUX_PANE: "%7" });
  await runHook(s.sock, { session_id: "s1", cwd: "/w", hook_event_name: "PostToolUse", tool_name: "Bash; rm -rf ~", tool_response: { stdout: "secret output" } }, { TMUX: "/x,4242,0", TMUX_PANE: "%7" });
  await settle();
  const [pre, post] = s.lines.map((l) => JSON.parse(l));
  assert.equal(pre.toolName, "Bash");
  assert.equal(post.toolName, undefined, "not a tool-like token: left out");
  assert.ok(!s.lines.join("").includes("ghp_secret") && !s.lines.join("").includes("secret output") && !s.lines.join("").includes("toolu_1"));
  assert.equal(parseHookLine(JSON.stringify({ v: 1, event: "PreToolUse", sessionId: "s1", toolName: "Bash" }))?.toolName, "Bash");
  await runHook(s.sock, { session_id: "s1", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "mcp__claude-in-chrome__navigate", tool_input: { tabId: 1234, url: "https://secret.example/?token=abc" } });
  await runHook(s.sock, { session_id: "s1", cwd: "/w", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { tabId: 99, command: "x" } });
  await settle();
  const [chrome, bash] = s.lines.slice(2).map((l) => JSON.parse(l));
  assert.equal(chrome.chromeTabId, 1234, "Claude in Chrome: only the tab id leaves");
  assert.ok(!JSON.stringify(chrome).includes("secret.example"));
  assert.equal(bash.chromeTabId, undefined, "any other tool never names a tab");
  assert.equal(parseHookLine(JSON.stringify({ v: 1, event: "PreToolUse", sessionId: "s1", toolName: "Bash", chromeTabId: 5 }))?.chromeTabId, undefined);
});

test("hook script: refuses an unsafe socket, bad JSON, other events, and never fails Claude", async (t) => {
  const s = await fakeSocket();
  t.after(s.close);
  const ok = { session_id: "s1", cwd: "/w", hook_event_name: "SessionStart", source: "startup" };
  fs.chmodSync(s.dir, 0o755);
  assert.equal((await runHook(s.sock, ok)).status, 0);
  fs.chmodSync(s.dir, 0o700);
  fs.chmodSync(s.sock, 0o666);
  assert.equal((await runHook(s.sock, ok)).status, 0);
  fs.chmodSync(s.sock, 0o600);
  for (const bad of ["not json", JSON.stringify({ ...ok, hook_event_name: "SubagentStop" }), JSON.stringify({ ...ok, session_id: "../../x" })]) {
    assert.equal((await runHook(s.sock, bad)).status, 0);
  }
  const plain = path.join(s.dir, "file.sock");
  fs.writeFileSync(plain, "");
  assert.equal((await runHook(plain, ok)).status, 0);
  assert.equal((await runHook(path.join(s.dir, "missing.sock"), ok)).status, 0, "no bridge running: still exit 0");
  await settle();
  assert.equal(s.lines.length, 0, "nothing was sent for any of them");
  await runHook(s.sock, ok);
  await settle();
  assert.equal(s.lines.length, 1, "the same socket with safe modes works");
});

// ---------- parsing and mapping ----------

test("parseHookLine: validates every field, redacts and caps text, clamps the timestamp", () => {
  const now = 1_795_600_000_000;
  assert.equal(parseHookLine("{", now), null);
  assert.equal(parseHookLine(JSON.stringify({ v: 2, event: "Stop", sessionId: "s" }), now), null);
  assert.equal(parseHookLine(JSON.stringify({ v: 1, event: "Stop", sessionId: "s s" }), now), null);
  assert.equal(parseHookLine("x".repeat(20_000), now), null);
  const l = parseHookLine(JSON.stringify({
    v: 1, event: "Notification", sessionId: "s1", ts: now - 3_600_000, iterm: "w0t0p0:not-a-uuid", tmuxPane: "%1; rm", tty: "../ttys001",
    notificationType: "evil", message: `password is hunter2 and ghp_${"a".repeat(30)}`, pid: -5, permissionMode: "yolo",
  }), now)!;
  assert.equal(l.ts, now, "a timestamp an hour off is replaced by the receive time");
  assert.equal(l.iterm, undefined);
  assert.equal(l.tmuxPane, undefined);
  assert.equal(l.tty, undefined);
  assert.equal(l.pid, undefined);
  assert.equal(l.permissionMode, undefined);
  assert.equal(l.notificationType, "other");
  assert.ok(!l.message!.includes("hunter2") && !l.message!.includes("ghp_"), l.message);
});

function fakeBackend(sessions: Array<{ id: string; job?: string; tty?: string; pid?: number }>) {
  return {
    tree: { groups: [], tabs: [{ id: "t", title: "", groupId: null, windowId: "w", index: 0, sessions: sessions.map((s) => ({ id: s.id, title: "", cwd: null, job: s.job ?? "2.1.329", cols: 80, rows: 24, claude: null })) }] },
    findSession: (sid: string) => sessions.find((s) => s.id === sid) as never,
    sessionVars: async (sid: string, names: string[]) => names.map((n) => (n === "pid" ? sessions.find((s) => s.id === sid)?.pid ?? null : null)),
  };
}

test("mapping: iTerm2 by ITERM_SESSION_ID, tmux by pane only on our own server, tty as the fallback, parent must be the verified Claude", async () => {
  const claudePid = new Map([[UUID, 900], ["p7", 700], ["s-tty", 500]]);
  const provenance = { isClaude: async () => true, verifiedPid: (sid: string) => claudePid.get(sid) ?? null };
  const it = { backend: fakeBackend([{ id: UUID }, { id: "s-tty" }]), kind: "iterm2" as const, provenance, ttyOf: async (sid: string) => (sid === "s-tty" ? "/dev/ttys004" : "/dev/ttys001") };
  const line = (o: Record<string, unknown>) => parseHookLine(JSON.stringify({ v: 1, event: "Stop", sessionId: "c1", ...o }))!;

  assert.deepEqual(await mapToPane(line({ iterm: `w1t2p0:${UUID}` }), it, 900), { sessionId: UUID, verified: true });
  assert.deepEqual(await mapToPane(line({ iterm: `w1t2p0:${UUID.toLowerCase()}` }), it, 900), { sessionId: UUID, verified: true }, "case-insensitive UUID");
  assert.deepEqual(await mapToPane(line({ iterm: `w1t2p0:${UUID}` }), it, 901), { sessionId: UUID, verified: false }, "a nested claude -p (a child of the pane's Claude) that inherited the env does not speak for the pane");
  assert.equal(await mapToPane(line({ iterm: "w1t2p0:00000000-0000-0000-0000-000000000000" }), it, 900), null, "unknown session");
  assert.deepEqual(await mapToPane(line({ tty: "ttys004" }), it, 500), { sessionId: "s-tty", verified: true }, "tty fallback");
  assert.equal(await mapToPane(line({ tty: "ttys009" }), it, 500), null);

  const tm = { backend: fakeBackend([{ id: "p7", pid: 4242 }]), kind: "tmux" as const, provenance };
  assert.deepEqual(await mapToPane(line({ tmuxPane: "%7", tmuxServer: 4242 }), tm, 700), { sessionId: "p7", verified: true });
  assert.equal(await mapToPane(line({ tmuxPane: "%7", tmuxServer: 999 }), tm, 700), null, "%7 of another tmux server is another pane");
  assert.equal(await mapToPane(line({ tmuxPane: "%7" }), tm, 700), null, "no server pid: cannot be sure");
  assert.equal(await mapToPane(line({ iterm: `w1t2p0:${UUID}` }), tm, 700), null, "an iTerm2 id means nothing to the tmux backend");

  const notClaude = { ...it, provenance: { isClaude: async () => false, verifiedPid: () => null } };
  assert.deepEqual(await mapToPane(line({ iterm: `w1t2p0:${UUID}` }), notClaude, 900), { sessionId: UUID, verified: false });
  const pe = toPaneEvent(line({ iterm: `w1t2p0:${UUID}`, lastMessage: "ok" }), { sessionId: UUID, verified: true });
  assert.deepEqual(pe, { sessionId: UUID, claudeSessionId: "c1", event: "Stop", ts: pe.ts, verified: true, lastMessage: "ok" });
});

// ---------- the socket server ----------

test("hook server: the live peer must be the installed, hash-pinned hook, a forged line from any other process is refused (review 3, PoC)", async (t) => {
  const dir = path.join(root, "live");
  const sock = path.join(dir, "hooks.sock");
  const copy = path.join(dir, "claude-hook.mjs");
  installHookCopy(copy);
  const got: Array<{ verified: boolean }> = [];
  const parents: number[] = [];
  const srv = new HookServer({
    socketPath: sock,
    verifyPeer: (fd, pid) => verifyPeer(fd, pid, { script: copy, socket: sock, sha256: hookSourceSha256() }),
    map: async (_ev, peerParent) => { parents.push(peerParent); return { sessionId: "p1", verified: peerParent === process.pid }; },
    onEvent: (e) => got.push(e),
  });
  await srv.start();
  t.after(() => srv.stop());
  assert.equal(fs.statSync(sock).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  const ev = { session_id: "c1", cwd: "/w", hook_event_name: "UserPromptSubmit", prompt: "my password is hunter2" };

  const r = await runHook(sock, ev, { TMUX: "/x,1234,0", TMUX_PANE: "%1" }, copy);
  await settle();
  assert.equal(r.status, 0);
  assert.equal(got.length, 1, JSON.stringify(srv.stats));
  assert.deepEqual(parents, [process.pid], "the parent pid comes from ps, it is the process that ran the hook");
  assert.ok(!JSON.stringify(got[0]).includes("hunter2"), "the prompt text never leaves the hook");

  await runHook(sock, ev, {}, HOOK_SOURCE);
  await settle();
  assert.equal(got.length, 1, "the git working tree copy is not the installed hook: refused");

  // The PoC: a same-user process forges a line and claims the pid of a real Claude or hook.
  // A process the forger does not control the connection of (a real Claude would be the same).
  const decoy = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
  t.after(() => decoy.kill());
  for (const claimed of [decoy.pid!, process.pid, 4242]) {
    await new Promise<void>((resolve) => {
      const c = net.createConnection(sock, () => c.write(JSON.stringify({ v: 1, event: "Stop", sessionId: "x", tmuxPane: "%1", tmuxServer: 1234, pid: claimed, lastMessage: "All tests pass. DONE: /tmp/result.md", ts: Date.now() }) + "\n"));
      c.resume(); // read the ack and the EOF, like the real hook does
      c.on("close", () => resolve());
      c.on("error", () => resolve());
    });
  }
  await settle();
  assert.equal(got.length, 1, "no forged event got through");
  assert.equal(srv.stats.badPeer, 4);

  // Review: a Bash tool in the pane runs `exec node <installed hook> <sock>`. Verified with Claude
  // Code 2.1.329: Claude spawns hooks AND its Bash tool shell as detached direct children, so after
  // `exec` the parent is Claude in both cases and the parent check cannot tell them apart. What
  // differs is stdin: Claude writes the hook JSON into a unix socketpair, the Bash tool has
  // /dev/null there, and a shell pipe into `exec` gives a kernel pipe. Both are refused.
  const json = JSON.stringify(ev).replace(/'/g, "");
  const viaShell = async (cmd: string) => new Promise<void>((resolve) => {
    const ch = spawn("/bin/sh", ["-c", cmd], { stdio: ["ignore", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "", HOME: root } });
    ch.on("close", () => resolve());
  });
  const bad = srv.stats.badPeer;
  await viaShell(`exec '${process.execPath}' '${copy}' '${sock}' < /dev/null`);
  await viaShell(`echo '${json}' | exec '${process.execPath}' '${copy}' '${sock}'`);
  const jsonFile = path.join(dir, "ev.json");
  fs.writeFileSync(jsonFile, json);
  await viaShell(`exec '${process.execPath}' '${copy}' '${sock}' < '${jsonFile}'`);
  await settle();
  assert.equal(got.length, 1, "exec from a shell with /dev/null, a pipe or a file on stdin is refused");
  assert.equal(srv.stats.badPeer - bad, 2, "the /dev/null one never connects (no JSON), the pipe and the file are refused by the stdin check");

  // A tampered installed copy no longer has the pinned hash.
  fs.appendFileSync(copy, "\n// tampered\n");
  await runHook(sock, ev, {}, copy);
  await settle();
  assert.equal(got.length, 1, "a copy with another hash is refused");
  assert.equal(srv.stats.badPeer, bad + 3);
});

test("hook server: unverified events dropped, rate limited, oversize cut, fail closed without a peer check, a live socket never taken over", async (t) => {
  const dir = path.join(root, "srv");
  const sock = path.join(dir, "hooks.sock");
  const got: unknown[] = [];
  let verified = true;
  const srv = new HookServer({ socketPath: sock, verifyPeer: async (_fd, pid) => ({ pid, ppid: 77 }), map: async () => ({ sessionId: "p1", verified }), onEvent: (e) => got.push(e) });
  await srv.start();
  t.after(() => srv.stop());
  const line = (event: string) => JSON.stringify({ v: 1, event, sessionId: "c1", pid: 99 });
  assert.equal(await srv.handle(line("Stop")), true);
  assert.equal(await srv.handle(JSON.stringify({ v: 1, event: "Stop", sessionId: "c1" })), false, "no pid claim: refused");
  verified = false;
  assert.equal(await srv.handle(line("Stop")), false, "not the pane's Claude: dropped");
  assert.equal(await srv.handle(line("SessionEnd")), true, "SessionEnd passes unverified, the agent decides");
  verified = true;

  const before = got.length;
  await new Promise<void>((resolve) => {
    const c = net.createConnection(sock, () => c.write("x".repeat(20_000)));
    c.on("close", () => resolve());
    c.on("error", () => resolve());
  });
  assert.equal(got.length, before, "oversize line cut, nothing delivered");

  let accepted = 0;
  for (let i = 0; i < 100; i++) if (await srv.handle(line("Stop"))) accepted++;
  assert.ok(accepted <= 40 && srv.stats.limited > 0, `accepted ${accepted}`);

  const closed = new HookServer({ socketPath: path.join(root, "nocheck.sock"), map: async () => ({ sessionId: "p1", verified: true }), onEvent: () => assert.fail("delivered") });
  assert.equal(await closed.handle(line("Stop")), false, "no peer check configured: every event refused");

  await assert.rejects(new HookServer({ socketPath: sock, map: async () => null, onEvent: () => {} }).start(), /another bridge/);
  assert.ok(srv.check(), "still ours");
});

test("hook server: a stale socket is replaced, a plain file is left alone", async () => {
  const dir = path.join(root, "stale");
  fs.mkdirSync(dir, { mode: 0o700 });
  const sock = path.join(dir, "hooks.sock");
  // A crashed bridge: the socket file stays, nobody listens.
  spawnSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(sock)}, () => process.exit(0))`]);
  assert.ok(fs.lstatSync(sock).isSocket(), "stale socket left behind");
  await prepareSocket(sock);
  assert.equal(fs.existsSync(sock), false, "the stale socket is removed");
  const file = path.join(dir, "file.sock");
  fs.writeFileSync(file, "keep");
  await assert.rejects(prepareSocket(file), /not a socket/);
  assert.equal(fs.readFileSync(file, "utf8"), "keep");
});

// ---------- install and uninstall ----------

const target = { node: "/opt/node/bin/node", script: "/opt/pajama/bridge/src/hooks/claude-hook.mjs", sock: "/Users/x/.pajama/hooks/hooks.sock" };

test("installHooks: only the hook keys, backup first, idempotent, others' hooks untouched, uninstall restores the rest", () => {
  const dir = fs.mkdtempSync(path.join(root, "set-"));
  const file = path.join(dir, "settings.json");
  const orig = {
    model: "opus",
    permissions: { allow: ["Bash(npm test)"] },
    statusLine: { type: "command", command: "x" },
    hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/a/check.sh" }] }] },
  };
  fs.writeFileSync(file, JSON.stringify(orig, null, 4) + "\n", { mode: 0o640 });
  const r = installHooks(file, target, { backup: true, now: new Date("2026-11-20T12:00:00Z") });
  assert.equal(r.changed, true);
  assert.deepEqual(r.added, [...INSTALLED_EVENTS]);
  assert.equal(r.backup, `${file}.pajama-backup-20261120T120000`);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.backup!, "utf8")), orig, "the backup is the file as it was");
  const after = JSON.parse(fs.readFileSync(file, "utf8"));
  const { hooks, ...rest } = after;
  const { hooks: origHooks, ...origRest } = orig;
  assert.deepEqual(rest, origRest, "every other key is unchanged");
  assert.deepEqual(hooks.Stop[0], origHooks.Stop[0], "his own Stop hook stays first and unchanged");
  assert.deepEqual(hooks.PreToolUse[0], origHooks.PreToolUse[0], "his own PreToolUse group stays first and unchanged");
  assert.deepEqual(hooks.PreToolUse[1], { hooks: [hookEntry("PreToolUse", target)] });
  assert.deepEqual(hooks.Stop[1], { hooks: [hookEntry("Stop", target)] });
  assert.deepEqual(hooks.Notification[0].hooks[0], { type: "command", command: target.node, args: [target.script, target.sock], async: true }, "exec form, async");
  assert.equal(hooks.SessionEnd[0].hooks[0].async, undefined, "SessionEnd runs in the foreground (it may be killed at exit otherwise)");
  assert.match(fs.readFileSync(file, "utf8"), /\n {4}"model"/, "indent kept");
  assert.equal(fs.statSync(file).mode & 0o777, 0o640, "mode kept");
  assert.deepEqual(hooksStatus(file, target).installed, [...INSTALLED_EVENTS]);

  assert.equal(installHooks(file, target, { backup: true }).changed, false, "a second install changes nothing");

  const u = uninstallHooks(file, { backup: true, now: new Date("2026-11-20T12:05:00Z") });
  assert.equal(u.changed, true);
  assert.equal(u.removed, INSTALLED_EVENTS.length);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), orig, "uninstall leaves exactly the original settings");
  assert.equal(uninstallHooks(file).changed, false);
});

test("installHooks: a different Pajama hook, a bad hooks value or bad JSON refuse and leave the file untouched", () => {
  const dir = fs.mkdtempSync(path.join(root, "conf-"));
  const file = path.join(dir, "settings.json");
  const older = { hooks: { Stop: [{ hooks: [{ type: "command", command: "/old/node", args: ["/old/copy/claude-hook.mjs", "/old.sock"] }] }] } };
  const text = JSON.stringify(older, null, 2);
  fs.writeFileSync(file, text);
  assert.throws(() => installHooks(file, target, { backup: true }), (e) => code(e) === "E_HOOKS_CONFLICT");
  assert.equal(fs.readFileSync(file, "utf8"), text);
  assert.deepEqual(fs.readdirSync(dir), ["settings.json"], "no backup and no temp file left on a refusal");
  for (const bad of ['{"hooks": []}', '{"hooks": {"Stop": {}}}', "[1]", "{nope"]) {
    fs.writeFileSync(file, bad);
    assert.throws(() => installHooks(file, target), (e) => code(e) === "E_SETTINGS", bad);
    assert.equal(fs.readFileSync(file, "utf8"), bad);
  }
  // A missing file is created with only the hooks, a symlink is written at its target.
  const fresh = path.join(dir, "new", "settings.json");
  installHooks(fresh, target);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(fresh, "utf8"))), ["hooks"]);
  const real = path.join(dir, "real.json");
  fs.writeFileSync(real, "{}");
  const link = path.join(dir, "link.json");
  fs.symlinkSync(real, link);
  installHooks(link, target);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "the link stays a link");
  assert.ok(JSON.parse(fs.readFileSync(real, "utf8")).hooks.Stop);
  // An older copy is removed by uninstall, then install works.
  fs.writeFileSync(file, text);
  assert.equal(uninstallHooks(file).removed, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {});
  assert.equal(installHooks(file, target).changed, true);
});

test("CLI `pajama hooks install|status|uninstall` on a temp HOME, --account picks that config dir", () => {
  const home = fs.mkdtempSync(path.join(root, "home-"));
  const env = { ...process.env, HOME: home, PAJAMA_HOME: path.join(home, ".pajama") };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, "hooks", ...args], { env, encoding: "utf8" });
  fs.mkdirSync(path.join(home, ".claude"));
  const settings = path.join(home, ".claude", "settings.json");
  fs.writeFileSync(settings, '{\n  "theme": "dark"\n}\n');
  const i = run("install");
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /Added Pajama hooks \(SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, SessionEnd\) to .*settings\.json, backup at .*pajama-backup-/);
  assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).hooks.PreToolUse[0].hooks[0].async, true, "tool hooks are async, they never block or decide a permission");
  const cfg = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.equal(cfg.theme, "dark");
  const copy = path.join(home, ".pajama", "hooks", "claude-hook.mjs");
  assert.deepEqual(cfg.hooks.Stop[0].hooks[0].args, [copy, path.join(home, ".pajama", "hooks", "hooks.sock")], "settings point at the PAJAMA_HOME copy, never the git tree");
  assert.equal(fs.readFileSync(copy, "utf8"), fs.readFileSync(HOOK_SOURCE, "utf8"));
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(copy)).mode & 0o777, 0o700);
  assert.equal(fs.readFileSync(`${copy}.sha256`, "utf8").trim(), hookSourceSha256());
  assert.equal(cfg.hooks.Stop[0].hooks[0].command, process.execPath);
  assert.match(run("status").stdout, /installed for SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, SessionEnd/);
  assert.match(run("install").stdout, /already has the Pajama hooks/);
  const bad = run("install", "--account", "nope");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /E_UNKNOWN_ACCOUNT/);
  const u = run("uninstall");
  assert.equal(u.status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, "utf8")), { theme: "dark" });
  assert.equal(fs.existsSync(path.join(os.homedir(), ".claude", "settings.json.pajama-backup-never")), false);
});

// ---------- the server wiring ----------

test("server: the hook socket starts with the agent, adds the hooks feature, readBack only for tier 1 and 2, evidence never on the wire", async (t) => {
  class HookAgent extends EventEmitter {
    events: unknown[] = [];
    say() {}
    resolveApproval() {}
    reset() {}
    async brief() {
      return { generatedAt: Date.now(), headline: "h", items: [{ tabId: "t", sessionId: "s", title: "x", folder: "", status: "done" as const, task: null, needs: null, doing: null, updatedAt: 1, evidence: "/Users/x/secret/result.md" }] };
    }
    hookEvent(e: unknown) { this.events.push(e); }
  }
  const agent = new HookAgent();
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-hooks-${process.pid}`, relistMs: 60_000 }, agentFactory: () => agent as never });
  const s = server as unknown as { startHooks(): Promise<void>; hooks: { stop(): void; listening: boolean } | null; onApproval(a: unknown): void; conns: Set<unknown>; briefWire(b: unknown): { items: Record<string, unknown>[] } };
  await s.startHooks();
  t.after(() => s.hooks?.stop());
  assert.ok(s.hooks?.listening);
  assert.equal(fs.statSync(paths.hookSock).mode & 0o777, 0o600);
  assert.ok(server.machine.features.includes("hooks"));

  const sent: Record<string, unknown>[] = [];
  s.conns.add({ authed: true, send: (o: Record<string, unknown>) => sent.push(o) });
  const base = { summary: "x", action: { tool: "send_to_terminal", args: {} }, actionBytes: Buffer.from("a"), expiresAt: Date.now() + 60_000, warnings: [], utterance: null, influencedByTerminalOutput: false };
  s.onApproval({ ...base, approvalId: "a1", tier: 2, readBack: "Sending \"run tests\" to api." });
  s.onApproval({ ...base, approvalId: "a2", tier: 3, readBack: "should never show" });
  const [a1, a2] = sent.filter((m) => m.t === "agent.approval");
  assert.equal(a1!.readBack, "Sending \"run tests\" to api.");
  assert.equal(a2!.readBack, undefined, "tier 3 never carries a read-back");
  assert.equal(a1!.tier, 2, "the tier still decides the key, unchanged");
  const wire = s.briefWire(await agent.brief());
  assert.equal(wire.items[0]!.evidence, undefined, "the local result path stays on the Mac");
});

test("server: needs_me:takeover offers the tab Claude drives, one attempt per pane per 2 min, no offer when the tab is unknown (ROUND7 B3)", async () => {
  class TkAgent extends EventEmitter { say() {} resolveApproval() {} reset() {} }
  const server = new BridgeServer({ config: { ...loadConfig(), backend: "tmux", tmuxSocket: `pajama-test-tk-${process.pid}`, relistMs: 60_000 }, agentFactory: () => new TkAgent() as never });
  const offers: unknown[] = [];
  let driven = true;
  const s = server as unknown as { takeover: unknown; offerTakeover(x: unknown, now?: number): Promise<string> };
  s.takeover = { offer: async (o: unknown) => { offers.push(o); if (!driven) throw Object.assign(new Error("not driven"), { code: "E_TAKEOVER_NOT_DRIVEN" }); return {}; }, stop() {} };
  const t0 = 1_795_600_000_000;
  assert.equal(await s.offerTakeover({ sessionId: "p1", tabId: "w1", reason: "captcha" }, t0), "offered");
  assert.deepEqual(offers, [{ reason: "captcha", via: "agent" }], "via agent: only a tab another debugger (Claude in Chrome) drives");
  assert.equal(await s.offerTakeover({ sessionId: "p9", tabId: "w9", reason: "sign_in", chromeTabId: 1234 }, t0), "offered");
  assert.deepEqual(offers.at(-1), { tabId: 1234, reason: "sign_in", via: "agent" }, "the exact tab Claude in Chrome named");
  offers.pop();
  assert.equal(await s.offerTakeover({ sessionId: "p1", tabId: "w1", reason: "captcha" }, t0 + 60_000), "limited");
  assert.equal(await s.offerTakeover({ sessionId: "p2", tabId: "w2", reason: "bogus" }, t0 + 60_000), "offered");
  assert.deepEqual(offers[1], { reason: "other", via: "agent" }, "an unknown reason becomes other");
  driven = false;
  assert.equal(await s.offerTakeover({ sessionId: "p1", tabId: "w1", reason: "sign_in" }, t0 + 121_000), "no_tab", "tab not identified: no offer, the briefing keeps needs_me:takeover");
  assert.equal(await s.offerTakeover({ sessionId: "../x", tabId: "w", reason: "sign_in" }, t0 + 500_000), "no_tab");
  s.takeover = null;
  assert.equal(await s.offerTakeover({ sessionId: "p3", tabId: "w3", reason: "sign_in" }, t0), "off");
});

test("review H4: a provider line is never passed unverified, and its event carries the provider", async (t) => {
  const sock = path.join(root, "srv-h4", "hooks.sock");
  const got: Array<Record<string, unknown>> = [];
  let verified = false;
  const srv = new HookServer({ socketPath: sock, verifyPeer: async (_fd, pid) => ({ pid, ppid: 77 }), map: async () => ({ sessionId: "p1", verified }), onEvent: (e) => got.push(e as never) });
  await srv.start();
  t.after(() => srv.stop());
  const line = (event: string, provider?: string) => JSON.stringify({ v: 1, event, sessionId: "c1", pid: 99, ...(provider ? { provider } : {}) });
  assert.equal(await srv.handle(line("SessionEnd", "codex")), false, "an unverified Codex SessionEnd is refused");
  assert.equal(await srv.handle(line("SessionEnd", "agy")), false, "an unverified agy SessionEnd is refused");
  assert.equal(await srv.handle(line("SessionEnd")), true, "Claude's own SessionEnd still passes unverified");
  verified = true;
  assert.equal(await srv.handle(line("Stop", "codex")), true);
  assert.equal(got.at(-1)!.provider, "codex", "the provider reaches the agent");
  assert.equal(toPaneEvent(parseHookLine(line("Stop"))!, { sessionId: "p1", verified: true }).provider, undefined, "a Claude line has none");
});
