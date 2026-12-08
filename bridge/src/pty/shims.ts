// `clusty shims install|uninstall|status`: shell functions that start the agent CLIs through
// `clusty run`, so a session in any terminal shows on the phone. One marker block per rc file
// (zsh, bash, fish), a backup before every change, idempotent (an identical block changes
// nothing), only the block is ever touched. PowerShell (Windows, later): the profile block is
// generated as a file only, nothing runs and no profile is edited.
//
// A shim never stands in the way: it calls the real binary (`command <name>`) when
//   - CLUSTY_NO_WRAP is set (opt out for one command or a whole shell),
//   - CLUSTY_SESSION_ID is set (already inside a holder: never wrap twice),
//   - stdin or stdout is not a terminal (`claude -p ... | jq`, scripts),
//   - ITERM_SESSION_ID is set and the bridge reads iTerm2 natively (backend iterm2: a wrapper would
//     list it twice, CLUSTY_WRAP_ITERM=1 wraps anyway). In tmux or pty mode the bridge does not
//     read iTerm2, so the block is rendered without that check and iTerm2 tabs are wrapped too,
//   - the bridge's own tmux runs it (TMUX on the bridge's socket, config.json tmuxSocket, "pajama"
//     by default),
//   - the clusty launcher is gone (bridge stack not installed or moved).
// `clusty run` itself falls back to running the agent directly when its PTY layer cannot start.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readUserConfig, tmuxSocketName } from "../config.ts";

export const SHIM_AGENTS = ["claude", "codex", "gemini", "agy", "cursor-agent", "aider", "opencode", "amp"] as const;
export type ShellKind = "zsh" | "bash" | "fish";
export const SHELLS: readonly ShellKind[] = ["zsh", "bash", "fish"];

export const BEGIN = "# >>> clusty shims >>>";
export const END = "# <<< clusty shims <<<";

/** POSIX single-quoted word. */
export function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** fish single-quoted word (backslash and quote escaped). */
function fq(s: string): string {
  return `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

export function rcFileFor(shell: ShellKind, home: string, env: NodeJS.ProcessEnv = process.env): string {
  if (shell === "zsh") return path.join(env.ZDOTDIR && path.isAbsolute(env.ZDOTDIR) ? env.ZDOTDIR : home, ".zshrc");
  if (shell === "bash") return path.join(home, ".bashrc");
  return path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config"), "fish", "config.fish");
}

/**
 * False only when the backend is set to tmux or pty (PAJAMA_BACKEND or config.json): the bridge
 * then does not read iTerm2, so agents in iTerm2 tabs must be wrapped to show up. Elsewhere iTerm2
 * does not exist (Linux) and the check in the block never matters.
 */
export function itermReadNatively(env: NodeJS.ProcessEnv = process.env): boolean {
  const b = env.PAJAMA_BACKEND || readUserConfig().backend;
  return b !== "tmux" && b !== "pty";
}

/**
 * The block for one shell, markers included, ending with a newline. `tmuxSocket`: the bridge's tmux
 * -L name. `itermNative`: the bridge reads iTerm2 itself, so the shims step aside in iTerm2 tabs.
 */
export function renderBlock(shell: ShellKind, clusty: string, tmuxSocket = "pajama", itermNative = true): string {
  if (!path.isAbsolute(clusty) || /[\u0000-\u001f\u007f]/.test(clusty)) throw new Error("the clusty launcher must be an absolute path");
  // Goes into a shell pattern unquoted: only names tmux itself would take from the bridge.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(tmuxSocket)) throw new Error("bad tmux socket name");
  const head = [BEGIN, "# Managed by `clusty shims`. Starts agent CLIs through Clusty so the phone sees them in any terminal.", "# Opt out: CLUSTY_NO_WRAP=1. Remove: clusty shims uninstall."];
  if (shell === "fish") {
    const iterm = itermNative ? ` and begin; test -z "$ITERM_SESSION_ID"; or test -n "$CLUSTY_WRAP_ITERM"; end;` : "";
    return [
      ...head,
      "function __clusty_run",
      `    if test -z "$CLUSTY_NO_WRAP"; and test -z "$CLUSTY_SESSION_ID"; and isatty stdin; and isatty stdout;${iterm} and not string match -q '*/${tmuxSocket},*' -- "$TMUX"; and test -x ${fq(clusty)}`,
      `        ${fq(clusty)} run -- $argv`,
      "    else",
      "        command $argv",
      "    end",
      "end",
      ...SHIM_AGENTS.map((a) => `function ${a}; __clusty_run ${a} $argv; end`),
      END,
      "",
    ].join("\n");
  }
  const iterm = itermNative ? ` && { [ -z "\${ITERM_SESSION_ID:-}" ] || [ -n "\${CLUSTY_WRAP_ITERM:-}" ]; }` : "";
  return [
    ...head,
    "__clusty_run() {",
    `  if [ -z "\${CLUSTY_NO_WRAP:-}" ] && [ -z "\${CLUSTY_SESSION_ID:-}" ] && [ -t 0 ] && [ -t 1 ]${iterm} && [ -x ${sq(clusty)} ]; then`,
    `    case "\${TMUX:-}" in */${tmuxSocket},*) command "$@"; return ;; esac`,
    `    ${sq(clusty)} run -- "$@"`,
    "  else",
    `    command "$@"`,
    "  fi",
    "}",
    ...SHIM_AGENTS.map((a) => `${a}() { __clusty_run ${a} "$@"; }`),
    END,
    "",
  ].join("\n");
}

/** The PowerShell profile block (generated only, for the Windows holder that comes later). */
export function renderPowerShell(clustyCmd: string): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return [
    BEGIN,
    "# Managed by `clusty shims`. Paste into $PROFILE once the Windows holder (ConPTY) ships.",
    "function __ClustyRun {",
    "  param([string]$Name, [object[]]$Rest)",
    `  if (-not $env:CLUSTY_NO_WRAP -and -not $env:CLUSTY_SESSION_ID -and -not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected -and (Test-Path ${q(clustyCmd)})) {`,
    `    & ${q(clustyCmd)} run -- $Name @Rest`,
    "  } else {",
    "    $cmd = Get-Command $Name -CommandType Application, ExternalScript -ErrorAction Stop | Select-Object -First 1",
    "    & $cmd.Source @Rest",
    "  }",
    "}",
    ...SHIM_AGENTS.map((a) => `function ${a} { __ClustyRun '${a}' $args }`),
    END,
    "",
  ].join("\r\n");
}

/** The text with the block removed (and the blank line it added), or null when it has none. */
export function stripBlock(text: string): string | null {
  const b = text.indexOf(BEGIN);
  if (b < 0) return null;
  const e = text.indexOf(END, b);
  if (e < 0) throw new Error("the clusty block has no end marker, left untouched");
  let after = e + END.length;
  if (text[after] === "\n") after++;
  let before = b;
  if (before >= 2 && text.slice(before - 2, before) === "\n\n") before--;
  return text.slice(0, before) + text.slice(after);
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
}

export interface ShimResult { shell: ShellKind; file: string; changed: boolean; backup?: string; skipped?: string }

/** Writes `text` atomically in place of `file` (its target when it is a symlink), keeping its mode. */
function writeKeepingMode(file: string, text: string, existed: boolean): void {
  const mode = existed ? fs.statSync(file).mode & 0o777 : 0o644;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.clusty-${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

function target(file: string): string {
  try { return fs.realpathSync.native(file); } catch { return file; }
}

function backupOf(file: string, now: Date): string {
  const b = `${file}.clusty-backup-${stamp(now)}`;
  try { fs.copyFileSync(file, b, fs.constants.COPYFILE_EXCL); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new Error(`backup of ${file} failed, nothing changed`);
  }
  return b;
}

export interface ShimOptions {
  /** The home folder whose rc files are edited. Required: callers pass it on purpose. */
  home: string;
  clusty: string;
  shells?: readonly ShellKind[];
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** The bridge's tmux socket name. Default: config.ts tmuxSocketName() (PAJAMA_TMUX_SOCKET, config.json, "pajama"). */
  tmuxSocket?: string;
  /** The bridge reads iTerm2 natively (the shims step aside there). Default: itermReadNatively(). */
  itermNative?: boolean;
}

/**
 * Which shells get the block: the ones asked for, else every shell whose rc file exists plus the
 * login shell ($SHELL) even when its rc file does not exist yet.
 */
export function pickShells(o: ShimOptions): ShellKind[] {
  if (o.shells?.length) return [...o.shells];
  const env = o.env ?? process.env;
  const login = path.basename(env.SHELL ?? "");
  return SHELLS.filter((s) => s === login || fs.existsSync(rcFileFor(s, o.home, env)));
}

export function installShims(o: ShimOptions): ShimResult[] {
  const now = o.now ?? new Date();
  const socket = o.tmuxSocket ?? tmuxSocketName();
  const native = o.itermNative ?? itermReadNatively();
  return pickShells(o).map((shell) => {
    const file = target(rcFileFor(shell, o.home, o.env ?? process.env));
    const block = renderBlock(shell, o.clusty, socket, native);
    let text = "";
    let existed = true;
    try { text = fs.readFileSync(file, "utf8"); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { shell, file, changed: false, skipped: "unreadable" };
      existed = false;
    }
    const without = stripBlock(text);
    const base = without ?? text;
    if (without !== null && text.includes(block)) return { shell, file, changed: false };
    const next = base + (base && !base.endsWith("\n") ? "\n" : "") + (base ? "\n" : "") + block;
    const backup = existed ? backupOf(file, now) : undefined;
    writeKeepingMode(file, next, existed);
    return { shell, file, changed: true, ...(backup ? { backup } : {}) };
  });
}

export function uninstallShims(o: Omit<ShimOptions, "clusty">): ShimResult[] {
  const now = o.now ?? new Date();
  const shells = o.shells?.length ? o.shells : SHELLS;
  return shells.map((shell) => {
    const file = target(rcFileFor(shell, o.home, o.env ?? process.env));
    let text: string;
    try { text = fs.readFileSync(file, "utf8"); } catch { return { shell, file, changed: false }; }
    const without = stripBlock(text);
    if (without === null) return { shell, file, changed: false };
    const backup = backupOf(file, now);
    writeKeepingMode(file, without, true);
    return { shell, file, changed: true, backup };
  });
}

export function shimsStatus(o: ShimOptions): Array<{ shell: ShellKind; file: string; state: "current" | "outdated" | "absent" }> {
  const socket = o.tmuxSocket ?? tmuxSocketName();
  const native = o.itermNative ?? itermReadNatively();
  return SHELLS.map((shell) => {
    const file = target(rcFileFor(shell, o.home, o.env ?? process.env));
    let text = "";
    try { text = fs.readFileSync(file, "utf8"); } catch { return { shell, file, state: "absent" as const }; }
    if (!text.includes(BEGIN)) return { shell, file, state: "absent" as const };
    return { shell, file, state: text.includes(renderBlock(shell, o.clusty, socket, native)) ? "current" as const : "outdated" as const };
  });
}

/** Writes the PowerShell block to <pajamaHome>/shims/clusty-profile.ps1 (0600) and returns its path. */
export function writePowerShellBlock(pajamaHome: string, clustyCmd: string): string {
  const dir = path.join(pajamaHome, "shims");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "clusty-profile.ps1");
  fs.writeFileSync(file, renderPowerShell(clustyCmd), { mode: 0o600 });
  return file;
}

/** Default home for the CLI (the real one). Tests always pass their own. */
export const userHome = (): string => os.homedir();
