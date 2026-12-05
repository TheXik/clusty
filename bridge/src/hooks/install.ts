// `pajama hooks install|uninstall [--account <id>]` (ROUND7 item 1): adds or removes ONLY Pajama's
// hook entries in that account's settings.json, like `pajama usage install` does for statusLine.
// Every other key, hook and matcher group stays exactly as it was (order and indent too). A backup
// is made first. An older or different Pajama hook is a conflict and refuses, so nothing is ever
// overwritten silently. Atomic temp + rename with the file's own mode, re-read right before the
// rename, a symlinked settings.json is written at its target.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureDir } from "../config.ts";
import { repoFile } from "../runtime.ts";

/** The hook as shipped in the bridge source (embedded in the binary). Never run from here: install copies it. */
export const HOOK_SOURCE = repoFile("bridge/src/hooks/claude-hook.mjs");
/** @deprecated the source path, kept for older imports. Settings point at the installed copy. */
export const HOOK_SCRIPT = HOOK_SOURCE;
/** The events Pajama listens to, in the order they are written. */
export const INSTALLED_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Notification", "Stop", "SessionEnd"] as const;
const SCRIPT_NAME = "claude-hook.mjs";

/** sha256 of the bridge's own hook source: the pin an installed copy must match. */
export function hookSourceSha256(source = HOOK_SOURCE): string {
  return crypto.createHash("sha256").update(fs.readFileSync(source)).digest("hex");
}

/**
 * Copies the hook into <PAJAMA_HOME>/hooks (0700 folder of this user, file 0600, temp + rename) and
 * writes its pinned sha256 next to it. Claude Code runs this copy, never the git working tree, and
 * the bridge refuses a peer whose copy no longer has the pinned hash.
 */
export function installHookCopy(dest: string, source = HOOK_SOURCE): { file: string; sha256: string } {
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) throw new HooksError("E_UNSAFE_PATH", `${dir} is not a plain folder of this user`);
  fs.chmodSync(dir, 0o700);
  const body = fs.readFileSync(source);
  const sha256 = crypto.createHash("sha256").update(body).digest("hex");
  for (const [file, data] of [[dest, body], [`${dest}.sha256`, `${sha256}\n`]] as const) {
    const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
    const fd = fs.openSync(tmp, "wx", 0o600);
    try { fs.writeFileSync(fd, data); fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  }
  return { file: dest, sha256 };
}

export class HooksError extends Error {
  code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; }
}

export interface HookTarget {
  /** Absolute node binary. */
  node: string;
  /** Absolute claude-hook.mjs. */
  script: string;
  /** Absolute socket path. */
  sock: string;
}

/** One command hook, exec form (no shell, so no quoting). Async: Claude never waits for it, except SessionEnd. */
export function hookEntry(event: string, t: HookTarget): Record<string, unknown> {
  return event === "SessionEnd"
    ? { type: "command", command: t.node, args: [t.script, t.sock] }
    : { type: "command", command: t.node, args: [t.script, t.sock], async: true };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** True for any hook that runs a Pajama hook script (this one or an older copy). */
function mentionsPajama(h: unknown): boolean {
  if (!isObj(h)) return false;
  const parts = [h.command, ...(Array.isArray(h.args) ? h.args : [])].filter((x): x is string => typeof x === "string");
  return parts.some((p) => p.endsWith(`/${SCRIPT_NAME}`) || p.includes(`/${SCRIPT_NAME} `) || p === SCRIPT_NAME);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "");
}

export interface RewriteResult { changed: boolean; file: string; backup?: string; warnings: string[] }

/**
 * Reads a settings.json, lets `mutate` change the parsed object (return false = nothing to do) and
 * writes it back atomically. Refuses anything that is not a JSON object.
 */
export function rewrite(file: string, mutate: (cfg: Record<string, unknown>) => boolean, opts: { backup?: boolean; now?: Date; create?: boolean; noClaudeWarnings?: boolean }): RewriteResult {
  let target = file;
  try { target = fs.realpathSync.native(file); } catch { /* new file */ }
  for (let i = 0; i < 5; i++) {
    let text = "";
    let mode = 0o600;
    let exists = true;
    try { text = fs.readFileSync(target, "utf8"); mode = fs.statSync(target).mode & 0o777; } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new HooksError("E_SETTINGS", `${file} is unreadable`);
      exists = false;
    }
    if (!exists && !opts.create) return { changed: false, file: target, warnings: [] };
    let cfg: Record<string, unknown> = {};
    if (exists && text.trim()) {
      try { cfg = JSON.parse(text); } catch { throw new HooksError("E_SETTINGS", `${file} is not valid JSON, left untouched`); }
      if (!isObj(cfg)) throw new HooksError("E_SETTINGS", `${file} is not a JSON object, left untouched`);
    }
    const warnings: string[] = [];
    if (cfg.disableAllHooks === true && !opts.noClaudeWarnings) warnings.push(`${file} has disableAllHooks: true, so Claude Code will not run the hooks until that is removed`);
    const copy = JSON.parse(JSON.stringify(cfg)) as Record<string, unknown>;
    if (!mutate(copy)) return { changed: false, file: target, warnings };
    const indent = /\n(\t| +)"/.exec(text)?.[1] ?? "  ";
    const out = JSON.stringify(copy, null, indent) + (exists && !text.endsWith("\n") ? "" : "\n");
    let backup: string | undefined;
    if (exists && opts.backup) {
      backup = `${target}.pajama-backup-${stamp(opts.now ?? new Date())}`;
      try { fs.copyFileSync(target, backup, fs.constants.COPYFILE_EXCL); fs.chmodSync(backup, mode); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw new HooksError("E_SETTINGS", "backup failed, nothing changed");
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
      throw new HooksError("E_SETTINGS", `write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}`);
    }
    return { changed: true, file: target, ...(backup ? { backup } : {}), warnings };
  }
  throw new HooksError("E_SETTINGS", `${file} kept changing, gave up`);
}

/**
 * Adds one matcher group with Pajama's hook to each INSTALLED_EVENTS list. Already there and equal
 * = no change. A Pajama hook with another path or shape = E_HOOKS_CONFLICT (uninstall first).
 * `hooks` or an event list of the wrong type = E_SETTINGS. Nothing else is touched.
 */
export function installHooks(file: string, t: HookTarget, opts: { backup?: boolean; now?: Date } = {}): RewriteResult & { added: string[] } {
  for (const p of [t.node, t.script, t.sock]) {
    // No spaces either: the bridge compares the peer's argv word by word.
    if (!path.isAbsolute(p) || /[\s\u0000-\u001f\u007f]/.test(p)) throw new HooksError("E_UNSAFE_PATH", "node, script and socket must be absolute paths without spaces");
  }
  const added: string[] = [];
  const r = rewrite(file, (cfg) => {
    if (cfg.hooks !== undefined && !isObj(cfg.hooks)) throw new HooksError("E_SETTINGS", `${file} has a "hooks" value that is not an object, left untouched`);
    const hooks = (cfg.hooks ?? {}) as Record<string, unknown>;
    for (const ev of INSTALLED_EVENTS) {
      const list = hooks[ev];
      if (list !== undefined && !Array.isArray(list)) throw new HooksError("E_SETTINGS", `${file} has hooks.${ev} that is not a list, left untouched`);
      const want = hookEntry(ev, t);
      let ours = false;
      for (const g of (list ?? []) as unknown[]) {
        for (const h of isObj(g) && Array.isArray(g.hooks) ? g.hooks : []) {
          if (!mentionsPajama(h)) continue;
          if (same(h, want) && isObj(g) && g.matcher === undefined) { ours = true; continue; }
          throw new HooksError("E_HOOKS_CONFLICT", `${file} already has a different Pajama hook in ${ev}, left untouched. Run \`pajama hooks uninstall\` first.`);
        }
      }
      if (ours) continue;
      hooks[ev] = [...((list ?? []) as unknown[]), { hooks: [want] }];
      added.push(ev);
    }
    if (!added.length) return false;
    cfg.hooks = hooks;
    return true;
  }, { ...opts, create: true });
  return { ...r, added };
}

/**
 * Removes every hook that runs a Pajama hook script (any node, any socket), then the matcher groups
 * and event lists that became empty because of it, then `hooks` if it is empty afterwards. Other
 * hooks are untouched.
 */
export function uninstallHooks(file: string, opts: { backup?: boolean; now?: Date } = {}): RewriteResult & { removed: number } {
  let removed = 0;
  const r = rewrite(file, (cfg) => {
    if (!isObj(cfg.hooks)) return false;
    const hooks = cfg.hooks;
    for (const [ev, list] of Object.entries(hooks)) {
      if (!Array.isArray(list)) continue;
      let touched = false;
      const next: unknown[] = [];
      for (const g of list) {
        if (!isObj(g) || !Array.isArray(g.hooks) || !g.hooks.some(mentionsPajama)) { next.push(g); continue; }
        const keep = g.hooks.filter((h) => !mentionsPajama(h));
        removed += g.hooks.length - keep.length;
        touched = true;
        if (keep.length) next.push({ ...g, hooks: keep });
      }
      if (!touched) continue;
      if (next.length) hooks[ev] = next;
      else delete hooks[ev];
    }
    if (!removed) return false;
    if (!Object.keys(hooks).length) delete cfg.hooks;
    return true;
  }, opts);
  return { ...r, removed };
}

/** Which installed events carry Pajama's exact hook. */
export function hooksStatus(file: string, t: HookTarget): { file: string; installed: string[]; other: string[] } {
  let cfg: Record<string, unknown> = {};
  try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { file, installed: [], other: [] }; }
  const hooks = isObj(cfg?.hooks) ? cfg.hooks : {};
  const installed: string[] = [];
  const other: string[] = [];
  for (const ev of INSTALLED_EVENTS) {
    const list = Array.isArray(hooks[ev]) ? hooks[ev] as unknown[] : [];
    const hs = list.flatMap((g) => (isObj(g) && Array.isArray(g.hooks) ? g.hooks : []));
    if (hs.some((h) => same(h, hookEntry(ev, t)))) installed.push(ev);
    else if (hs.some(mentionsPajama)) other.push(ev);
  }
  return { file, installed, other };
}
