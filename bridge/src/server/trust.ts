// Auto-trust for "Start Claude", OFF unless config.json `autoTrust` turns it on. Then a folder in a git
// work tree strictly inside one of the configured roots gets hasTrustDialogAccepted in ~/.claude.json,
// so Claude Code skips its folder-trust prompt there. Configured top-level folders under a root
// (excludes, e.g. other people's code) are never auto-trusted. The repo must have a real .git folder
// and at least one remote, every remote on github.com under one of the configured owners: a repo with
// no remote (an unzipped starter, a `git init` template) or anyone else's remote (a fork's upstream)
// is refused. Anything refused gets Claude's own prompt. Every decision is returned with a reason for
// the audit log.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface TrustOpts {
  /** Roots that auto-trust is limited to. None (the default) = auto-trust is off. */
  roots?: readonly string[];
  /** Claude Code's global config. Default ~/.claude.json, `<CLAUDE_CONFIG_DIR>/.claude.json` for an account. */
  claudeJson?: string;
  /** Top-level folders under a root that are never auto-trusted. Default EXCLUDED_DIRS (none). */
  excluded?: readonly string[];
  /** GitHub owners whose repos may be auto-trusted. Default OWN_OWNERS (none: only repos without a remote). */
  owners?: readonly string[];
  /** Test hook: runs after the modified text is built and before the re-read. */
  beforeWrite?: () => void;
}

export type TrustResult =
  | { trusted: true; path: string; changed: boolean }
  | { trusted: false; path: string | null; reason: string };

/** No folder is excluded unless config.json `autoTrust.excludes` names it. */
export const EXCLUDED_DIRS: readonly string[] = [];

/**
 * Only the user's own repos skip the trust prompt: at least one remote, and every remote on github.com
 * under one of the configured owners. A repo other people can push to (a team's, a school GitLab), a
 * fork that still tracks its upstream, or a folder with no remote at all (anything unzipped or
 * templated with `git init`) could ship a project settings hook, so Claude's own prompt shows there.
 * No owner is configured by default, so then nothing qualifies.
 */
export const OWN_OWNERS: readonly string[] = [];

/** The repo's remote URLs, read from its git config file (git itself never runs in that repo). */
export function remoteUrls(repo: string): string[] | null {
  try {
    let gitDir = path.join(repo, ".git");
    if (fs.statSync(gitDir).isFile()) {
      // A worktree or submodule: `gitdir: <path>`, the config lives in its common dir.
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, "utf8"));
      if (!m) return null;
      gitDir = path.resolve(repo, m[1].trim());
      const common = path.join(gitDir, "commondir");
      if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, "utf8").trim());
    }
    const text = fs.readFileSync(path.join(gitDir, "config"), "utf8");
    const urls: string[] = [];
    let inRemote = false;
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      // includeIf / include could pull in remotes from elsewhere: treat as unknown.
      if (/^\[include/i.test(t)) return null;
      if (t.startsWith("[")) { inRemote = /^\[remote\s+"/i.test(t); continue; }
      const kv = /^(url|pushurl)\s*=\s*(.+)$/i.exec(t);
      if (inRemote && kv) urls.push(kv[2].trim().replace(/^"|"$/g, ""));
    }
    return urls;
  } catch {
    return null;
  }
}

/** The github.com owner of a remote URL, or null for any other host or shape. */
export function githubOwner(url: string): string | null {
  const m = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+)\/[^/]+$/.exec(url);
  return m ? m[1] : null;
}

export function ownRepo(repo: string, owners: readonly string[] = OWN_OWNERS): { ok: true } | { ok: false; reason: string } {
  const urls = remoteUrls(repo);
  if (!urls) return { ok: false, reason: "git config unreadable" };
  if (!urls.length) return { ok: false, reason: "repo has no remote, Claude asks for trust itself" };
  const lower = owners.map((o) => o.toLowerCase());
  const foreign = urls.find((u) => !lower.includes((githubOwner(u) ?? "").toLowerCase()));
  return foreign === undefined ? { ok: true } : { ok: false, reason: "repo has a remote that is not the user's own, Claude asks for trust itself" };
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 2_000;
const MAX_TRIES = 5;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A path for reasons and logs: the home folder as `~`. */
function shown(p: string): string {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
}

/**
 * realpath(dir) strictly inside realpath(root), by path segments. The root itself is refused:
 * Claude Code also honors trust on a parent, so trusting ~/code would trust every folder below it.
 */
export function insideRoot(dir: string, root: string, excluded: readonly string[] = EXCLUDED_DIRS): { ok: true; real: string } | { ok: false; real: string | null; reason: string } {
  let real: string;
  let rootReal: string;
  try { real = fs.realpathSync.native(dir); } catch { return { ok: false, real: null, reason: "cwd missing or unreadable" }; }
  try { rootReal = fs.realpathSync.native(root); } catch { return { ok: false, real, reason: "code root missing" }; }
  try { if (!fs.statSync(real).isDirectory()) return { ok: false, real, reason: "cwd is not a directory" }; } catch { return { ok: false, real, reason: "cwd unreadable" }; }
  const rel = path.relative(rootReal, real);
  if (rel === "") return { ok: false, real, reason: "cwd is the code root itself" };
  if (path.isAbsolute(rel) || rel.split(path.sep)[0] === "..") return { ok: false, real, reason: "cwd outside code root" };
  // By whole segment after realpath, so ~/code/ossfoo is not excluded and a symlink into oss is.
  // Case-insensitive (APFS is by default): fails closed for ~/code/OSS.
  const top = rel.split(path.sep)[0].toLowerCase();
  if (excluded.some((x) => x.toLowerCase() === top)) return { ok: false, real, reason: `cwd is under ${shown(path.join(rootReal, top))}, never auto-trusted` };
  // Only inside a git work tree below the root. Category folders (~/code/oss, ~/code/hackathons)
  // are refused: trust on them would cover every repo cloned there later.
  let d = real;
  while (d !== rootReal) {
    if (fs.existsSync(path.join(d, ".git"))) return { ok: true, real };
    d = path.dirname(d);
  }
  return { ok: false, real, reason: "cwd is not inside a git repo under the code root" };
}

/** mkdir lock at <file>.lock, the same scheme proper-lockfile uses, stale after 10 s. */
function lock(file: string): (() => void) | null {
  const dir = file + ".lock";
  const end = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      return () => { try { fs.rmdirSync(dir); } catch { /* already gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return null;
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs > LOCK_STALE_MS) { fs.rmdirSync(dir); continue; }
      } catch { continue; }
      if (Date.now() > end) return null;
      sleepSync(50);
    }
  }
}

/** Sets projects[key].hasTrustDialogAccepted = true, touching nothing else. Atomic temp + rename. */
function writeTrust(file: string, key: string, beforeWrite?: () => void): { changed: boolean } | { error: string } {
  const home = os.homedir();
  const name = file.startsWith(home + path.sep) ? "~" + file.slice(home.length) : file;
  let target: string;
  try { target = fs.realpathSync.native(file); } catch { return { error: `no ${name} (Claude Code not set up for this account)` }; }
  const release = lock(target);
  if (!release) return { error: `${name} is locked` };
  try {
    for (let i = 0; i < MAX_TRIES; i++) {
      let text: string;
      let mode: number;
      try { text = fs.readFileSync(target, "utf8"); mode = fs.statSync(target).mode & 0o777; } catch { return { error: `${name} unreadable` }; }
      let cfg: Record<string, unknown>;
      try { cfg = JSON.parse(text); } catch { return { error: `${name} is not valid JSON, left untouched` }; }
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return { error: `${name} is not an object, left untouched` };
      const projects = (cfg.projects && typeof cfg.projects === "object" && !Array.isArray(cfg.projects) ? cfg.projects : {}) as Record<string, unknown>;
      const cur = projects[key];
      const entry = cur && typeof cur === "object" && !Array.isArray(cur) ? cur as Record<string, unknown> : {};
      if (entry.hasTrustDialogAccepted === true) return { changed: false };
      projects[key] = { ...entry, hasTrustDialogAccepted: true };
      cfg.projects = projects;
      const out = JSON.stringify(cfg, null, 2);
      beforeWrite?.();
      // Someone (usually Claude Code) wrote in between: start over on their version.
      let again: string;
      try { again = fs.readFileSync(target, "utf8"); } catch { return { error: `${name} vanished` }; }
      if (again !== text) continue;
      const tmp = path.join(path.dirname(target), `.${path.basename(target)}.pajama.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
      try {
        const fd = fs.openSync(tmp, "wx", mode);
        try { fs.writeFileSync(fd, out); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        fs.renameSync(tmp, target);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* not created */ }
        return { error: `write failed: ${(e as NodeJS.ErrnoException).code ?? "unknown"}` };
      }
      return { changed: true };
    }
    return { error: `${name} kept changing, gave up` };
  } finally {
    release();
  }
}

/**
 * insideRoot over several roots. Every root that contains the cwd must accept it (fail closed: an
 * excluded folder or a root itself inside another root stays refused). Outside all roots is refused.
 */
export function insideRoots(dir: string, roots: readonly string[], excluded: readonly string[] = EXCLUDED_DIRS): { ok: true; real: string } | { ok: false; real: string | null; reason: string } {
  if (!roots.length) return { ok: false, real: null, reason: "auto-trust is off" };
  let ok: { ok: true; real: string } | null = null;
  let real: string | null = null;
  for (const root of roots) {
    const r = insideRoot(dir, root, excluded);
    if (r.ok) { ok ??= r; continue; }
    real ??= r.real;
    if (r.reason === "cwd missing or unreadable" || r.reason === "cwd is not a directory" || r.reason === "cwd unreadable") return r;
    if (r.reason === "cwd outside code root" || r.reason === "code root missing") continue;
    return r;
  }
  if (ok) return ok;
  return { ok: false, real, reason: roots.length === 1 ? "cwd outside code root" : "cwd outside the auto-trust roots" };
}

/** Applies the trust rule to cwd. Off (refused, nothing written) without roots. Never throws. */
export function autoTrust(cwd: string | null | undefined, o: TrustOpts = {}): TrustResult {
  if (!o.roots?.length) return { trusted: false, path: null, reason: "auto-trust is off" };
  if (!cwd) return { trusted: false, path: null, reason: "cwd unknown" };
  const r = insideRoots(cwd, o.roots, o.excluded);
  if (!r.ok) return { trusted: false, path: r.real, reason: r.reason };
  let repo = r.real;
  while (!fs.existsSync(path.join(repo, ".git"))) repo = path.dirname(repo); // insideRoot found one at or above
  // A real .git folder, never a .git file (worktree, submodule) or a symlink that points somewhere else.
  let real = false;
  try { real = fs.lstatSync(path.join(repo, ".git")).isDirectory(); } catch { /* refused below */ }
  if (!real) return { trusted: false, path: r.real, reason: "repo has no .git folder of its own, Claude asks for trust itself" };
  const own = ownRepo(repo, o.owners);
  if (!own.ok) return { trusted: false, path: r.real, reason: own.reason };
  const w = writeTrust(o.claudeJson ?? path.join(os.homedir(), ".claude.json"), r.real, o.beforeWrite);
  if ("error" in w) return { trusted: false, path: r.real, reason: w.error };
  return { trusted: true, path: r.real, changed: w.changed };
}
