// `clusty setup [--yes] [--mode any|iterm2|tmux] [--no-pair] [--no-service]`: one command from a fresh
// install to a paired phone. It detects the system, the terminal, the login shell and the agent CLIs,
// picks a mode with a recommended default, then installs the shims and hooks, starts the bridge at
// login, waits for it and runs the pairing flow of `clusty pair` inline.
//
// Idempotent: every step checks first and says "already ..." when nothing needs to change. Every
// change names the file it touched. The shims and hooks keep their own backup behavior, because
// setup calls the same installers as `clusty shims install` and `clusty hooks install`.
//
// The pure parts (detection, mode defaults, the LaunchAgent and systemd unit text) are exported for
// the tests and for `clusty install`. The side effects that live in cli.ts (pairing, hooks) come in
// through SetupDeps, so nothing is duplicated and cli.ts stays the only owner of the pairing flow.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { detectPlatform, type AwayPlatform } from "./away.ts";
import { configCmd } from "./backendcmd.ts";
import { loadConfig, paths, readUserConfig, tmuxSocketName } from "./config.ts";
import { AGENT_HOOK_SOURCE, agentHookScript } from "./hooks/agent-install.ts";
import { installHookCopy } from "./hooks/install.ts";
import { LABEL, runningBridge } from "./kill.ts";
import { CLUSTY_BIN } from "./pty/launcher.ts";
import { installShims, SHELLS, SHIM_AGENTS, type ShellKind } from "./pty/shims.ts";
import { selfArgv, WORK_DIR } from "./runtime.ts";

export type Mode = "any" | "iterm2" | "tmux";
export const MODES: readonly Mode[] = ["any", "iterm2", "tmux"];

export type TerminalId =
  | "iterm2" | "terminal-app" | "ghostty" | "warp" | "kitty" | "wezterm" | "alacritty" | "vscode" | "cursor"
  | "windows-terminal" | "gnome-terminal" | "konsole" | "unknown";

export const TERMINAL_NAMES: Record<TerminalId, string> = {
  "iterm2": "iTerm2", "terminal-app": "Terminal.app", "ghostty": "Ghostty", "warp": "Warp", "kitty": "Kitty",
  "wezterm": "WezTerm", "alacritty": "Alacritty", "vscode": "VS Code", "cursor": "Cursor",
  "windows-terminal": "Windows Terminal", "gnome-terminal": "GNOME Terminal", "konsole": "Konsole", "unknown": "an unknown terminal",
};

export interface TerminalInfo {
  id: TerminalId;
  /** Running inside tmux (any server). */
  tmux: boolean;
  /** The tmux server's socket name ("pajama" = Clusty's own), null outside tmux. */
  tmuxSocket: string | null;
}

/** macOS bundle ids, the fallback when TERM_PROGRAM says nothing (inside tmux, or a terminal that sets none). */
const BUNDLES: Record<string, TerminalId> = {
  "com.googlecode.iterm2": "iterm2",
  "com.apple.Terminal": "terminal-app",
  "com.mitchellh.ghostty": "ghostty",
  "dev.warp.Warp-Stable": "warp",
  "net.kovidgoyal.kitty": "kitty",
  "com.github.wez.wezterm": "wezterm",
  "org.alacritty": "alacritty",
  "com.microsoft.VSCode": "vscode",
};

function isCursor(env: NodeJS.ProcessEnv): boolean {
  return !!env.CURSOR_TRACE_ID || (env.__CFBundleIdentifier ?? "").startsWith("com.todesktop.") || /cursor/i.test(env.VSCODE_GIT_ASKPASS_MAIN ?? "");
}

/**
 * Which terminal this shell runs in, from the environment only. TERM_PROGRAM wins because each
 * terminal sets it itself (inherited markers can leak from the terminal a GUI app was started from).
 * Inside tmux TERM_PROGRAM is "tmux", so the markers the outer terminal left behind decide.
 */
export function detectTerminal(env: NodeJS.ProcessEnv = process.env): TerminalInfo {
  const tmux = !!env.TMUX;
  const tmuxSocket = tmux ? path.basename(String(env.TMUX).split(",")[0] ?? "") || null : null;
  const out = (id: TerminalId): TerminalInfo => ({ id, tmux, tmuxSocket });
  const tp = env.TERM_PROGRAM ?? "";
  if (tp === "vscode") return out(isCursor(env) ? "cursor" : "vscode");
  const byProgram: Record<string, TerminalId> = { "iTerm.app": "iterm2", "Apple_Terminal": "terminal-app", "ghostty": "ghostty", "WarpTerminal": "warp", "WezTerm": "wezterm" };
  if (byProgram[tp]) return out(byProgram[tp]);
  if (env.ITERM_SESSION_ID || env.LC_TERMINAL === "iTerm2") return out("iterm2");
  if (env.GHOSTTY_RESOURCES_DIR) return out("ghostty");
  if (env.KITTY_WINDOW_ID || env.TERM === "xterm-kitty") return out("kitty");
  if (env.WEZTERM_PANE) return out("wezterm");
  if (env.ALACRITTY_SOCKET || env.ALACRITTY_LOG || env.ALACRITTY_WINDOW_ID) return out("alacritty");
  if (Object.keys(env).some((k) => k.startsWith("VSCODE_"))) return out(isCursor(env) ? "cursor" : "vscode");
  if (env.WT_SESSION) return out("windows-terminal");
  if (env.KONSOLE_VERSION) return out("konsole");
  if (env.GNOME_TERMINAL_SCREEN || env.GNOME_TERMINAL_SERVICE) return out("gnome-terminal");
  const bundle = env.__CFBundleIdentifier ?? "";
  if (BUNDLES[bundle]) return out(BUNDLES[bundle]);
  if (bundle.startsWith("com.todesktop.")) return out("cursor");
  return out("unknown");
}

export interface Detected {
  os: AwayPlatform;
  terminal: TerminalInfo;
  /** Linux with no display (a server, or an ssh login): nothing to see on the desktop. */
  headless: boolean;
  /** Basename of the login shell ("zsh"), "" when unknown. */
  shell: string;
  /** Agent CLIs found on PATH, in SHIM_AGENTS order. */
  agents: string[];
  tmuxInstalled: boolean;
}

/** The first executable file named `name` in PATH's folders, or null. */
export function which(name: string, pathEnv = process.env.PATH ?? ""): string | null {
  for (const d of pathEnv.split(path.delimiter)) {
    if (!d) continue;
    const p = path.join(d, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ }
  }
  return null;
}

export function detect(o: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; procVersion?: string } = {}): Detected {
  const env = o.env ?? process.env;
  const osKind = detectPlatform(o.platform ?? process.platform, o.procVersion);
  let shell = env.SHELL ?? "";
  if (!shell) { try { shell = os.userInfo().shell ?? ""; } catch { shell = ""; } }
  return {
    os: osKind,
    terminal: detectTerminal(env),
    headless: osKind === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY,
    shell: path.basename(shell),
    agents: SHIM_AGENTS.filter((a) => which(a, env.PATH ?? "")),
    tmuxInstalled: !!which("tmux", env.PATH ?? ""),
  };
}

/** iTerm2 when running inside it on macOS, tmux on headless Linux or inside Clusty's tmux there, else "Any terminal". */
export function defaultMode(d: Pick<Detected, "os" | "terminal" | "headless">): Mode {
  if (d.os === "mac" && d.terminal.id === "iterm2") return "iterm2";
  if (d.os === "linux" && (d.headless || d.terminal.tmuxSocket === "pajama")) return "tmux";
  return "any";
}

/** The modes this system can run. iTerm2 is macOS only. */
export function modesFor(osKind: AwayPlatform): Mode[] {
  return osKind === "mac" ? ["any", "iterm2", "tmux"] : ["any", "tmux"];
}

export const MODE_TEXT: Record<Mode, string> = {
  any: "Any terminal: agents you start in any terminal show up (shims plus Clusty's session holders)",
  iterm2: "iTerm2: every iTerm2 tab and tab group, read natively through iTerm2's Python API",
  tmux: "tmux: Clusty's own tmux server, with real groups on the computer too",
};

export interface SetupOpts { yes: boolean; mode: Mode | null; pair: boolean; service: boolean }

export function parseSetupArgs(args: string[]): SetupOpts {
  const o: SetupOpts = { yes: false, mode: null, pair: true, service: true };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--yes" || a === "-y") o.yes = true;
    else if (a === "--no-pair") o.pair = false;
    else if (a === "--no-service") o.service = false;
    else if (a === "--mode" || a.startsWith("--mode=")) {
      const v = a === "--mode" ? args[++i] : a.slice(7);
      if (!MODES.includes(v as Mode)) throw new Error("--mode takes any, iterm2 or tmux");
      o.mode = v as Mode;
    } else throw new Error(`unknown argument ${a}. usage: clusty setup [--yes] [--mode any|iterm2|tmux] [--no-pair] [--no-service]`);
  }
  return o;
}

/** What `clusty hooks install` gets run with for each detected agent CLI, or "copy" for the shared hook copy only. */
export function hookPlan(agents: string[]): Array<{ agent: string; args: string[] | "copy" | null; note?: string }> {
  return agents.map((agent) => {
    if (agent === "claude") return { agent, args: ["install"] };
    if (agent === "codex" || agent === "gemini" || agent === "agy" || agent === "opencode") return { agent, args: ["install", "--provider", agent] };
    if (agent === "aider") return { agent, args: "copy", note: "aider gets its hook from `clusty run`, which needs the shared hook copy" };
    return { agent, args: null, note: agent === "amp" ? "status comes from the terminal bell, no hook needed" : "status comes from the screen, no hook needed" };
  });
}

// ---------------------------------------------------------------------------------------------
// Start at login: the LaunchAgent (macOS) and the systemd user units (Linux). `clusty install`
// writes the same plist.

export function launchAgentPath(home = os.homedir()): string {
  return path.join(home, "Library/LaunchAgents", `${LABEL}.plist`);
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The LaunchAgent that runs `clusty serve`. PAJAMA_HOME goes in only when set (a second install). */
export function renderLaunchAgent(o: { argv: string[]; workDir: string; logs: string; pajamaHome?: string }): string {
  const node = o.argv[0]!;
  const pathEnv = [path.dirname(node), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
  const env = `<key>PATH</key><string>${xml(pathEnv)}</string>${o.pajamaHome ? `<key>PAJAMA_HOME</key><string>${xml(o.pajamaHome)}</string>` : ""}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${o.argv.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(o.workDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>${env}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(path.join(o.logs, "launchd.out.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(path.join(o.logs, "launchd.err.log"))}</string>
</dict>
</plist>
`;
}

/** The plist for this install: node plus cli.ts in a checkout, the binary alone when compiled. */
export function currentLaunchAgent(): string {
  return renderLaunchAgent({ argv: [...selfArgv("cli"), "serve"], workDir: WORK_DIR, logs: paths.logs, pajamaHome: process.env.PAJAMA_HOME || undefined });
}

/** systemd quotes an argument with spaces in double quotes, backslash and quote escaped. */
function sdq(s: string): string {
  return /[\s"\\]/.test(s) ? `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : s;
}

/** clusty.service as packaging/linux/clusty.service.in, for installs that have none (a git checkout). */
export function renderBridgeUnit(o: { argv: string[]; pajamaHome?: string }): string {
  return `# Clusty bridge as a systemd user service, written by \`clusty setup\`.
[Unit]
Description=Clusty bridge
After=network-online.target clusty-tmux.service
Wants=clusty-tmux.service

[Service]
Type=simple
WorkingDirectory=%h
Environment=PATH=%h/.local/bin:${path.dirname(o.argv[0]!)}:/usr/local/bin:/usr/bin:/bin
${o.pajamaHome ? `Environment=${sdq(`PAJAMA_HOME=${o.pajamaHome}`)}\n` : ""}ExecStart=${[...o.argv, "serve"].map(sdq).join(" ")}
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=yes

[Install]
WantedBy=default.target
`;
}

/**
 * clusty-tmux.service as packaging/linux/clusty-tmux.service, with the tmux this system has. The
 * server starts through `clusty tmux-server`, so it gets Clusty's tmux config and socket, never ~/.tmux.conf.
 */
export function renderTmuxUnit(o: { tmux: string; argv: string[]; pajamaHome?: string }): string {
  return `# The bridge's tmux server (socket "pajama"), written by \`clusty setup\`. Attach with: tmux -L pajama attach
[Unit]
Description=Clusty tmux server (socket pajama)
ConditionPathExists=${o.tmux}

[Service]
Type=forking
Environment=PATH=%h/.local/bin:${path.dirname(o.argv[0]!)}:/usr/local/bin:/usr/bin:/bin
${o.pajamaHome ? `Environment=${sdq(`PAJAMA_HOME=${o.pajamaHome}`)}\n` : ""}ExecStart=${[...o.argv, "tmux-server"].map(sdq).join(" ")}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

// ---------------------------------------------------------------------------------------------
// The interactive flow.

export interface SetupDeps {
  /** `clusty pair` (relay QR, code check), from cli.ts. */
  pair: () => Promise<void>;
  /** `clusty hooks <args>`, from cli.ts. */
  hooks: (args: string[]) => void;
  /** True when a bridge looks up (pid file or hook socket). */
  bridgeUp: () => boolean;
  /** How many phones are paired now. */
  pairedCount: () => number;
}

const say = (s = "") => console.log(s);
const head = (n: number, total: number, title: string) => { say(); say(`[${n}/${total}] ${title}`); };
const interactive = () => !!process.stdin.isTTY && !!process.stdout.isTTY;

async function ask(question: string, def: string, yes: boolean): Promise<string> {
  if (yes || !interactive()) { say(`${question} ${def} (default)`); return def; }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(`${question} `)).trim() || def; } catch { return def; } finally { rl.close(); }
}

async function confirm(question: string, def: boolean, yes: boolean): Promise<boolean> {
  const a = await ask(`${question} ${def ? "[Y/n]" : "[y/N]"}`, def ? "y" : "n", yes);
  return /^y(es)?$/i.test(a);
}

function run(file: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(file, args, { encoding: "utf8", timeout: 15_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

function readText(file: string): string | null {
  try { return fs.readFileSync(file, "utf8"); } catch { return null; }
}

/** iTerm2's Python API: "on" when its socket exists, "enabled" when the pref is on but iTerm2 is not up, else "off". */
function itermApi(): "on" | "enabled" | "off" {
  try { if (fs.lstatSync(loadConfig().iterm2Socket).isSocket()) return "on"; } catch { /* not running or off */ }
  const r = run("/usr/bin/defaults", ["read", "com.googlecode.iterm2", "EnableAPIServer"]);
  return r.ok && r.out === "1" ? "enabled" : "off";
}

/** The config.json `backend` each mode wants. "any" keeps the system default (iTerm2 on macOS, tmux on Linux), the PTY source runs next to it. */
export function backendFor(mode: Mode): "iterm2" | "tmux" | "auto" {
  return mode === "any" ? "auto" : mode;
}

/**
 * Sets config.json `backend` for the mode through `clusty config backend` (backendcmd.ts), which
 * prints the file it wrote and how to restart the bridge. Already right = nothing written.
 */
function ensureBackend(mode: Mode): void {
  const want = backendFor(mode);
  const saved = readUserConfig().backend;
  const already = want === "auto" ? saved === undefined : saved === want;
  if (!already) { configCmd(["backend", want]); return; }
  say(`The bridge backend is already ${want === "auto" ? "the default" : want} in ${paths.config}, nothing changed.`);
  if (process.env.PAJAMA_BACKEND) say(`Note: PAJAMA_BACKEND=${process.env.PAJAMA_BACKEND} is set in this shell and wins over config.json.`);
}

async function modeStep(d: Detected, o: SetupOpts): Promise<Mode | null> {
  const allowed = modesFor(d.os);
  if (o.mode && !allowed.includes(o.mode)) { say(`--mode ${o.mode} needs macOS. On this system: ${allowed.join(" or ")}.`); return null; }
  const def = defaultMode(d);
  if (o.mode) { say(`Mode: ${o.mode} (from --mode${o.mode === def ? ", also the recommended one" : `, recommended here: ${def}`}).`); return o.mode; }
  allowed.forEach((m, i) => say(`  ${i + 1}. ${MODE_TEXT[m]}${m === def ? "  (recommended)" : ""}`));
  const a = await ask(`Pick 1-${allowed.length}, Enter for ${allowed.indexOf(def) + 1}:`, String(allowed.indexOf(def) + 1), o.yes);
  const picked = allowed[Number(a) - 1] ?? (allowed.includes(a as Mode) ? a as Mode : null);
  if (!picked) { say(`"${a}" is not one of the choices, using ${def}.`); return def; }
  return picked;
}

async function modeChecks(mode: Mode, d: Detected, o: SetupOpts): Promise<void> {
  if (mode === "iterm2") {
    let api = itermApi();
    if (api === "on") say("iTerm2's Python API is on and iTerm2 is running.");
    else if (api === "enabled") say("iTerm2's Python API is turned on. iTerm2 is not running right now, the bridge connects once it is.");
    else {
      say("iTerm2's Python API is off. Clusty reads your tabs through it:");
      say("  iTerm2 > Settings > General > Magic > tick \"Enable Python API\".");
      say("  The first time the bridge connects, macOS asks once to allow it.");
      if (interactive() && !o.yes) {
        await ask("Press Enter once it is on (or now, to do it later):", "", false);
        api = itermApi();
        say(api === "off" ? "Still off. Turn it on later, the bridge picks it up without a restart." : "iTerm2's Python API is on now.");
      }
    }
    ensureBackend(mode);
    return;
  }
  if (mode === "tmux") {
    if (!d.tmuxInstalled) say(`tmux is not installed. Install it first: ${d.os === "mac" ? "brew install tmux" : "sudo apt install tmux (or your package manager)"}.`);
    ensureBackend(mode);
    return;
  }
  ensureBackend(mode);
  const cfg = loadConfig();
  if (!cfg.ptySource) say(`${paths.config} turns the Clusty session holders off (ptySource: false). Remove that, or sessions from other terminals stay hidden.`);
  else say("Clusty's session holders are on: every agent started through the shims shows up in the app.");
}

function shimsStep(d: Detected, home: string): boolean {
  const shell = d.shell as ShellKind;
  if (!SHELLS.includes(shell)) {
    say(`Your login shell is ${d.shell || "unknown"}. Shims exist for zsh, bash and fish only.`);
    say("Start agents with `clusty run <agent>` instead, for example `clusty run claude`.");
    return false;
  }
  let changed = false;
  for (const r of installShims({ home, clusty: CLUSTY_BIN, shells: [shell] })) {
    if (r.skipped) say(`${r.shell}: skipped, ${r.file} is ${r.skipped}`);
    else if (r.changed) { changed = true; say(`${r.shell}: wrote the clusty block to ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}`); }
    else say(`${r.shell}: ${r.file} already has the current clusty block, nothing changed.`);
  }
  say("They wrap claude, codex, gemini, agy, cursor-agent, aider, opencode and amp. CLUSTY_NO_WRAP=1 skips them.");
  if (d.terminal.id === "iterm2") say("In iTerm2 the shims step aside (the bridge reads iTerm2 natively). They matter in every other terminal.");
  if (changed) say(`Open a new terminal tab (or run \`exec ${d.shell}\`) so this shell picks them up.`);
  return changed;
}

function hooksStep(d: Detected, deps: SetupDeps): void {
  if (!d.agents.length) { say("No agent CLI found on PATH. Install one, then run `clusty setup` again for its hooks."); return; }
  say(`Found: ${d.agents.join(", ")}.`);
  for (const p of hookPlan(d.agents)) {
    if (p.args === null) { say(`${p.agent}: ${p.note}.`); continue; }
    if (p.args === "copy") {
      const copy = installHookCopy(agentHookScript(), AGENT_HOOK_SOURCE);
      say(`${p.agent}: hook copy at ${copy.file}, ${p.note}.`);
      continue;
    }
    say(`${p.agent}:`);
    deps.hooks(p.args);
  }
}

async function macService(o: SetupOpts): Promise<boolean> {
  const file = launchAgentPath();
  const want = currentLaunchAgent();
  const have = readText(file);
  const uid = process.getuid?.() ?? 501;
  const target = `gui/${uid}/${LABEL}`;
  const printed = run("/bin/launchctl", ["print", target]);
  const loaded = printed.ok;
  const loadedFrom = /^\s*path = (.+)$/m.exec(printed.out)?.[1]?.trim();
  if (loaded && loadedFrom && loadedFrom !== file) {
    say(`A Clusty LaunchAgent from ${loadedFrom} is loaded already. Left it alone. \`clusty kill\` stops it.`);
    return true;
  }
  if (have === want && loaded) { say(`The LaunchAgent ${file} is current and loaded, nothing changed.`); return true; }
  const hand = runningBridge();
  if (hand && !loaded) {
    say(`A bridge you started by hand is running (pid ${hand}). Left the LaunchAgent alone so two bridges do not fight.`);
    say("Stop that bridge (Ctrl-C in its terminal), then run `clusty setup` again to start it at login.");
    return true;
  }
  if (!(await confirm(`Start the bridge now and at every login (LaunchAgent ${file})?`, true, o.yes))) {
    say("Skipped. Run `clusty serve` in a terminal you keep open instead.");
    return false;
  }
  if (have !== want) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(paths.logs, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, want, { mode: 0o644 });
    say(`${have === null ? "Wrote" : "Updated"} ${file}.`);
  }
  if (loaded) run("/bin/launchctl", ["bootout", target]); // reload the new plist
  run("/bin/launchctl", ["enable", target]); // `clusty kill` disables it
  const r = run("/bin/launchctl", ["bootstrap", `gui/${uid}`, file]);
  if (!r.ok) { say(`launchctl bootstrap failed: ${r.out.slice(0, 200)}`); say(`Try by hand: launchctl bootstrap gui/$(id -u) ${file}`); return false; }
  say("Loaded it: the bridge starts now and at every login. `clusty kill` stops and disables it.");
  return true;
}

function unitDirs(home: string): { user: string; all: string[] } {
  const user = path.join(process.env.XDG_CONFIG_HOME && path.isAbsolute(process.env.XDG_CONFIG_HOME) ? process.env.XDG_CONFIG_HOME : path.join(home, ".config"), "systemd", "user");
  return { user, all: [user, "/etc/systemd/user", "/usr/lib/systemd/user", "/lib/systemd/user"] };
}

async function linuxService(d: Detected, mode: Mode, o: SetupOpts, home: string): Promise<boolean> {
  const manual = () => {
    if (mode === "tmux") say("  tmux -L pajama new-session -d -s main");
    say("  clusty serve        (keep this terminal open)");
  };
  if (!run("systemctl", ["--user", "show-environment"]).ok) {
    if (d.os === "wsl") {
      say("systemd is not running in this WSL, so nothing can start the bridge at login. Start it by hand in a tab you keep open:");
      manual();
      say("To turn systemd on: add \"[boot]\" and \"systemd=true\" to /etc/wsl.conf, run `wsl --shutdown` in Windows, open Ubuntu again and run `clusty setup` again.");
    } else {
      say("No systemd user manager here, so nothing can start the bridge at login. Start it by hand in a terminal you keep open:");
      manual();
    }
    return false;
  }
  const dirs = unitDirs(home);
  const find = (name: string) => dirs.all.map((dir) => path.join(dir, name)).find((f) => fs.existsSync(f)) ?? null;
  const tmux = which("tmux");
  const units = ["clusty.service", ...(tmux ? ["clusty-tmux.service"] : [])];
  const missing = units.filter((u) => !find(u));
  const state = (verb: string) => units.every((u) => run("systemctl", ["--user", verb, "--quiet", u]).ok);
  if (!missing.length && state("is-enabled") && state("is-active")) {
    say(`${units.join(" and ")} ${units.length > 1 ? "are" : "is"} enabled and running, nothing changed.`);
  } else {
    const hand = runningBridge();
    if (hand) {
      say(`A bridge you started by hand is running (pid ${hand}). Left the service alone so two bridges do not fight.`);
      say("Stop that bridge, then run `clusty setup` again to start it at login.");
      return true;
    }
    if (!(await confirm(`Start the bridge now and at every login (systemctl --user enable --now ${units.join(" ")})?`, true, o.yes))) {
      say("Skipped. Start it by hand instead:");
      manual();
      return false;
    }
    for (const u of missing) {
      const file = path.join(dirs.user, u);
      fs.mkdirSync(dirs.user, { recursive: true });
      fs.writeFileSync(file, u === "clusty.service" ? renderBridgeUnit({ argv: selfArgv("cli"), pajamaHome: process.env.PAJAMA_HOME || undefined }) : renderTmuxUnit({ tmux: tmux!, argv: selfArgv("cli"), pajamaHome: process.env.PAJAMA_HOME || undefined }), { mode: 0o644 });
      say(`Wrote ${file}.`);
    }
    if (missing.length) run("systemctl", ["--user", "daemon-reload"]);
    const r = run("systemctl", ["--user", "enable", "--now", ...units]);
    if (!r.ok) { say(`systemctl failed: ${r.out.slice(0, 300)}`); return false; }
    say(`Enabled and started ${units.join(" and ")}.`);
  }
  const user = os.userInfo().username;
  const linger = run("loginctl", ["show-user", user, "-p", "Linger", "--value"]);
  if (linger.ok && linger.out === "no") say("To keep it running after you log out: loginctl enable-linger \"$USER\"");
  return true;
}

async function waitForBridge(deps: SetupDeps, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (deps.bridgeUp()) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return deps.bridgeUp();
}

async function pairStep(o: SetupOpts, deps: SetupDeps, serviceStarted: boolean): Promise<void> {
  const paired = deps.pairedCount();
  if (paired && !(await confirm(`${paired} phone(s) already paired. Pair another one?`, false, o.yes))) { say("Kept the paired phone(s), nothing changed."); return; }
  if (!interactive()) { say("Pairing needs this terminal to type the phone's code. Run `clusty pair` in a terminal."); return; }
  if (!deps.bridgeUp()) {
    if (serviceStarted) say("Waiting for the bridge to start...");
    else say("The bridge is not running. Start `clusty serve` in a second terminal and keep it open. Waiting up to 5 minutes (Ctrl-C stops)...");
    if (!(await waitForBridge(deps, serviceStarted ? 30_000 : 300_000))) {
      say("The bridge did not come up. Check `clusty doctor`, then run `clusty pair`.");
      return;
    }
    await new Promise((r) => setTimeout(r, 1500)); // let it open the relay connection
  }
  say("Get the Clusty app on your phone first: https://clusty.lukashellesch.com/install/");
  await deps.pair();
}

async function awayStep(o: SetupOpts): Promise<void> {
  say("`clusty away` keeps this computer awake while you are away, so your phone can still reach it (`--lid`: also with the lid closed, `clusty away off` ends it).");
  if (o.yes || !interactive()) return;
  if (!(await confirm("Turn it on now?", false, false))) return;
  const { awayCmd } = await import("./away.ts");
  try { await awayCmd([]); } catch (e) { say(`clusty away: ${(e as Error).message}`); }
}

function whatNow(mode: Mode, d: Detected, shimsChanged: boolean, serviceOk: boolean, paired: number): void {
  const line = (cmd: string, what: string) => say(`  ${cmd.padEnd(24)} ${what}`);
  if (mode === "any") {
    if (shimsChanged && d.shell) line(`exec ${d.shell}`, "load the shims in this tab (or open a new one)");
    line(d.agents[0] ?? "claude", "start an agent in any terminal, it shows up in the app");
    line("clusty run <command>", "show any other command in the app");
  } else if (mode === "iterm2") {
    say("  Every iTerm2 tab shows up in the app. Agents in other terminals do too, through the shims.");
  } else {
    line(`tmux -L ${tmuxSocketName()} attach`, "work here: your groups and windows, also on the phone");
  }
  if (!serviceOk) line("clusty serve", "keep the bridge running (or run `clusty setup` again)");
  line("clusty pair", paired ? "pair another phone" : "pair your phone (scan the QR with the Clusty app)");
  line("clusty doctor", "check everything, with a fix for each problem");
  line("clusty away", "keep the computer awake while you are away");
}

export async function setupCmd(args: string[], deps: SetupDeps): Promise<number> {
  const o = parseSetupArgs(args);
  const d = detect();
  if (d.os === "other") { say(`Clusty runs on macOS and Linux (on Windows inside WSL2), not on ${process.platform}.`); return 1; }
  const home = os.homedir();
  const osName = { mac: "macOS", linux: "Linux", wsl: "Linux in WSL2", other: process.platform }[d.os];
  say(`Clusty setup. ${osName}, ${TERMINAL_NAMES[d.terminal.id]}${d.terminal.tmux ? ` inside tmux${d.terminal.tmuxSocket === "pajama" ? " (Clusty's own)" : ""}` : ""}, login shell ${d.shell || "unknown"}${d.headless ? ", no display" : ""}.`);
  const total = 6;

  head(1, total, "Mode");
  const mode = await modeStep(d, o);
  if (!mode) return 2;
  await modeChecks(mode, d, o);

  head(2, total, "Shell shims");
  const shimsChanged = shimsStep(d, home);

  head(3, total, "Agent hooks");
  hooksStep(d, deps);

  head(4, total, "Start at login");
  let serviceOk = deps.bridgeUp();
  if (!o.service) say(serviceOk ? "Skipped (--no-service). A bridge is running." : "Skipped (--no-service). Start the bridge with `clusty serve`.");
  else if (d.os === "mac") serviceOk = await macService(o);
  else serviceOk = await linuxService(d, mode, o, home);

  head(5, total, "Pair your phone");
  if (!o.pair) say("Skipped (--no-pair). Run `clusty pair` when you are ready.");
  else await pairStep(o, deps, serviceOk && o.service);

  head(6, total, "Away mode");
  await awayStep(o);

  say();
  say("What now:");
  whatNow(mode, d, shimsChanged, serviceOk, deps.pairedCount());
  return 0;
}
