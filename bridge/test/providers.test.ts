// ROUND8 B: Codex and Antigravity (agy) tabs next to Claude. The provider registry, the typed
// commands (quoting, no injection), process detection through Provenance, approval screens,
// models, the Codex and agy hook mapping and live peer check, `pajama hooks install --provider`
// and `pajama account add --provider codex` on temp homes. Never touches the real ~/.codex,
// ~/.gemini, ~/.claude, ~/.pajama or a running bridge.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Short paths: a unix socket path is capped at 104 bytes on macOS.
const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-pv-"));
process.env.PAJAMA_HOME = path.join(root, ".pajama");
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));

const R = await import("../src/providers/registry.ts");
const A = await import("../src/accounts.ts");
const { Provenance } = await import("../src/agent/provenance.ts");
const { AgentPanes } = await import("../src/providers/detect.ts");
const { mapInput } = await import("../src/hooks/agent-hook.mjs");
const { HookServer, mapToPane, parseHookLine, toPaneEvent } = await import("../src/hooks/server.ts");
const { verifyAgentPeer } = await import("../src/hooks/peer.ts");
const { installHookCopy } = await import("../src/hooks/install.ts");
const I = await import("../src/hooks/agent-install.ts");
const { permissionTool } = await import("../../agent/src/hookstate.ts");

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
const UUID = "C1B566E4-E1EC-4B5A-B4A0-9FC2EF533553";
const code = (e: unknown) => (e as { code?: string }).code;
const settle = () => new Promise((r) => setTimeout(r, 60));

// ---------- registry and typed commands ----------

test("registry: claude, codex and agy (gemini optional), start and resume commands, account env", () => {
  assert.deepEqual([...R.PROVIDER_IDS], ["claude", "codex", "agy", "gemini"]);
  assert.equal(R.providerCommand("codex", null), "codex");
  assert.equal(R.providerCommand("codex", null, { resume: true }), "codex resume --last");
  assert.equal(R.providerCommand("codex", "/Users/x/.codex-accounts/work"), "CODEX_HOME='/Users/x/.codex-accounts/work' codex");
  assert.equal(R.providerCommand("codex", "/Users/x/.codex-accounts/work", { resume: true }), "CODEX_HOME='/Users/x/.codex-accounts/work' codex resume --last");
  assert.equal(R.providerCommand("agy", null), "agy");
  assert.equal(R.providerCommand("agy", null, { resume: true }), "agy -c");
  assert.equal(R.providerCommand("gemini", null, { resume: true }), "gemini --resume latest");
  assert.equal(R.providerCommand("claude", "/d/w", { resume: true }), "CLAUDE_CONFIG_DIR='/d/w' claude --continue");
  assert.equal(R.PROVIDERS.codex.accountEnv, "CODEX_HOME");
  assert.equal(R.PROVIDERS.agy.accountEnv, null);
  assert.equal(R.PROVIDERS.codex.defaultModel, "gpt-6.2-sol");
  assert.equal(R.PROVIDERS.agy.defaultModel, "gemini-3.8-flash-medium");
  assert.ok(!R.PROVIDERS.agy.hookEvents.includes("PreToolUse"), "agy's PreToolUse must answer a decision: never installed");
});

test("typed commands: nothing a shell would expand gets in (quote, $, backtick, backslash, newline, relative, ..)", () => {
  for (const bad of ["/x/'y", "/x/$(id)", "/x/`id`", "/x/a\\b", "/x/a\nrm -rf ~", "rel/dir", "/x/../y", "/x/", "/x/\u202ey"]) {
    assert.throws(() => R.providerCommand("codex", bad), (e) => code(e) === "E_ACCOUNT_DIR", JSON.stringify(bad));
  }
  assert.throws(() => R.providerCommand("agy", "/x/y"), (e) => code(e) === "E_UNKNOWN_ACCOUNT", "agy has no account folder to type");
  assert.throws(() => R.providerCommand("nope" as never, null), (e) => code(e) === "E_UNKNOWN_PROVIDER");
  assert.ok(!R.isProviderId("codex; rm -rf ~") && !R.isProviderId("CODEX") && R.isProviderId("agy"));
});

test("claimedProvider: the job name only claims, every CLI's process name", () => {
  assert.equal(R.claimedProvider("claude"), "claude");
  assert.equal(R.claimedProvider("2.1.329"), "claude");
  assert.equal(R.claimedProvider("codex"), "codex");
  assert.equal(R.claimedProvider("/Users/x/.nvm/versions/node/v24/lib/node_modules/@openai/codex/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex"), "codex");
  assert.equal(R.claimedProvider("agy"), "agy");
  assert.equal(R.claimedProvider("antigravity"), "agy");
  assert.equal(R.claimedProvider("node"), "gemini");
  for (const j of ["zsh", "vim", "codexx", null, ""]) assert.equal(R.claimedProvider(j), null);
});

// ---------- accounts ----------

test("accounts: a Codex account is a CODEX_HOME folder, never typed as a Claude folder, agy has none", () => {
  const home = fs.mkdtempSync(path.join(root, "acc-"));
  const o = { home: path.join(home, ".pajama"), root: path.join(home, ".codex-accounts") };
  const { account, next } = A.addAccount("cx", "Codex Work", { ...o, provider: "codex" });
  assert.equal(account.provider, "codex");
  assert.equal(account.dir, fs.realpathSync(path.join(home, ".codex-accounts", "cx")));
  assert.equal(next, `CODEX_HOME='${account.dir}' codex login`);
  assert.equal(fs.statSync(account.dir!).mode & 0o777, 0o700);
  assert.ok(!fs.existsSync(path.join(account.dir!, "settings.json")), "no Claude status line in a Codex home");
  const stored = JSON.parse(fs.readFileSync(path.join(o.home, "accounts.json"), "utf8"));
  assert.equal(stored.accounts[0].provider, "codex");
  assert.deepEqual(A.listAccounts(o).map((a) => a.id), ["main"], "Claude lists (usage, status line, island) never show it");
  assert.deepEqual(A.listAccounts(o, "codex").map((a) => [a.id, a.dir]), [["main", null], ["cx", account.dir]]);
  assert.equal(A.resolveAccount("cx", o, "codex").dir, account.dir);
  assert.throws(() => A.resolveAccount("cx", o), (e) => code(e) === "E_UNKNOWN_ACCOUNT", "a Codex home is never CLAUDE_CONFIG_DIR");
  assert.throws(() => A.resolveAccount("cx", o, "agy"), (e) => code(e) === "E_UNKNOWN_ACCOUNT");
  assert.deepEqual(A.resolveAccount(undefined, o, "agy"), { id: "main", label: "Main", dir: null, provider: "agy" });
  assert.equal(A.agentCommand("codex", A.resolveAccount("cx", o, "codex"), { resume: true }), `CODEX_HOME='${account.dir}' codex resume --last`);
  assert.equal(A.agentCommand("codex", A.resolveAccount(undefined, o, "codex")), "codex");
  assert.throws(() => A.addAccount("g", undefined, { ...o, provider: "agy" }), (e) => code(e) === "E_NO_ACCOUNTS");
  assert.throws(() => A.addAccount("cx", undefined, o), (e) => code(e) === "E_ACCOUNT_EXISTS", "ids are unique across providers");
  // A Claude account next to it, an entry of an unknown provider is dropped, never typed.
  A.addAccount("work", undefined, { home: o.home, root: path.join(home, ".claude-accounts"), command: "true" });
  const raw = JSON.parse(fs.readFileSync(path.join(o.home, "accounts.json"), "utf8"));
  raw.accounts.push({ id: "odd", label: "Odd", dir: "/tmp", provider: "openhands" });
  fs.writeFileSync(path.join(o.home, "accounts.json"), JSON.stringify(raw));
  assert.deepEqual(A.listAllAccounts(o).map((a) => [a.id, a.provider ?? "claude"]), [["main", "claude"], ["work", "claude"], ["cx", "codex"]]);
  assert.equal(A.labelAccount("cx", "Codex Home", o).label, "Codex Home");
  assert.equal(A.removeAccount("cx", o)?.provider, "codex");
  assert.ok(fs.existsSync(account.dir!), "remove keeps the folder and its login");
});

// ---------- detection ----------

/** A fake world: a Codex npm install (wrapper + native), agy on PATH, a gemini-cli package, impostors. */
function world() {
  const home = fs.mkdtempSync(path.join(root, "w-"));
  const bin = path.join(home, ".nvm", "versions", "node", "v24.0.0", "bin");
  const pkg = path.join(home, ".nvm", "versions", "node", "v24.0.0", "lib", "node_modules", "@openai", "codex");
  const native = path.join(pkg, "node_modules", "@openai", "codex-darwin-arm64", "vendor", "aarch64-apple-darwin", "bin", "codex");
  fs.mkdirSync(path.dirname(native), { recursive: true });
  fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(native, "native");
  fs.writeFileSync(path.join(pkg, "bin", "codex.js"), "wrapper");
  fs.symlinkSync(path.join(pkg, "bin", "codex.js"), path.join(bin, "codex"));
  const brew = path.join(home, "brew");
  fs.mkdirSync(brew);
  fs.writeFileSync(path.join(brew, "agy"), "agy");
  const gem = path.join(home, "Cellar", "gemini-cli", "0.67.0", "bin");
  fs.mkdirSync(gem, { recursive: true });
  fs.writeFileSync(path.join(gem, "gemini"), "#!node");
  fs.symlinkSync(path.join(gem, "gemini"), path.join(brew, "gemini"));
  const fake = path.join(home, "evil");
  fs.mkdirSync(fake);
  for (const n of ["codex", "agy", "node"]) fs.writeFileSync(path.join(fake, n), "evil");
  const node = path.join(home, "node");
  fs.writeFileSync(node, "node");
  return { home, brew, native: fs.realpathSync(native), agy: fs.realpathSync(path.join(brew, "agy")), gemini: fs.realpathSync(path.join(gem, "gemini")), fake: fs.realpathSync(fake), node: fs.realpathSync(node) };
}

test("providerRoots: the Codex wrapper resolves to its native vendor folder, agy by file, gemini by package", () => {
  const w = world();
  const codex = R.providerRoots("codex", w.home, "");
  assert.ok(R.inRoots(w.native, codex), JSON.stringify(codex));
  assert.ok(!R.inRoots(path.join(w.fake, "codex"), codex));
  assert.ok(!R.inRoots(path.join(path.dirname(w.native), "sh"), codex), "only the basename codex inside the vendor folder");
  const agy = R.providerRoots("agy", w.home, w.brew);
  assert.ok(R.inRoots(w.agy, agy));
  assert.ok(!R.inRoots(path.join(w.fake, "agy"), agy));
  const gem = R.providerRoots("gemini", w.home, w.brew);
  assert.ok(gem.dirs.some((d) => w.gemini.startsWith(d + path.sep)));
  assert.deepEqual(R.installedProviders(w.home, w.brew, false), ["codex", "agy", "gemini"]);
});

test("Provenance.agentOf: a pane is codex or agy only when its job pid runs the real binary, fails closed", async () => {
  const w = world();
  const roots = { codex: R.providerRoots("codex", w.home, ""), agy: R.providerRoots("agy", w.home, w.brew), gemini: R.providerRoots("gemini", w.home, w.brew) };
  const exeOf: Record<number, string> = { 10: w.native, 11: path.join(w.fake, "codex"), 12: w.agy, 13: path.join(w.fake, "agy"), 14: w.node, 15: w.node };
  const argvOf: Record<number, string> = { 14: `${w.node} ${path.join(w.brew, "gemini")}`, 15: `${w.node} ${path.join(w.fake, "node")}` };
  const pids: Record<string, number> = { s1: 10, s2: 11, s3: 12, s4: 13, s5: 14, s6: 15 };
  let lsofCalls = 0;
  const backend = {
    sessionVars: async (sid: string, names: string[]): Promise<unknown[]> => names.map((n) => (n === "jobPid" ? pids[sid] ?? null : null)),
    programNamedTabs: async () => new Set<string>(),
  };
  const exec = async (file: string, args: string[]) => {
    const pid = Number(args[args.indexOf("-p") + 1]);
    if (file === "/usr/sbin/lsof") { lsofCalls++; return exeOf[pid] ? `p${pid}\nn${exeOf[pid]}\n` : ""; }
    if (file === "/bin/ps") return argvOf[pid] ?? "";
    return "";
  };
  const p = new Provenance(backend as never, { exec, platform: "darwin", roots: { dirs: [], files: [] }, providerRoots: (x) => roots[x] });
  assert.equal(await p.agentOf("s1", "codex"), "codex");
  assert.equal(await p.agentOf("s2", "codex"), null, "a binary named codex elsewhere is not Codex");
  assert.equal(await p.agentOf("s3", "agy"), "agy");
  assert.equal(await p.agentOf("s4", "agy"), null);
  assert.equal(await p.agentOf("s5", "node"), "gemini");
  assert.equal(await p.agentOf("s6", "node"), null, "node running some other script is not the Gemini CLI");
  assert.equal(await p.agentOf("s1", "zsh"), null, "no claim, no check");
  assert.equal(await p.agentOf("s1", "agy"), null, "the real Codex binary claimed as agy is not agy");
  assert.deepEqual(p.verifiedAgent("s3"), { provider: "agy", pid: 12 });
  assert.equal(p.verifiedAgentPid("s3", "codex"), null);
  assert.equal(p.verifiedAgent("s4"), null);
  const before = lsofCalls;
  await p.agentOf("s3", "agy");
  assert.equal(lsofCalls, before, "cached per pid");
  pids.s3 = 13;
  backend.sessionVars = async (sid: string, names: string[]): Promise<unknown[]> => names.map((n) => (n === "jobPid" ? pids[sid] ?? null : n === "jobName" ? "agy" : null));
  assert.equal(await p.agentFresh("s3"), null, "fresh read sees the impostor that took the pane over");
});

// ---------- approval screens and models ----------

const CODEX_DIALOG = [
  "  Would you like to run the following command?",
  "",
  "  $ npm test",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for this command (a)",
  "  3. No, and tell Codex what to do differently (esc)",
].join("\n");

test("approvalOnScreen: header AND an answer option of that CLI, in the last 30 lines", () => {
  assert.equal(R.approvalOnScreen("codex", CODEX_DIALOG), true);
  assert.equal(R.approvalOnScreen("codex", "Would you like to make the following edits?\n\n 1. Yes, proceed"), true);
  assert.equal(R.approvalOnScreen("codex", "echo Would you like to run the following command?"), false, "a printed phrase alone is not a dialog");
  assert.equal(R.approvalOnScreen("codex", CODEX_DIALOG + "\n".repeat(40)), false, "scrolled away");
  assert.equal(R.approvalOnScreen("agy", "Requesting your permission:\n run_command npm test\n > Yes, allow tool call\n   No"), true);
  assert.equal(R.approvalOnScreen("agy", CODEX_DIALOG), false, "each CLI its own strings");
  assert.equal(R.approvalOnScreen("gemini", "Allow execution of: 'npm test'?"), true);
  assert.equal(R.approvalOnScreen("claude", CODEX_DIALOG), false, "Claude keeps its own parser");
});

test("models: config, flags, screen, clean tokens only", () => {
  assert.equal(R.modelFromCodexToml('model = "gpt-6-luna"\nmodel_reasoning_effort = "medium"\n[profiles.x]\nmodel = "o9"\n'), "gpt-6-luna");
  assert.equal(R.modelFromCodexToml('[profiles.x]\nmodel = "o9"\n'), null, "a profile's model is not the default");
  assert.equal(R.modelFromCodexToml('model = "$(rm -rf ~)"\n'), null);
  assert.equal(R.modelFromArgv("codex", ["codex", "-m", "gpt-6.2-sol"]), "gpt-6.2-sol");
  assert.equal(R.modelFromArgv("agy", ["agy", "--model", "gemini-3.8-flash-high"]), "gemini-3.8-flash-high");
  assert.equal(R.modelFromArgv("agy", ["agy", "-m", "x"]), null, "agy has no -m");
  assert.equal(R.modelFromArgv("claude", ["claude", "--model=claude-opus-5-5[1m]"]), "claude-opus-5-5[1m]");
  assert.equal(R.modelFromJson('{"model":"claude-sonnet-5-5"}'), "claude-sonnet-5-5");
  assert.equal(R.modelFromScreen("codex", "│ model:     gpt-6.2-sol   /model to change │"), "gpt-6.2-sol");
  assert.equal(R.modelFromScreen("agy", "  gemini-3.8-flash-medium · ~/code/api"), "gemini-3.8-flash-medium");
  for (const bad of ["", "a b", "x;y", "\u001b[31m", "a".repeat(80)]) assert.equal(R.cleanModel(bad), null, JSON.stringify(bad));
  const home = fs.mkdtempSync(path.join(root, "cfg-"));
  fs.mkdirSync(path.join(home, ".codex"));
  fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-6-luna"\n');
  assert.equal(R.configuredModel("codex", null, home), "gpt-6-luna");
  assert.equal(R.configuredModel("agy", null, home), null);
});

test("AgentPanes: provider only after verification, model from hook > flag > config > default, Codex account from CODEX_HOME", async () => {
  const home = fs.mkdtempSync(path.join(root, "ap-"));
  const accOpts = { home: path.join(home, ".pajama"), root: path.join(home, ".codex-accounts") };
  const { account } = A.addAccount("cx", "Codex Work", { ...accOpts, provider: "codex" });
  fs.writeFileSync(path.join(account.dir!, "config.toml"), 'model = "gpt-6-luna"\n');
  const verified = new Map<string, { provider: "codex" | "agy"; pid: number }>([["s1", { provider: "codex", pid: 41 }], ["s2", { provider: "agy", pid: 42 }]]);
  let changes = 0;
  const exec = async (file: string, args: string[]) => {
    const pid = Number(args[args.length - 1]);
    if (file === "/bin/ps" && args[0] === "eww") return pid === 41 ? `codex CODEX_HOME=${account.dir}` : "agy HOME=/x";
    if (file === "/bin/ps" && args.includes("uid=")) return String(process.getuid!());
    if (file === "/bin/ps") return pid === 42 ? "agy --model gemini-3.8-flash-high" : "codex";
    return "";
  };
  const panes = new AgentPanes({
    agentOf: async (sid) => verified.get(sid)?.provider ?? null,
    verifiedAgent: (sid) => verified.get(sid) ?? null,
    onChange: () => { changes++; },
    exec, platform: "darwin", home, pajamaHome: accOpts.home, accounts: accOpts,
  });
  assert.equal(panes.info("s1", "codex", "other"), null, "not verified yet: no provider");
  assert.equal(panes.info("s9", "zsh", "shell"), null);
  await settle();
  assert.equal(panes.info("s1", "codex", "other")?.provider, "codex");
  await settle();
  const c = panes.info("s1", "codex", "other")!;
  assert.equal(c.model, "gpt-6-luna", "from that account's config.toml");
  assert.equal(c.account?.id, "cx");
  assert.equal(c.account?.label, "Codex Work");
  panes.info("s2", "agy", "other");
  await settle();
  panes.info("s2", "agy", "other");
  await settle();
  assert.deepEqual(panes.info("s2", "agy", "other"), { provider: "agy", model: "gemini-3.8-flash-high" }, "a --model flag");
  panes.noteHookModel("s1", "codex", "gpt-6.2-sol");
  assert.equal(panes.info("s1", "codex", "other")?.model, "gpt-6.2-sol", "the verified hook's model wins");
  panes.noteHookModel("s1", "agy", "evil-model");
  assert.equal(panes.info("s1", "codex", "other")?.model, "gpt-6.2-sol", "a hook of another provider changes nothing");
  assert.ok(changes > 0);
  panes.prune(new Set());
  assert.equal(panes.info("s1", "zsh", "shell"), null);
});

// ---------- hook mapping ----------

test("mapInput: Codex hook JSON to HookState events, never the prompt, tool input or transcript", () => {
  const common = { session_id: "019a-c0de", transcript_path: "/Users/x/.codex/sessions/a.jsonl", cwd: "/Users/x/code/api", model: "gpt-6.2-sol", permission_mode: "default" };
  assert.deepEqual(mapInput("codex", { ...common, hook_event_name: "SessionStart", source: "startup" }),
    { sessionId: "019a-c0de", cwd: "/Users/x/code/api", model: "gpt-6.2-sol", permissionMode: "default", event: "SessionStart" });
  const p = mapInput("codex", { ...common, hook_event_name: "PermissionRequest", turn_id: "t1", tool_name: "Bash", tool_input: { command: "rm -rf /", description: "x" } });
  assert.equal(p.event, "Notification");
  assert.equal(p.notificationType, "permission_prompt");
  assert.equal(permissionTool(p.message), "Bash", "HookState reads the tool from the message like Claude's");
  assert.ok(!JSON.stringify(p).includes("rm -rf"), "never the tool input");
  const u = mapInput("codex", { ...common, hook_event_name: "UserPromptSubmit", prompt: "my password is hunter2" });
  assert.ok(!JSON.stringify(u).includes("hunter2") && !JSON.stringify(u).includes("transcript"));
  assert.equal(mapInput("codex", { ...common, hook_event_name: "Stop", stop_hook_active: false, last_assistant_message: "All done. DONE: /tmp/r.md" }).lastMessage, "All done. DONE: /tmp/r.md");
  assert.equal(mapInput("codex", { ...common, hook_event_name: "Interrupt" }).notificationType, "idle_prompt");
  assert.equal(mapInput("codex", { ...common, hook_event_name: "PreToolUse", tool_name: "mcp__claude-in-chrome__navigate" }).toolName, undefined, "only Claude may name a Claude in Chrome tool");
  assert.equal(mapInput("codex", { ...common, hook_event_name: "PreCompact" }), null);
  assert.equal(mapInput("codex", { ...common, session_id: "../../x", hook_event_name: "Stop" }).sessionId, undefined);
  assert.equal(mapInput("codex", { ...common, model: "a b; rm", hook_event_name: "Stop" }).model, undefined);
});

test("mapInput: agy protojson to HookState events, PreInvocation throttled, cancel is idle, auto is no model", () => {
  const common = { conversationId: "ec33ebf9-0cba-4100-8142-c61503f6c587", workspacePaths: ["/w"], transcriptPath: "/w/t.jsonl", modelName: "gemini-3.8-flash-medium", lastUserInput: "secret prompt", cwd: "/w" };
  assert.equal(mapInput("agy", { ...common, hookEventName: "SessionStart" }).event, "SessionStart");
  assert.equal(mapInput("agy", { ...common, hookEventName: "PreInvocation", invocationNum: 1 }).event, "PreToolUse");
  assert.equal(mapInput("agy", { ...common, hookEventName: "PreInvocation", invocationNum: 3 }), null, "not every model call");
  assert.equal(mapInput("agy", { ...common, hookEventName: "PreInvocation", invocationNum: 20 }).event, "PreToolUse", "every 10th is a progress signal");
  assert.equal(mapInput("agy", { ...common, hookEventName: "PostToolUse", toolCall: { name: "run_command", args: { CommandLine: "cat ~/.ssh/id_rsa" } } }).toolName, "run_command");
  assert.ok(!JSON.stringify(mapInput("agy", { ...common, hookEventName: "PostToolUse", toolCall: { name: "run_command", args: { CommandLine: "cat ~/.ssh/id_rsa" } } })).includes("ssh"));
  assert.equal(mapInput("agy", { ...common, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" }).event, "Stop");
  assert.equal(mapInput("agy", { ...common, hookEventName: "Stop", terminationReason: "USER_CANCELED" }).notificationType, "idle_prompt");
  assert.equal(mapInput("agy", { ...common, modelName: "auto", hookEventName: "Stop" }).model, undefined);
  assert.equal(mapInput("agy", { ...common, hookEventName: "Stop" }).model, "gemini-3.8-flash-medium");
  assert.ok(!JSON.stringify(mapInput("agy", { ...common, hookEventName: "Stop" })).includes("secret prompt"));
  assert.equal(mapInput("agy", { hook_event_name: "Stop", session_id: "x" }), null, "Codex shape is not agy");
  assert.equal(mapInput("other", { ...common, hookEventName: "Stop" }), null);
});

test("parseHookLine: provider lines keep provider and a clean model, a Claude in Chrome tool or unknown provider is refused", () => {
  const ok = parseHookLine(JSON.stringify({ v: 1, provider: "codex", event: "Stop", sessionId: "s1", model: "gpt-6.2-sol", ts: Date.now() }))!;
  assert.equal(ok.provider, "codex");
  assert.equal(ok.model, "gpt-6.2-sol");
  assert.equal(parseHookLine(JSON.stringify({ v: 1, provider: "openhands", event: "Stop", sessionId: "s1" })), null);
  const chrome = parseHookLine(JSON.stringify({ v: 1, provider: "agy", event: "PreToolUse", sessionId: "s1", toolName: "mcp__claude-in-chrome__navigate", chromeTabId: 3 }))!;
  assert.equal(chrome.toolName, undefined);
  assert.equal(chrome.chromeTabId, undefined);
  assert.equal(parseHookLine(JSON.stringify({ v: 1, provider: "agy", event: "Stop", sessionId: "s1", model: "x y" }))!.model, undefined);
  assert.equal(parseHookLine(JSON.stringify({ v: 1, event: "Stop", sessionId: "s1", model: "gpt" }))!.model, undefined, "Claude lines carry no model");
  const pe = toPaneEvent(ok, { sessionId: "p1", verified: true });
  // Review H4: the provider rides along, so HookState never lets it update a Claude pane. The model stays bridge-side.
  assert.equal(pe.provider, "codex");
  assert.ok(!("model" in pe), "the model stays on the bridge");
});

test("mapToPane: a Codex or agy line counts only when its parent is the pane's verified CLI of that provider", async () => {
  const sessions = [{ id: UUID, job: "codex" }];
  const backend = {
    tree: { groups: [], tabs: [{ id: "t", title: "", groupId: null, windowId: "w", index: 0, sessions: sessions.map((s) => ({ id: s.id, title: "", cwd: null, job: s.job, cols: 80, rows: 24, claude: null })) }] },
    findSession: (sid: string) => sessions.find((s) => s.id === sid) as never,
    sessionVars: async () => [],
  };
  const provenance = {
    isClaude: async () => true, verifiedPid: () => 900,
    agentOf: async () => "codex", verifiedAgentPid: (_sid: string, p: string) => (p === "codex" ? 700 : null),
  };
  const d = { backend, kind: "iterm2" as const, provenance };
  const line = (o: Record<string, unknown>) => parseHookLine(JSON.stringify({ v: 1, event: "Stop", sessionId: "c1", iterm: `w1t2p0:${UUID}`, ...o }))!;
  assert.deepEqual(await mapToPane(line({ provider: "codex" }), d, 700), { sessionId: UUID, verified: true });
  assert.deepEqual(await mapToPane(line({ provider: "codex" }), d, 900), { sessionId: UUID, verified: false }, "the Claude pid does not speak for Codex");
  assert.deepEqual(await mapToPane(line({ provider: "agy" }), d, 700), { sessionId: UUID, verified: false }, "the pane runs Codex, not agy");
  assert.deepEqual(await mapToPane(line({}), d, 700), { sessionId: UUID, verified: false }, "a Claude line is checked against Claude's pid");
  const noAgent = { ...d, provenance: { isClaude: async () => false, verifiedPid: () => null } };
  assert.deepEqual(await mapToPane(line({ provider: "codex" }), noAgent, 700), { sessionId: UUID, verified: false }, "an old provenance without agent support fails closed");
});

// ---------- the hook script, live ----------

async function fakeSocket(name = "s") {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  fs.chmodSync(dir, 0o700);
  const sock = path.join(dir, "hooks.sock");
  const lines: string[] = [];
  const server = net.createServer((c) => {
    let buf = "";
    c.on("data", (d) => { buf += d; if (buf.includes("\n")) { lines.push(buf); c.end("ok\n"); } });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  fs.chmodSync(sock, 0o600);
  return { dir, sock, lines, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function runHook(script: string, sock: string, provider: string, input: unknown, env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; ms: number }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const ch = spawn(process.execPath, [script, sock, provider], { env: { PATH: process.env.PATH ?? "", HOME: root, ...env }, stdio: ["pipe", "pipe", "ignore"] });
    let stdout = "";
    ch.stdout.on("data", (d) => (stdout += d));
    ch.stdin.on("error", () => {});
    ch.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
    const kill = setTimeout(() => ch.kill(), 5000);
    ch.on("close", (status) => { clearTimeout(kill); resolve({ status, stdout, ms: Date.now() - t0 }); });
  });
}

test("agent-hook.mjs: Codex gets no stdout, agy gets {} first, one minimal line, exit 0, fast", async (t) => {
  const s = await fakeSocket();
  t.after(s.close);
  const r = await runHook(I.AGENT_HOOK_SOURCE, s.sock, "codex", { session_id: "019a", cwd: "/w", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "secret-cmd" }, model: "gpt-6.2-sol" }, { ITERM_SESSION_ID: `w1t2p0:${UUID}` });
  await settle();
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "", "Codex: no stdout");
  assert.ok(r.ms < 2000, `took ${r.ms} ms`);
  const ev = JSON.parse(s.lines[0]!);
  assert.deepEqual(Object.keys(ev).sort(), ["cwd", "event", "iterm", "message", "model", "notificationType", "pid", "provider", "sessionId", "ts", "v"]);
  assert.equal(ev.provider, "codex");
  assert.ok(!JSON.stringify(ev).includes("secret-cmd"));
  const a = await runHook(I.AGENT_HOOK_SOURCE, s.sock, "agy", { conversationId: "ec33ebf9", hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", modelName: "gemini-3.8-flash-medium", cwd: "/w" }, { TMUX: "/tmp/x,4242,0", TMUX_PANE: "%3" });
  await settle();
  assert.equal(a.status, 0);
  assert.equal(a.stdout, "{}\n", "agy reads a JSON object from every hook");
  const ev2 = JSON.parse(s.lines[1]!);
  assert.equal(ev2.provider, "agy");
  assert.equal(ev2.tmuxPane, "%3");
  // Garbage, an unknown provider and an unsafe socket never fail the CLI.
  for (const [prov, sock, input] of [["agy", s.sock, "not json"], ["evil", s.sock, "{}"], ["codex", "/tmp/nope.sock", "{}"]] as const) {
    const x = await runHook(I.AGENT_HOOK_SOURCE, sock, prov, input);
    assert.equal(x.status, 0);
  }
  await settle();
  assert.equal(s.lines.length, 2);
});

test("hook server + verifyAgentPeer: the installed agent hook with its provider argv over a pipe, everything else refused", async (t) => {
  const dir = path.join(root, "live");
  const sock = path.join(dir, "hooks.sock");
  const copy = path.join(dir, "agent-hook.mjs");
  installHookCopy(copy, I.AGENT_HOOK_SOURCE);
  const got: Array<{ verified: boolean; event: string }> = [];
  const parents: number[] = [];
  const models: string[] = [];
  const srv = new HookServer({
    socketPath: sock,
    verifyPeer: (fd, pid, provider) => (provider ? verifyAgentPeer(fd, pid, provider, { script: copy, socket: sock, sha256: I.agentHookSha256() }) : Promise.resolve(null)),
    map: async (_ev, peerParent) => { parents.push(peerParent); return { sessionId: "p1", verified: peerParent === process.pid }; },
    onEvent: (e) => got.push(e),
    onLine: (e) => { if (e.model) models.push(e.model); },
  });
  await srv.start();
  t.after(() => srv.stop());
  const ev = { session_id: "c1", cwd: "/w", hook_event_name: "Stop", last_assistant_message: "ok", model: "gpt-6.2-sol" };
  const r = await runHook(copy, sock, "codex", ev, { TMUX: "/x,1234,0", TMUX_PANE: "%1" });
  await settle();
  assert.equal(r.status, 0);
  assert.equal(got.length, 1, JSON.stringify(srv.stats));
  assert.equal(got[0]!.event, "Stop");
  assert.deepEqual(parents, [process.pid], "the parent comes from ps");
  assert.deepEqual(models, ["gpt-6.2-sol"]);

  await runHook(I.AGENT_HOOK_SOURCE, sock, "codex", ev);
  await settle();
  assert.equal(got.length, 1, "the git working tree copy is not the installed hook");

  // A line claiming another provider than the process's argv, and a forged line from this process.
  await new Promise<void>((resolve) => {
    const c = net.createConnection(sock, () => c.write(JSON.stringify({ v: 1, provider: "agy", event: "Stop", sessionId: "x", tmuxPane: "%1", tmuxServer: 1234, pid: process.pid, ts: Date.now() }) + "\n"));
    c.resume();
    c.on("close", () => resolve());
    c.on("error", () => resolve());
  });
  await settle();
  assert.equal(got.length, 1, "a forged line is refused");

  // From a shell: a regular file or /dev/null on stdin is refused (a redirect from a tool shell).
  const jsonFile = path.join(dir, "ev.json");
  fs.writeFileSync(jsonFile, JSON.stringify(ev));
  const viaShell = (cmd: string) => new Promise<void>((resolve) => {
    const ch = spawn("/bin/sh", ["-c", cmd], { stdio: ["ignore", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "", HOME: root } });
    ch.on("close", () => resolve());
  });
  const bad = srv.stats.badPeer;
  await viaShell(`exec '${process.execPath}' '${copy}' '${sock}' codex < '${jsonFile}'`);
  await settle();
  assert.equal(got.length, 1, "a file on stdin is refused");
  assert.equal(srv.stats.badPeer - bad, 1);

  // A wrong provider word in argv: the hook itself sends nothing for it.
  await runHook(copy, sock, "claude", ev);
  // A tampered copy no longer has the pinned hash.
  fs.appendFileSync(copy, "\n// tampered\n");
  await runHook(copy, sock, "codex", ev);
  await settle();
  assert.equal(got.length, 1, "a copy with another hash is refused");
});

// ---------- install on temp homes ----------

test("installAgentHooks codex: only Pajama's handlers in $CODEX_HOME/hooks.json, backup, idempotent, conflict refuses, uninstall restores", () => {
  const home = fs.mkdtempSync(path.join(root, "ci-"));
  const file = I.hooksFileFor("codex", null, home);
  assert.equal(file, path.join(home, ".codex", "hooks.json"));
  fs.mkdirSync(path.dirname(file));
  const theirs = { description: "mine", hooks: { Stop: [{ matcher: "", hooks: [{ type: "command", command: "say done" }] }] } };
  fs.writeFileSync(file, JSON.stringify(theirs, null, 2) + "\n");
  const t = { node: process.execPath, script: path.join(home, ".pajama", "hooks", "agent-hook.mjs"), sock: path.join(home, ".pajama", "hooks", "hooks.sock") };
  const r = I.installAgentHooks("codex", file, t, { backup: true, now: new Date("2026-11-21T10:00:00Z") });
  assert.ok(r.changed && r.backup && fs.existsSync(r.backup));
  assert.deepEqual(r.added, ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "SessionEnd"]);
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(cfg.description, "mine");
  assert.deepEqual(cfg.hooks.Stop[0], theirs.hooks.Stop[0], "their hook untouched and first");
  const h = cfg.hooks.PermissionRequest[0].hooks[0];
  assert.equal(h.command, `exec '${process.execPath}' '${t.script}' '${t.sock}' codex`);
  assert.equal(h.async, true, "never waits, never decides a permission");
  assert.equal(cfg.hooks.SessionEnd[0].hooks[0].async, undefined);
  assert.equal(I.installAgentHooks("codex", file, t).changed, false, "idempotent");
  assert.deepEqual(I.agentHooksStatus("codex", file, t).installed.length, 7);
  assert.throws(() => I.installAgentHooks("codex", file, { ...t, sock: "/other/hooks.sock" }), (e) => code(e) === "E_HOOKS_CONFLICT");
  assert.throws(() => I.installAgentHooks("codex", file, { ...t, script: "/x y/agent-hook.mjs" }), (e) => code(e) === "E_UNSAFE_PATH");
  assert.throws(() => I.installAgentHooks("codex", file, { ...t, sock: "/x/'$(id)'.sock" }), (e) => code(e) === "E_UNSAFE_PATH");
  const u = I.uninstallAgentHooks("codex", file, { backup: true });
  assert.equal(u.removed, 7);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), theirs);
  // Bad JSON or a wrong hooks type is left untouched.
  fs.writeFileSync(file, "{oops");
  assert.throws(() => I.installAgentHooks("codex", file, t), (e) => code(e) === "E_SETTINGS");
  assert.equal(fs.readFileSync(file, "utf8"), "{oops");
});

test("installAgentHooks agy: one named hook \"pajama\" in ~/.gemini/config/hooks.json, other named hooks untouched", () => {
  const home = fs.mkdtempSync(path.join(root, "ai-"));
  const file = I.hooksFileFor("agy", null, home);
  assert.equal(file, path.join(home, ".gemini", "config", "hooks.json"));
  const t = { node: process.execPath, script: path.join(home, "p", "agent-hook.mjs"), sock: path.join(home, "p", "hooks.sock") };
  const r = I.installAgentHooks("agy", file, t, { backup: true });
  assert.ok(r.changed && !r.backup, "a new file needs no backup");
  let cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(cfg), ["pajama"]);
  assert.deepEqual(Object.keys(cfg.pajama), ["SessionStart", "PreInvocation", "PostToolUse", "Stop"]);
  assert.equal(cfg.pajama.PostToolUse[0].matcher, "*");
  assert.equal(cfg.pajama.Stop[0].command, `exec '${process.execPath}' '${t.script}' '${t.sock}' agy`);
  assert.equal(cfg.pajama.PreToolUse, undefined, "never a PreToolUse: it would have to answer a decision");
  cfg = { "lint-checker": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "./lint.sh" }] }] }, ...cfg };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  assert.equal(I.installAgentHooks("agy", file, t).changed, false);
  assert.deepEqual(I.agentHooksStatus("agy", file, t).installed, ["SessionStart", "PreInvocation", "PostToolUse", "Stop"]);
  assert.throws(() => I.installAgentHooks("agy", file, { ...t, sock: "/o/hooks.sock" }), (e) => code(e) === "E_HOOKS_CONFLICT");
  const u = I.uninstallAgentHooks("agy", file);
  assert.equal(u.removed, 4);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { "lint-checker": cfg["lint-checker"] });
  // A Pajama hook hidden under another name refuses.
  fs.writeFileSync(file, JSON.stringify({ sneaky: { Stop: [{ command: `exec '/n' '/x/agent-hook.mjs' '/s.sock' agy` }] } }));
  assert.throws(() => I.installAgentHooks("agy", file, t), (e) => code(e) === "E_HOOKS_CONFLICT");
});

test("CLI on a temp HOME: account add --provider codex, hooks install|status|uninstall --provider codex|agy", () => {
  const home = fs.mkdtempSync(path.join(root, "cli-"));
  const env = { ...process.env, HOME: home, PAJAMA_HOME: path.join(home, ".pajama") };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", CLI, ...args], { env, encoding: "utf8" });
  const add = run("account", "add", "cx", "--label", "Codex Work", "--provider", "codex");
  assert.equal(add.status, 0, add.stderr);
  const dir = fs.realpathSync(path.join(home, ".codex-accounts", "cx"));
  assert.match(add.stdout, new RegExp(`CODEX_HOME='${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' codex login`));
  assert.match(run("account", "list").stdout, /cx {2}codex {2}Codex Work/);
  const noAgy = run("account", "add", "g", "--provider", "agy");
  assert.equal(noAgy.status, 1);
  assert.match(noAgy.stderr, /E_NO_ACCOUNTS/);

  const i = run("hooks", "install", "--provider", "codex", "--account", "cx");
  assert.equal(i.status, 0, i.stderr);
  assert.match(i.stdout, /\/hooks/, "tells Lukáš to trust them with /hooks");
  const hooksFile = path.join(dir, "hooks.json");
  const cfg = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  const copy = path.join(home, ".pajama", "hooks", "agent-hook.mjs");
  assert.ok(cfg.hooks.Stop[0].hooks[0].command.includes(`'${copy}'`), "points at the PAJAMA_HOME copy");
  assert.equal(fs.readFileSync(copy, "utf8"), fs.readFileSync(I.AGENT_HOOK_SOURCE, "utf8"));
  assert.equal(fs.statSync(copy).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(path.join(home, ".codex", "hooks.json")), "--account picks that CODEX_HOME, main untouched");
  assert.match(run("hooks", "status", "--provider", "codex", "--account", "cx").stdout, /installed for SessionStart/);
  const wrong = run("hooks", "install", "--provider", "codex", "--account", "nope");
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /E_UNKNOWN_ACCOUNT/);

  const g = run("hooks", "install", "--provider", "agy");
  assert.equal(g.status, 0, g.stderr);
  assert.ok(fs.existsSync(path.join(home, ".gemini", "config", "hooks.json")));
  assert.match(run("hooks", "uninstall", "--provider", "agy").stdout, /Removed 4 Pajama hook/);
  assert.match(run("hooks", "uninstall", "--provider", "codex", "--account", "cx").stdout, /Removed 7 Pajama hook/);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooksFile, "utf8")), {});
  // The Gemini CLI has hooks since "Any terminal" (~/.gemini/settings.json), an unknown provider still has none.
  const gem = run("hooks", "install", "--provider", "gemini");
  assert.equal(gem.status, 0, gem.stderr);
  assert.ok(JSON.parse(fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8")).hooks.AfterAgent);
  const bad = run("hooks", "install", "--provider", "nope");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /E_UNKNOWN_PROVIDER/);
});
