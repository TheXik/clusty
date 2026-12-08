// `clusty setup`: terminal detection, mode defaults, flags, the hook plan, the LaunchAgent and systemd
// unit text, and a full `--yes --no-service --no-pair` run in a temp HOME and PAJAMA_HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { backendFor, defaultMode, detect, MODES, detectTerminal, hookPlan, modesFor, parseSetupArgs, renderBridgeUnit, renderLaunchAgent, renderTmuxUnit, type TerminalId } from "../src/setup.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLUSTY = path.join(HERE, "..", "bin", "clusty");

test("detectTerminal: each terminal by its own marker", () => {
  const cases: Array<[NodeJS.ProcessEnv, TerminalId]> = [
    [{ TERM_PROGRAM: "iTerm.app" }, "iterm2"],
    [{ ITERM_SESSION_ID: "w0t0p0:ABC" }, "iterm2"],
    [{ LC_TERMINAL: "iTerm2" }, "iterm2"],
    [{ __CFBundleIdentifier: "com.googlecode.iterm2" }, "iterm2"],
    [{ TERM_PROGRAM: "Apple_Terminal" }, "terminal-app"],
    [{ TERM_PROGRAM: "ghostty" }, "ghostty"],
    [{ GHOSTTY_RESOURCES_DIR: "/Applications/Ghostty.app/Contents/Resources/ghostty" }, "ghostty"],
    [{ TERM_PROGRAM: "WarpTerminal" }, "warp"],
    [{ KITTY_WINDOW_ID: "1" }, "kitty"],
    [{ TERM: "xterm-kitty" }, "kitty"],
    [{ WEZTERM_PANE: "0" }, "wezterm"],
    [{ TERM_PROGRAM: "WezTerm" }, "wezterm"],
    [{ ALACRITTY_SOCKET: "/tmp/a.sock" }, "alacritty"],
    [{ ALACRITTY_WINDOW_ID: "1" }, "alacritty"],
    [{ TERM_PROGRAM: "vscode" }, "vscode"],
    [{ VSCODE_INJECTION: "1" }, "vscode"],
    [{ TERM_PROGRAM: "vscode", CURSOR_TRACE_ID: "x" }, "cursor"],
    [{ TERM_PROGRAM: "vscode", VSCODE_GIT_ASKPASS_MAIN: "/Applications/Cursor.app/Contents/Resources/app/extensions/git/dist/askpass-main.js" }, "cursor"],
    [{ WT_SESSION: "5f0c..." }, "windows-terminal"],
    [{ KONSOLE_VERSION: "230804" }, "konsole"],
    [{ GNOME_TERMINAL_SCREEN: "/org/gnome/Terminal/screen/1" }, "gnome-terminal"],
    [{ __CFBundleIdentifier: "com.apple.Terminal" }, "terminal-app"],
    [{}, "unknown"],
  ];
  for (const [env, want] of cases) assert.equal(detectTerminal(env).id, want, JSON.stringify(env));
});

test("detectTerminal: TERM_PROGRAM wins over markers leaked from another terminal", () => {
  // VS Code started from an iTerm2 tab inherits ITERM_SESSION_ID, but its own terminal is VS Code.
  assert.equal(detectTerminal({ TERM_PROGRAM: "vscode", ITERM_SESSION_ID: "w0t0p0:X" }).id, "vscode");
  assert.equal(detectTerminal({ TERM_PROGRAM: "ghostty", __CFBundleIdentifier: "com.googlecode.iterm2" }).id, "ghostty");
});

test("detectTerminal: tmux is a layer, the outer terminal still shows through", () => {
  const t = detectTerminal({ TERM_PROGRAM: "tmux", TMUX: "/tmp/tmux-501/pajama,1234,0", GHOSTTY_RESOURCES_DIR: "/x" });
  assert.deepEqual(t, { id: "ghostty", tmux: true, tmuxSocket: "pajama" });
  const u = detectTerminal({ TMUX: "/private/tmp/tmux-501/default,99,1" });
  assert.deepEqual(u, { id: "unknown", tmux: true, tmuxSocket: "default" });
  assert.deepEqual(detectTerminal({ TERM_PROGRAM: "iTerm.app" }), { id: "iterm2", tmux: false, tmuxSocket: null });
});

test("detect: Linux with no display is headless, WSL never is, agents come from PATH", () => {
  const dir = fs.mkdtempSync("/tmp/pj-setup-bin-");
  try {
    for (const a of ["claude", "aider", "not-an-agent"]) { fs.writeFileSync(path.join(dir, a), "#!/bin/sh\n", { mode: 0o755 }); }
    fs.writeFileSync(path.join(dir, "codex"), "not executable", { mode: 0o644 });
    const lin = detect({ env: { PATH: dir, SHELL: "/usr/bin/fish" }, platform: "linux", procVersion: "Linux version 6.8.0-generic" });
    assert.equal(lin.os, "linux");
    assert.equal(lin.headless, true);
    assert.equal(lin.shell, "fish");
    assert.deepEqual(lin.agents, ["claude", "aider"]);
    assert.equal(lin.tmuxInstalled, false);
    assert.equal(detect({ env: { PATH: dir, DISPLAY: ":0" }, platform: "linux", procVersion: "Linux" }).headless, false);
    const wsl = detect({ env: { PATH: dir }, platform: "linux", procVersion: "Linux version 5.15.153.1-microsoft-standard-WSL2" });
    assert.equal(wsl.os, "wsl");
    assert.equal(wsl.headless, false);
    assert.equal(detect({ env: { PATH: dir }, platform: "darwin" }).os, "mac");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("defaultMode: iTerm2 inside iTerm2 on macOS, tmux on headless Linux, else any terminal", () => {
  const t = (id: TerminalId, tmuxSocket: string | null = null) => ({ id, tmux: !!tmuxSocket, tmuxSocket });
  assert.equal(defaultMode({ os: "mac", terminal: t("iterm2"), headless: false }), "iterm2");
  assert.equal(defaultMode({ os: "mac", terminal: t("iterm2", "default"), headless: false }), "iterm2");
  for (const id of ["ghostty", "terminal-app", "warp", "kitty", "wezterm", "alacritty", "vscode", "cursor", "unknown"] as TerminalId[]) {
    assert.equal(defaultMode({ os: "mac", terminal: t(id), headless: false }), "any", id);
  }
  assert.equal(defaultMode({ os: "linux", terminal: t("unknown"), headless: true }), "tmux");
  assert.equal(defaultMode({ os: "linux", terminal: t("gnome-terminal"), headless: false }), "any");
  assert.equal(defaultMode({ os: "linux", terminal: t("konsole", "pajama"), headless: false }), "tmux");
  assert.equal(defaultMode({ os: "wsl", terminal: t("windows-terminal"), headless: false }), "any");
  // iTerm2 env leaking into Linux (ssh from an iTerm2 tab) never picks the macOS-only mode.
  assert.equal(defaultMode({ os: "linux", terminal: t("iterm2"), headless: true }), "tmux");
  assert.deepEqual(modesFor("mac"), ["any", "iterm2", "tmux"]);
  assert.deepEqual(modesFor("linux"), ["any", "tmux"]);
  assert.deepEqual(modesFor("wsl"), ["any", "tmux"]);
});

test("parseSetupArgs: flags, defaults and errors", () => {
  assert.deepEqual(parseSetupArgs([]), { yes: false, mode: null, pair: true, service: true });
  assert.deepEqual(parseSetupArgs(["--yes", "--mode", "tmux", "--no-pair", "--no-service"]), { yes: true, mode: "tmux", pair: false, service: false });
  assert.equal(parseSetupArgs(["--mode=iterm2"]).mode, "iterm2");
  assert.equal(parseSetupArgs(["-y"]).yes, true);
  assert.throws(() => parseSetupArgs(["--mode", "screen"]), /any, iterm2 or tmux/);
  assert.throws(() => parseSetupArgs(["--mode"]), /any, iterm2 or tmux/);
  assert.throws(() => parseSetupArgs(["--force"]), /unknown argument --force/);
});

test("hookPlan: one installer per agent CLI that has hooks", () => {
  const plan = Object.fromEntries(hookPlan(["claude", "codex", "gemini", "agy", "cursor-agent", "aider", "opencode", "amp"]).map((p) => [p.agent, p.args]));
  assert.deepEqual(plan, {
    claude: ["install"],
    codex: ["install", "--provider", "codex"],
    gemini: ["install", "--provider", "gemini"],
    agy: ["install", "--provider", "agy"],
    "cursor-agent": null,
    aider: "copy",
    opencode: ["install", "--provider", "opencode"],
    amp: null,
  });
});

test("renderLaunchAgent: the plist `clusty install` always wrote, PAJAMA_HOME only when set", () => {
  const p = renderLaunchAgent({ argv: ["/opt/node/bin/node", "/r/bridge/src/cli.ts", "serve"], workDir: "/r/bridge", logs: "/h/.pajama/logs" });
  assert.match(p, /<key>Label<\/key><string>com\.lukashellesch\.pajama<\/string>/);
  assert.match(p, /<string>\/opt\/node\/bin\/node<\/string>\n    <string>\/r\/bridge\/src\/cli\.ts<\/string>\n    <string>serve<\/string>/);
  assert.match(p, /<dict><key>PATH<\/key><string>\/opt\/node\/bin:\/opt\/homebrew\/bin:/);
  assert.doesNotMatch(p, /PAJAMA_HOME/);
  assert.match(p, /<key>StandardErrorPath<\/key><string>\/h\/\.pajama\/logs\/launchd\.err\.log<\/string>/);
  const q = renderLaunchAgent({ argv: ["/bin/clusty", "serve"], workDir: "/h", logs: "/l", pajamaHome: "/tmp/a&b" });
  assert.match(q, /<key>PAJAMA_HOME<\/key><string>\/tmp\/a&amp;b<\/string>/);
});

test("systemd units: ExecStart quoted, PAJAMA_HOME only when set, tmux from this system", () => {
  const u = renderBridgeUnit({ argv: ["/usr/bin/node", "--disable-sigusr1", "/home/me/my code/bridge/src/cli.ts"] });
  assert.match(u, /^ExecStart=\/usr\/bin\/node --disable-sigusr1 "\/home\/me\/my code\/bridge\/src\/cli\.ts" serve$/m);
  assert.match(u, /^Wants=clusty-tmux\.service$/m);
  assert.doesNotMatch(u, /PAJAMA_HOME/);
  assert.match(renderBridgeUnit({ argv: ["/home/me/.local/bin/clusty"], pajamaHome: "/home/me/.pj" }), /^Environment=PAJAMA_HOME=\/home\/me\/\.pj$/m);
  const t = renderTmuxUnit({ tmux: "/usr/local/bin/tmux", argv: ["/home/me/.local/bin/clusty"] });
  assert.match(t, /^ConditionPathExists=\/usr\/local\/bin\/tmux$/m);
  // Clusty's own tmux config and socket through the CLI, never tmux on ~/.tmux.conf.
  assert.match(t, /^ExecStart=\/home\/me\/\.local\/bin\/clusty tmux-server$/m);
  assert.doesNotMatch(t, /PAJAMA_HOME/);
  assert.match(renderTmuxUnit({ tmux: "/usr/bin/tmux", argv: ["/usr/bin/clusty"], pajamaHome: "/home/me/.pj" }), /^Environment=PAJAMA_HOME=\/home\/me\/\.pj$/m);
});

test("clusty setup --yes --no-service --no-pair: writes shims and hooks once, then changes nothing", () => {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-setup-"));
  try {
    const home = path.join(root, "home");
    const ph = path.join(root, "ph");
    const bin = path.join(root, "bin");
    fs.mkdirSync(home);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(home, ".bashrc"), "alias ll='ls -l'\n");
    for (const a of ["claude", "aider", "amp"]) fs.writeFileSync(path.join(bin, a), "#!/bin/sh\n", { mode: 0o755 });
    // DISPLAY: on Linux a desktop, so the default is "Any terminal" there too (headless picks tmux).
    const env = { HOME: home, PAJAMA_HOME: ph, SHELL: "/bin/bash", TERM_PROGRAM: "ghostty", DISPLAY: ":0", PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
    const run = () => spawnSync(CLUSTY, ["setup", "--yes", "--no-service", "--no-pair"], { env, encoding: "utf8", timeout: 60_000 });

    const a = run();
    assert.equal(a.status, 0, a.stderr + a.stdout);
    assert.match(a.stdout, /Ghostty, login shell bash/);
    assert.match(a.stdout, /Any terminal.*\(recommended\)/);
    assert.match(a.stdout, new RegExp(`bash: wrote the clusty block to ${home}/\\.bashrc, backup at ${home}/\\.bashrc\\.clusty-backup-`));
    assert.match(a.stdout, /Added Pajama hooks \(.*\) to .*\/home\/\.claude\/settings\.json/);
    assert.match(a.stdout, /aider: hook copy at .*\/ph\/hooks\/agent-hook\.mjs/);
    assert.match(a.stdout, /amp: status comes from the terminal bell/);
    assert.match(a.stdout, /exec bash\s+load the shims/);
    const rc = fs.readFileSync(path.join(home, ".bashrc"), "utf8");
    assert.ok(rc.startsWith("alias ll='ls -l'\n"));
    assert.match(rc, /# >>> clusty shims >>>/);
    const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    assert.ok(settings.hooks.SessionStart);
    // Only the login shell, nothing for zsh or fish, no LaunchAgent, no systemd unit.
    assert.equal(fs.existsSync(path.join(home, ".zshrc")), false);
    assert.equal(fs.existsSync(path.join(home, ".config", "fish")), false);
    assert.equal(fs.existsSync(path.join(home, "Library")), false);
    assert.equal(fs.existsSync(path.join(home, ".config", "systemd")), false);

    const files = () => fs.readdirSync(home, { recursive: true }).map(String).sort();
    const before = files();
    const b = run();
    assert.equal(b.status, 0, b.stderr + b.stdout);
    assert.match(b.stdout, /\.bashrc already has the current clusty block, nothing changed/);
    assert.match(b.stdout, /settings\.json already has the Pajama hooks, nothing changed/);
    assert.doesNotMatch(b.stdout, /exec bash/);
    assert.deepEqual(files(), before, "a second run writes no new file and no new backup");
    assert.equal(fs.readFileSync(path.join(home, ".bashrc"), "utf8"), rc);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("clusty setup --mode sets the bridge backend through clusty config, once", () => {
  assert.deepEqual(MODES.map(backendFor), ["auto", "iterm2", "tmux"]);
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/pj-setup-mode-"));
  try {
    const home = path.join(root, "home");
    const ph = path.join(root, "ph");
    fs.mkdirSync(home);
    fs.mkdirSync(ph);
    fs.writeFileSync(path.join(ph, "config.json"), JSON.stringify({ userName: "Kim" }));
    const env = { HOME: home, PAJAMA_HOME: ph, SHELL: "/bin/sh", DISPLAY: ":0", PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
    const run = (mode: string) => spawnSync(CLUSTY, ["setup", "--yes", "--mode", mode, "--no-service", "--no-pair"], { env, encoding: "utf8", timeout: 60_000 });
    const cfg = () => JSON.parse(fs.readFileSync(path.join(ph, "config.json"), "utf8"));

    const a = run("tmux");
    assert.equal(a.status, 0, a.stderr + a.stdout);
    assert.match(a.stdout, /backend: tmux, saved in .*config\.json/);
    assert.deepEqual(cfg(), { userName: "Kim", backend: "tmux" });
    assert.match(a.stdout, /tmux -L \S+ attach\s+work here/);
    const b = run("tmux");
    assert.match(b.stdout, /backend is already tmux in .*config\.json, nothing changed/);
    const c = run("any");
    assert.match(c.stdout, /backend: \S+ \(auto\), saved in/);
    assert.deepEqual(cfg(), { userName: "Kim" });
    assert.match(run("any").stdout, /backend is already the default in .*, nothing changed/);
    // A shell without shims gets the `clusty run` hint instead of a broken rc edit.
    assert.match(c.stdout, /login shell is sh\. Shims exist for zsh, bash and fish only/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("clusty setup --mode iterm2 on Linux is refused", { skip: process.platform === "darwin" }, () => {
  const r = spawnSync(CLUSTY, ["setup", "--yes", "--mode", "iterm2", "--no-service", "--no-pair"], { env: { ...process.env, HOME: "/nonexistent", PAJAMA_HOME: "/nonexistent/ph" }, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /--mode iterm2 needs macOS/);
});
