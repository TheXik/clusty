// Agent CLIs a terminal tab can run (ROUND8 section B). Claude Code is the original one, Codex CLI
// (ChatGPT login, one CODEX_HOME per account) and the Antigravity CLI `agy` (Google login, the
// subscription path) are new, the Gemini CLI is optional (API key only).
//
// Everything a provider needs lives here: the command the bridge types, the account env var, how a
// pane running it is verified (job name claim plus the real executable, like Claude's Provenance),
// how its approval dialog looks on screen, and where its model is configured. Nothing here is taken
// from the phone except a provider id from the allowlist and an account id from the registry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ProviderId = "claude" | "codex" | "agy" | "gemini";
export const PROVIDER_IDS: readonly ProviderId[] = ["claude", "codex", "agy", "gemini"];
export const DEFAULT_PROVIDER: ProviderId = "claude";

export interface ProviderSpec {
  id: ProviderId;
  /** What the phone shows on the badge and in the New menu. */
  label: string;
  /** The command typed into the tab's shell. A bare name: the user's own PATH resolves it. */
  bin: string;
  /** Extra words for a fresh start and for "resume last" (fixed strings, never from a client). */
  startArgs: readonly string[];
  resumeArgs: readonly string[];
  /** The env var that selects an account folder, or null when the CLI has one login per machine. */
  accountEnv: "CLAUDE_CONFIG_DIR" | "CODEX_HOME" | null;
  /** Where `pajama account add --provider` creates folders, below the home directory. */
  accountsRoot: string | null;
  /** The default account folder (no env var), relative to the home directory. */
  defaultHome: string | null;
  /** Shown when no config, flag or hook names a model. */
  defaultModel: string | null;
  /** Hook events Pajama installs for it (`pajama hooks install --provider`), empty when it has no hooks. */
  hookEvents: readonly string[];
}

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  claude: {
    id: "claude", label: "Claude", bin: "claude", startArgs: [], resumeArgs: ["--continue"],
    accountEnv: "CLAUDE_CONFIG_DIR", accountsRoot: ".claude-accounts", defaultHome: ".claude", defaultModel: null,
    hookEvents: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SessionEnd"],
  },
  codex: {
    id: "codex", label: "Codex", bin: "codex", startArgs: [], resumeArgs: ["resume", "--last"],
    accountEnv: "CODEX_HOME", accountsRoot: ".codex-accounts", defaultHome: ".codex", defaultModel: "gpt-6.2-sol",
    hookEvents: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "SessionEnd"],
  },
  agy: {
    // Antigravity CLI. No PreToolUse: its hook must answer with a decision, and Pajama never decides one.
    id: "agy", label: "Gemini", bin: "agy", startArgs: [], resumeArgs: ["-c"],
    accountEnv: null, accountsRoot: null, defaultHome: null, defaultModel: "gemini-3.8-flash-medium",
    hookEvents: ["SessionStart", "PreInvocation", "PostToolUse", "Stop"],
  },
  gemini: {
    // Hooks (https://geminicli.com/docs/hooks/reference/): BeforeTool = progress, AfterAgent = done,
    // Notification ToolPermission = needs a permission, SessionEnd. agent-hook.mjs maps them.
    id: "gemini", label: "Gemini CLI", bin: "gemini", startArgs: [], resumeArgs: ["--resume", "latest"],
    accountEnv: null, accountsRoot: null, defaultHome: null, defaultModel: null,
    hookEvents: ["BeforeTool", "AfterAgent", "Notification", "SessionEnd"],
  },
};

export function isProviderId(v: unknown): v is ProviderId {
  return typeof v === "string" && (PROVIDER_IDS as readonly string[]).includes(v);
}

/** Canonical absolute folder that may be typed in single quotes (same rule as accounts.isSafeDir). */
export function isSafeTypedDir(dir: unknown): dir is string {
  return typeof dir === "string" && dir.length > 1 && dir.length <= 512 && path.isAbsolute(dir)
    && path.resolve(dir) === dir && !dir.endsWith("/")
    && !/['"`$\\]/.test(dir)
    && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(dir);
}

export class ProviderError extends Error {
  code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; }
}

/**
 * The exact line the bridge types to start a provider. Only fixed words and, for an account with a
 * folder, `<ENV>='<dir>'` where dir passed isSafeTypedDir (no quote, $, backtick, backslash or
 * control character), so nothing a shell would expand can get in.
 */
export function providerCommand(provider: ProviderId, accountDir: string | null, opts: { resume?: boolean } = {}): string {
  const p = PROVIDERS[provider];
  if (!p) throw new ProviderError("E_UNKNOWN_PROVIDER", "unknown provider");
  const words = [p.bin, ...(opts.resume ? p.resumeArgs : p.startArgs)].join(" ");
  if (accountDir === null) return words;
  if (!p.accountEnv) throw new ProviderError("E_UNKNOWN_ACCOUNT", `${p.label} has one login per machine, no accounts`);
  if (!isSafeTypedDir(accountDir)) throw new ProviderError("E_ACCOUNT_DIR", "unsafe account folder");
  return `${p.accountEnv}='${accountDir}' ${words}`;
}

// ---------- process detection ----------

/**
 * The provider a job name claims, or null. A claim is never trusted: Provenance resolves the job's
 * pid to its executable and checks it against providerRoots(). iTerm2 reports Claude Code as its
 * version ("2.1.327"), the Codex wrapper execs its native `codex`, agy runs as `agy` (older builds
 * as `antigravity`), the Gemini CLI is a node script.
 */
export function claimedProvider(job: string | null | undefined): ProviderId | null {
  if (!job) return null;
  const base = job.split("/").pop()!;
  if (base === "claude" || /^\d+\.\d+\.\d+$/.test(base)) return "claude";
  if (base === "codex") return "codex";
  if (base === "agy" || base === "antigravity") return "agy";
  if (base === "gemini" || base === "node") return "gemini";
  return null;
}

/** Real paths a provider's executable may live at: exact files, or folders plus allowed basenames. */
export interface ProviderRoots { files: string[]; dirs: string[]; names: string[] }

function real(p: string): string | null {
  try { return fs.realpathSync(p); } catch { return null; }
}

function nvmBins(home: string): string[] {
  const root = path.join(home, ".nvm", "versions", "node");
  try { return fs.readdirSync(root).map((v) => path.join(root, v, "bin")); } catch { return []; }
}

/** Folders a CLI may be installed in, besides PATH: Homebrew, /usr/local, ~/.local/bin, every nvm node. */
function candidateDirs(home: string, pathEnv: string): string[] {
  const fromPath = pathEnv.split(":").filter((d) => path.isAbsolute(d));
  return [...new Set([...fromPath, "/opt/homebrew/bin", "/usr/local/bin", path.join(home, ".local", "bin"), ...nvmBins(home)])];
}

/**
 * Install roots per provider. Codex: the npm wrapper `bin/codex.js` execs a native binary from
 * `<package>/node_modules/@openai/codex-<platform>/vendor/<triple>/bin/codex`, so the folder
 * `<package>/node_modules/@openai` with basename `codex` is accepted, a native install on PATH by its
 * file. agy: the file on PATH (Homebrew replaces it on self-update) plus the Homebrew Caskroom
 * folder. Gemini CLI: the package folder its script lives in (checked against argv[1] of node).
 */
export function providerRoots(provider: Exclude<ProviderId, "claude">, home = os.homedir(), pathEnv = process.env.PATH ?? ""): ProviderRoots {
  const dirs = candidateDirs(home, pathEnv);
  const out: ProviderRoots = { files: [], dirs: [], names: [] };
  const add = (list: string[], p: string | null) => { if (p && !list.includes(p)) list.push(p); };
  if (provider === "codex") {
    out.names = ["codex"];
    for (const d of dirs) {
      const r = real(path.join(d, "codex"));
      if (!r) continue;
      if (r.endsWith(".js")) add(out.dirs, real(path.join(path.dirname(path.dirname(r)), "node_modules", "@openai")));
      else add(out.files, r);
    }
  } else if (provider === "agy") {
    out.names = ["agy", "antigravity"];
    for (const d of dirs) for (const n of out.names) add(out.files, real(path.join(d, n)));
    for (const c of ["/opt/homebrew/Caskroom/antigravity-cli", "/usr/local/Caskroom/antigravity-cli"]) add(out.dirs, real(c));
  } else {
    // The Gemini CLI runs as node: the roots are the package folders its `gemini` script is in.
    out.names = [];
    for (const d of dirs) {
      const r = real(path.join(d, "gemini"));
      if (r) add(out.dirs, path.dirname(path.dirname(r)));
    }
  }
  return out;
}

/** True when a real executable path is inside the roots (exact file, or folder + allowed basename). */
export function inRoots(exe: string, roots: ProviderRoots): boolean {
  if (roots.files.includes(exe)) return true;
  return roots.dirs.some((d) => exe.startsWith(d + path.sep) && (roots.names.length === 0 || roots.names.includes(path.basename(exe))));
}

/** A node binary (the Gemini CLI's interpreter): basename node or node<version>. */
export function isNodeExe(exe: string): boolean {
  return /^node[0-9.]*$/.test(path.basename(exe));
}

// ---------- approval screens ----------

/**
 * The approval dialog of each provider, as its TUI draws it (verified strings, 2026-11-20). The
 * briefing and the watch use this to show "needs you". A header line AND one of its own answer
 * options must both be on the last screen lines (where an option string is known), so a program
 * that prints one phrase is not enough.
 * Claude's own dialog keeps its stricter parser (server/dialog.ts).
 */
const APPROVAL: Record<Exclude<ProviderId, "claude">, { headers: RegExp[]; options: RegExp[] }> = {
  codex: {
    headers: [/Would you like to run the following command\?/, /Would you like to make the following edits\?/, /Would you like to grant these permissions\?/, /Would you like to send input to the existing terminal\?/],
    options: [/\bYes, proceed\b/, /\bNo, and tell Codex what to do differently\b/],
  },
  agy: {
    headers: [/Requesting your permission:/],
    options: [/\bYes, allow tool call\b/],
  },
  // Optional provider: only the header string is verified, so it alone counts.
  gemini: {
    headers: [/Allow execution of/],
    options: [],
  },
};

/** The provider's approval dialog is on screen (header and an option in the last 30 lines). */
export function approvalOnScreen(provider: ProviderId, screen: string): boolean {
  if (provider === "claude") return false;
  const spec = APPROVAL[provider];
  const tail = screen.split("\n").slice(-30).join("\n");
  return spec.headers.some((r) => r.test(tail)) && (spec.options.length === 0 || spec.options.some((r) => r.test(tail)));
}

// ---------- models ----------

/** A model id as it may go on the wire: a plain token. */
export function cleanModel(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,63}$/.test(s) ? s : null;
}

/** `--model X`, `--model=X` and (Codex, Gemini CLI) `-m X` in a command line. */
export function modelFromArgv(provider: ProviderId, argv: string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--model" || (a === "-m" && provider !== "agy")) return cleanModel(argv[i + 1]);
    if (a.startsWith("--model=")) return cleanModel(a.slice(8));
  }
  return null;
}

/** The top-level `model = "..."` of a Codex config.toml (before any [table]). */
export function modelFromCodexToml(text: string): string | null {
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) break;
    const m = /^\s*model\s*=\s*"([^"]*)"\s*(?:#.*)?$/.exec(line);
    if (m) return cleanModel(m[1]);
  }
  return null;
}

/** `model` of a JSON settings file (Claude settings.json, agy settings.json), string or {name|id}. */
export function modelFromJson(text: string): string | null {
  try {
    const cfg = JSON.parse(text) as Record<string, unknown>;
    const m = cfg?.model;
    if (typeof m === "string") return cleanModel(m);
    if (m && typeof m === "object") return cleanModel((m as Record<string, unknown>).name ?? (m as Record<string, unknown>).id);
  } catch { /* not JSON */ }
  return null;
}

/** Best effort from the screen: Codex's header box (`model: gpt-6.2-sol`), a footer naming a known model family. */
export function modelFromScreen(provider: ProviderId, screen: string): string | null {
  if (provider === "codex") {
    const m = /\bmodel:\s+([A-Za-z0-9][A-Za-z0-9._:\/-]{1,63})/.exec(screen);
    return m ? cleanModel(m[1]) : null;
  }
  if (provider === "agy" || provider === "gemini") {
    const m = /\b(gemini-\d[A-Za-z0-9._-]{1,40})\b/.exec(screen);
    return m ? cleanModel(m[1]) : null;
  }
  return null;
}

/** A small JSON or TOML config, at most 1 MB, plain file only (a FIFO would block). */
export function readSmall(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    return fs.readFileSync(file, "utf8");
  } catch { return null; }
}

/** Where each provider keeps its configured model. `dir` is the account folder (null = default). */
export function configuredModel(provider: ProviderId, dir: string | null, home = os.homedir()): string | null {
  if (provider === "codex") {
    const t = readSmall(path.join(dir ?? path.join(home, ".codex"), "config.toml"));
    return t ? modelFromCodexToml(t) : null;
  }
  if (provider === "agy") {
    const t = readSmall(path.join(home, ".gemini", "antigravity-cli", "settings.json"));
    return t ? modelFromJson(t) : null;
  }
  if (provider === "gemini") {
    const t = readSmall(path.join(home, ".gemini", "settings.json"));
    return t ? modelFromJson(t) : null;
  }
  const t = readSmall(path.join(dir ?? path.join(home, ".claude"), "settings.json"));
  return t ? modelFromJson(t) : null;
}

// ---------- installed ----------

/** Which providers have a binary on this machine (cached 60 s). Claude always counts when its roots exist. */
export function installedProviders(home = os.homedir(), pathEnv = process.env.PATH ?? "", claudeFound?: boolean): ProviderId[] {
  const out: ProviderId[] = [];
  const claude = claudeFound ?? candidateDirs(home, pathEnv).some((d) => !!real(path.join(d, "claude")));
  if (claude || fs.existsSync(path.join(home, ".local", "share", "claude", "versions"))) out.push("claude");
  for (const p of ["codex", "agy", "gemini"] as const) {
    const r = providerRoots(p, home, pathEnv);
    if (r.files.length || r.dirs.length) out.push(p);
  }
  return out;
}

let installedCache: { at: number; list: ProviderId[] } | null = null;
export function installedProvidersCached(now = Date.now()): ProviderId[] {
  if (!installedCache || now - installedCache.at > 60_000) installedCache = { at: now, list: installedProviders() };
  return installedCache.list;
}

/** hello.machine.providers: what the phone may offer in Start and New. */
export function providersHello(installed: ProviderId[]): Array<{ id: ProviderId; label: string; accounts: boolean; defaultModel: string | null }> {
  return installed.map((id) => ({ id, label: PROVIDERS[id].label, accounts: PROVIDERS[id].accountEnv !== null, defaultModel: PROVIDERS[id].defaultModel }));
}
