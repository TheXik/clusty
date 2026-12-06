// Claude accounts (ROUND3). Each account is its own Claude Code config folder, selected with
// CLAUDE_CONFIG_DIR. The built-in `main` is the default ~/.claude with no env var. The registry
// ~/.pajama/accounts.json (0600) maps an id to a folder: `{accounts: [{id, label, dir, createdAt}]}`,
// shared with the Mac island (which also reads a bare array and `configDir`, and so does this file).
// A `main` entry has `dir: null` and only carries the label of the default account. The phone only
// ever sends an id.
// ROUND8 B: an entry may carry `provider: "codex"` (a CODEX_HOME folder). No provider means Claude,
// so older files and the Mac island keep working. Ids are unique across providers.
// Nothing here logs in, logs out or reads a credential: Lukáš runs /login himself.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ClaudePermissionMode, CLAUDE_PERMISSION_MODES, ensureDir, pajamaHome, writeSecretFile } from "./config.ts";
import { PROVIDERS, providerCommand, type ProviderId } from "./providers/registry.ts";
import { COMPILED, repoFile } from "./runtime.ts";
import { CLAUDE_SESSION_RE } from "./server/lastclaude.ts";

export const MAIN_ACCOUNT = "main";
/** Lowercase letters, digits and dashes, 1 to 32 characters, starts with a letter or digit. */
export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface Account {
  id: string;
  label: string;
  /** Canonical absolute folder, typed as CLAUDE_CONFIG_DIR (or CODEX_HOME). null for `main` (no env var). */
  dir: string | null;
  /** Absent for Claude accounts (the original format), else the provider whose home this is. */
  provider?: ProviderId;
}

/** Providers with an account folder besides Claude. */
export type AccountProvider = "claude" | "codex";
const ACCOUNT_PROVIDERS = new Set<string>(["claude", "codex"]);

/** One registry entry as stored (the shared format, keep it). `dir` is null only for `main`. */
interface Stored { id: string; label: string; dir: string | null; createdAt?: string; provider?: "codex" }

export interface AccountOpts {
  /** Default ~/.pajama (PAJAMA_HOME). */
  home?: string;
  /** Where `account add` creates folders. Default ~/.claude-accounts. */
  root?: string;
}

const registryFile = (o: AccountOpts) => path.join(o.home ?? pajamaHome(), "accounts.json");
const accountsRoot = (o: AccountOpts, provider: AccountProvider = "claude") => o.root ?? path.join(os.homedir(), PROVIDERS[provider].accountsRoot!);

export class AccountError extends Error {
  code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; }
}

export function isAccountId(v: unknown): v is string {
  return typeof v === "string" && ACCOUNT_ID_RE.test(v);
}

/** Labels reach the phone and the watch: plain text, short. */
export function cleanLabel(v: unknown, fallback: string): string {
  const s = String(v ?? "").replace(/[^A-Za-z0-9 ._()+-]/g, "").replace(/\s+/g, " ").trim().slice(0, 32);
  return s || fallback;
}

/**
 * A folder that may be typed inside single quotes into a shell and used as a Keychain key: absolute,
 * already normalized (no `..`, no trailing slash), no quote, `$`, backtick, backslash or control
 * character. Claude Code keys the macOS Keychain on the literal string, so it must stay canonical.
 */
export function isSafeDir(dir: unknown): dir is string {
  return typeof dir === "string" && dir.length > 1 && dir.length <= 512 && path.isAbsolute(dir)
    && path.resolve(dir) === dir && !dir.endsWith("/")
    && !/['"`$\\]/.test(dir)
    && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(dir);
}

/** Every valid entry, `main` (label only) included. A hand-edited or hostile entry is dropped, never typed. */
function readStored(o: AccountOpts): Stored[] {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(registryFile(o), "utf8")); } catch { return []; }
  const list = Array.isArray(raw) ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as { accounts?: unknown }).accounts) ? (raw as { accounts: unknown[] }).accounts : [];
  const seen = new Set<string>();
  const out: Stored[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    const id = r.id;
    if (!isAccountId(id) || seen.has(id)) continue;
    const createdAt = typeof r.createdAt === "string" ? r.createdAt.slice(0, 40) : undefined;
    if (id === MAIN_ACCOUNT) {
      // The default account never gets a folder from the registry, only its label.
      seen.add(id);
      out.push({ id, label: cleanLabel(r.label, "Main"), dir: null, ...(createdAt ? { createdAt } : {}) });
      continue;
    }
    const dir = r.dir ?? r.configDir;
    if (!isSafeDir(dir)) continue;
    // An entry of a provider this bridge does not know is never typed as a Claude folder.
    if (r.provider !== undefined && r.provider !== "claude" && r.provider !== "codex") continue;
    seen.add(id);
    out.push({ id, label: cleanLabel(r.label, id), dir, ...(createdAt ? { createdAt } : {}), ...(r.provider === "codex" ? { provider: "codex" as const } : {}) });
  }
  return out;
}

function writeStored(o: AccountOpts, list: Stored[]): void {
  const accounts = list.map(({ id, label, dir, createdAt, provider }) => ({ id, label, dir, ...(createdAt ? { createdAt } : {}), ...(provider ? { provider } : {}) }));
  writeSecretFile(registryFile(o), JSON.stringify({ accounts }, null, 2) + "\n");
}

/**
 * `main` first (label "Main" unless set), then the registry in order. Claude accounts by default
 * (usage, the status line and detection are Claude only). `provider: "codex"` lists Codex homes,
 * whose `main` is ~/.codex and always labeled "Main".
 */
export function listAccounts(o: AccountOpts = {}, provider: AccountProvider = "claude"): Account[] {
  const stored = readStored(o);
  if (provider === "codex") {
    return [
      { id: MAIN_ACCOUNT, label: "Main", dir: null, provider: "codex" },
      ...stored.filter((s) => s.id !== MAIN_ACCOUNT && s.provider === "codex").map(({ id, label, dir }) => ({ id, label, dir, provider: "codex" as const })),
    ];
  }
  const main = stored.find((s) => s.id === MAIN_ACCOUNT);
  return [
    { id: MAIN_ACCOUNT, label: main?.label ?? "Main", dir: null },
    ...stored.filter((s) => s.id !== MAIN_ACCOUNT && !s.provider).map(({ id, label, dir }) => ({ id, label, dir })),
  ];
}

/** Every registered account of every provider, `main` once (for `account list`). */
export function listAllAccounts(o: AccountOpts = {}): Account[] {
  return [...listAccounts(o), ...listAccounts(o, "codex").slice(1)];
}

/**
 * The account for a phone request. Unknown ids are E_UNKNOWN_ACCOUNT. The folder is checked again
 * right now: a real directory (not a symlink) owned by this user, whose realpath is the stored path.
 */
export function resolveAccount(id: unknown, o: AccountOpts = {}, provider: ProviderId = "claude"): Account {
  // agy and the Gemini CLI have one login per machine: only the default account exists.
  if (!ACCOUNT_PROVIDERS.has(provider)) {
    if (id === undefined || id === null || id === MAIN_ACCOUNT) return { id: MAIN_ACCOUNT, label: "Main", dir: null, provider };
    throw new AccountError("E_UNKNOWN_ACCOUNT", `${PROVIDERS[provider]?.label ?? "this provider"} has no accounts`);
  }
  if (id === undefined || id === null || id === MAIN_ACCOUNT) return listAccounts(o, provider as AccountProvider)[0];
  if (!isAccountId(id)) throw new AccountError("E_UNKNOWN_ACCOUNT", "unknown account");
  const a = readStored(o).find((s) => s.id === id);
  // A Codex home is never typed as CLAUDE_CONFIG_DIR, nor a Claude folder as CODEX_HOME.
  if (!a || a.dir === null || (a.provider ?? "claude") !== provider) throw new AccountError("E_UNKNOWN_ACCOUNT", "unknown account");
  let st: fs.Stats;
  try { st = fs.lstatSync(a.dir); } catch { throw new AccountError("E_ACCOUNT_DIR", "the account folder is missing"); }
  let real = "";
  try { real = fs.realpathSync.native(a.dir); } catch { /* checked below */ }
  if (!st.isDirectory() || st.isSymbolicLink() || real !== a.dir || (process.getuid && st.uid !== process.getuid())) {
    throw new AccountError("E_ACCOUNT_DIR", "the account folder is not a plain folder of this user");
  }
  return { id: a.id, label: a.label, dir: a.dir, ...(a.provider ? { provider: a.provider } : {}) };
}

/** What the bridge types to start any provider on an account (registry.providerCommand). */
export function agentCommand(provider: ProviderId, a: Account, opts: { resume?: boolean; resumeId?: string | null; resumeCwd?: string | null; permissionMode?: ClaudePermissionMode } = {}): string {
  if (provider === "claude") return claudeCommand(a, opts);
  if ((a.provider ?? "claude") !== provider && a.dir !== null) throw new AccountError("E_UNKNOWN_ACCOUNT", "account of another provider");
  try { return providerCommand(provider, a.dir, opts); } catch (e) {
    throw new AccountError((e as { code?: string }).code ?? "E_ACCOUNT_DIR", (e as Error).message.replace(/^E_[A-Z_]+: /, ""));
  }
}

/**
 * What startClaude types. The dir passed isSafeDir, so single quotes are enough. `resume` continues
 * the pane's own last conversation when `resumeId` (a UUID) is known (`claude --resume <id>`), else
 * the most recent conversation in the folder (`claude --continue`, ROUND4). Sessions start in the
 * configured permission mode (config.json `claude.permissionMode`), "default" unless set: Claude
 * asks before risky steps. Anything not in CLAUDE_PERMISSION_MODES (bypassPermissions) is "default".
 */
export function claudeCommand(a: Account, opts: { resume?: boolean; resumeId?: string | null; resumeCwd?: string | null; permissionMode?: ClaudePermissionMode } = {}): string {
  const id = opts.resume && opts.resumeId && CLAUDE_SESSION_RE.test(opts.resumeId) ? opts.resumeId : null;
  const mode = (CLAUDE_PERMISSION_MODES as readonly unknown[]).includes(opts.permissionMode) ? opts.permissionMode : "default";
  const claude = id ? `claude --resume ${id} --permission-mode ${mode}`
    : opts.resume ? `claude --continue --permission-mode ${mode}` : `claude --permission-mode ${mode}`;
  // The tab's conversation started in another folder (the shell cd'd since): go back there first.
  const cd = id && opts.resumeCwd ? (isSafeDir(opts.resumeCwd) ? `cd '${opts.resumeCwd}' && ` : null) : "";
  if (cd === null) return claudeCommand(a, { resume: opts.resume, permissionMode: opts.permissionMode });
  if (a.dir === null) return cd + claude;
  if (!isSafeDir(a.dir)) throw new AccountError("E_ACCOUNT_DIR", "unsafe account folder");
  return `${cd}CLAUDE_CONFIG_DIR='${a.dir}' ${claude}`;
}

/** Claude Code's global config for the account: ~/.claude.json for main, <dir>/.claude.json otherwise. */
export function claudeJsonFor(a: Account, home = os.homedir()): string {
  return a.dir === null ? path.join(home, ".claude.json") : path.join(a.dir, ".claude.json");
}

/** settings.json of the account: ~/.claude/settings.json for main. */
export function settingsFor(a: Account, home = os.homedir()): string {
  return path.join(a.dir ?? path.join(home, ".claude"), "settings.json");
}

// ---------- status line ----------

export const STATUSLINE_SCRIPT = COMPILED ? "" : repoFile("bridge/src/usage/statusline.mjs");

/**
 * The status line script Claude runs. A checkout: the source file. The compiled binary: a copy of
 * the embedded script in <PAJAMA_HOME>/usage/statusline.mjs (refreshed when it differs), which the
 * binary runs like node does (src/bin.ts script mode).
 */
export function statusLineScript(): string {
  if (!COMPILED) return STATUSLINE_SCRIPT;
  const body = fs.readFileSync(repoFile("bridge/src/usage/statusline.mjs"));
  const dir = path.join(pajamaHome(), "usage");
  ensureDir(dir);
  const file = path.join(dir, "statusline.mjs");
  let same = false;
  try { same = fs.readFileSync(file).equals(body); } catch { /* missing */ }
  if (!same) {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  }
  return file;
}

/** The statusLine command for an account: this node (or the clusty binary), the script, the id. */
export function statusLineCommand(id: string, node = process.execPath, script = statusLineScript()): string {
  if (!isAccountId(id)) throw new AccountError("E_BAD_ACCOUNT_ID", "bad account id");
  if (!isSafeDir(node) || !isSafeDir(script)) throw new AccountError("E_UNSAFE_PATH", "node or script path has characters a shell would read");
  return `'${node}' '${script}' ${id}`;
}

export type StatusLineResult = { changed: boolean; file: string; backup?: string };

/**
 * Adds `statusLine: {type: "command", command}` to a settings.json and touches nothing else (keys,
 * order and indent stay). Follows a symlink to its target. Refuses a file that already has a
 * different statusLine, or that is not a JSON object. `backup` copies the file first. Atomic temp +
 * rename with the file's own mode, re-read right before the rename.
 */
export function installStatusLine(file: string, command: string, opts: { backup?: boolean; now?: Date } = {}): StatusLineResult {
  let target = file;
  try { target = fs.realpathSync.native(file); } catch { /* new file */ }
  const want = { type: "command", command, padding: 0 };
  for (let i = 0; i < 5; i++) {
    let text = "";
    let mode = 0o600;
    let exists = true;
    try { text = fs.readFileSync(target, "utf8"); mode = fs.statSync(target).mode & 0o777; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new AccountError("E_SETTINGS", `${file} is unreadable`);
      exists = false;
    }
    let cfg: Record<string, unknown> = {};
    if (exists && text.trim()) {
      try { cfg = JSON.parse(text); } catch { throw new AccountError("E_SETTINGS", `${file} is not valid JSON, left untouched`); }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new AccountError("E_SETTINGS", `${file} is not a JSON object, left untouched`);
    }
    if ("statusLine" in cfg) {
      if (JSON.stringify(cfg.statusLine) === JSON.stringify(want)) return { changed: false, file: target };
      throw new AccountError("E_STATUSLINE_EXISTS", `${file} already has a statusLine, left untouched. Remove it by hand first if Pajama should own it.`);
    }
    const indent = /\n(\t| +)"/.exec(text)?.[1] ?? "  ";
    const out = JSON.stringify({ ...cfg, statusLine: want }, null, indent) + (exists && !text.endsWith("\n") ? "" : "\n");
    let backup: string | undefined;
    if (exists && opts.backup) {
      const stamp = (opts.now ?? new Date()).toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
      backup = `${target}.pajama-backup-${stamp}`;
      try { fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL); fs.chmodSync(backup, mode); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new AccountError("E_SETTINGS", "backup failed, nothing changed");
      }
    }
    if (!exists) ensureDir(path.dirname(target));
    let again = "";
    try { again = fs.readFileSync(target, "utf8"); } catch { again = ""; }
    if (again !== text) continue; // someone wrote in between: start over on their version
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.pajama.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    try {
      const fd = fs.openSync(tmp, "wx", mode);
      try { fs.writeFileSync(fd, out); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, target);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* not created */ }
      throw new AccountError("E_SETTINGS", `write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
    return { changed: true, file: target, ...(backup ? { backup } : {}) };
  }
  throw new AccountError("E_SETTINGS", `${file} kept changing, gave up`);
}

// ---------- registry changes (CLI) ----------

/**
 * Creates <root>/<id> (0700) and registers it. Writes statusLine into its settings.json. Never runs
 * claude and never touches a credential. Returns the one step left for Lukáš.
 */
export function addAccount(id: string, label: string | undefined, o: AccountOpts & { command?: string; provider?: string } = {}): { account: Account; next: string } {
  const provider = o.provider ?? "claude";
  if (!ACCOUNT_PROVIDERS.has(provider)) throw new AccountError("E_NO_ACCOUNTS", `${PROVIDERS[provider as ProviderId]?.label ?? provider} has one login per machine, there is no account folder to add`);
  if (!isAccountId(id) || id === MAIN_ACCOUNT) throw new AccountError("E_BAD_ACCOUNT_ID", "ids are 1 to 32 of a-z, 0-9 and -, and not \"main\"");
  const list = readStored(o);
  if (list.some((s) => s.id === id)) throw new AccountError("E_ACCOUNT_EXISTS", `account ${id} is already registered`);
  const root = accountsRoot(o, provider as AccountProvider);
  ensureDir(root);
  const rootReal = fs.realpathSync.native(root);
  const dir = path.join(rootReal, id);
  try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) {
    throw new AccountError("E_ACCOUNT_DIR", `${dir} exists and is not a plain folder of this user`);
  }
  fs.chmodSync(dir, 0o700);
  const real = fs.realpathSync.native(dir);
  if (!isSafeDir(real)) throw new AccountError("E_UNSAFE_PATH", `${real} has characters a shell would read`);
  if (provider === "codex") {
    // A Codex home needs nothing from Pajama: Lukáš runs `codex login` in it himself.
    const stored: Stored = { id, label: cleanLabel(label, id), dir: real, createdAt: new Date().toISOString(), provider: "codex" };
    writeStored(o, [...list, stored]);
    return { account: { id, label: stored.label, dir: real, provider: "codex" }, next: `CODEX_HOME='${real}' codex login` };
  }
  installStatusLine(path.join(real, "settings.json"), o.command ?? statusLineCommand(id));
  const stored: Stored = { id, label: cleanLabel(label, id), dir: real, createdAt: new Date().toISOString() };
  writeStored(o, [...list, stored]);
  return { account: { id, label: stored.label, dir: real }, next: `CLAUDE_CONFIG_DIR='${real}' claude` };
}

/** Unregisters only. The folder and any Keychain item stay. `main` is built in and never removed. */
export function removeAccount(id: string, o: AccountOpts = {}): Account | null {
  if (id === MAIN_ACCOUNT) return null;
  const list = readStored(o);
  const hit = list.find((s) => s.id === id);
  if (!hit) return null;
  writeStored(o, list.filter((s) => s.id !== id));
  return { id: hit.id, label: hit.label, dir: hit.dir, ...(hit.provider ? { provider: hit.provider } : {}) };
}

/** Sets the label of a registered account, or of `main` (stored as `{id: "main", label, dir: null}`). */
export function labelAccount(id: string, label: string, o: AccountOpts = {}): Account {
  const clean = cleanLabel(label, "");
  if (!clean) throw new AccountError("E_BAD_LABEL", "labels are 1 to 32 of letters, digits, space and ._()+-");
  const list = readStored(o);
  const hit = list.find((s) => s.id === id);
  if (hit) hit.label = clean;
  else if (id === MAIN_ACCOUNT) list.unshift({ id: MAIN_ACCOUNT, label: clean, dir: null, createdAt: new Date().toISOString() });
  else throw new AccountError("E_UNKNOWN_ACCOUNT", `no account ${id}`);
  writeStored(o, list);
  return listAllAccounts(o).find((a) => a.id === id)!;
}
