// Which terminal needs you, in words people recognize (docs/attention.md section 1): the task Claude
// is on (its session title), the project folder and the git branch. Display only: titles are
// program-settable, so nothing decides on a label. Never built from screen text.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface SessionLabel {
  task: string | null;
  project: string | null;
  branch: string | null;
}

/** One line for a notification: no control, bidi or invisible characters, single spaces, capped. */
export function labelText(s: string | null | undefined, max: number): string {
  const one = String(s ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ")
    .replace(/\s+/g, " ").trim();
  const cps = [...one];
  return cps.length > max ? cps.slice(0, max - 1).join("").trimEnd() + "…" : one;
}

const GENERIC_TITLE = /^(?:-?(?:zsh|bash|fish|sh|nu|pwsh|login)|claude(?: code)?|codex|gemini|aider|chat|new tab|default|shell|terminal|untitled)$/i;

/**
 * The task from a session title Claude Code sets ("✳ Fix push labels", iTerm2 adds " (claude)").
 * Leading status glyphs and a trailing "(job)" go, generic names, paths and the project itself
 * give null.
 */
export function taskFromTitle(title: string | null | undefined, project: string | null = null): string | null {
  let t = labelText(title, 200);
  if (/^[~/]/.test(t)) return null; // a path
  t = t.replace(/^[^\p{L}\p{N}]+/u, ""); // spinner and status glyphs: ✳ ✶ ⠂ · *
  t = t.replace(/\s*\((?:-?[\w.+-]+)\)$/u, "").trim(); // iTerm2's " (claude)" / " (-zsh)"
  if (!t || GENERIC_TITLE.test(t)) return null;
  if (/^[~/]/.test(t) || /^[\w.-]+@[\w.-]+:/.test(t)) return null; // a path or user@host:path
  if (project && t.toLowerCase() === project.toLowerCase()) return null;
  return labelText(t, 60) || null;
}

/** The repo root (the folder holding .git) of `cwd`, or null outside a repo. */
export function repoRoot(cwd: string): string | null {
  let d = path.resolve(cwd);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

/** The checked-out branch of the repo at `root` (worktrees too), a short sha when detached. */
export function gitBranch(root: string): string | null {
  try {
    let gitDir = path.join(root, ".git");
    if (fs.statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(gitDir, "utf8"));
      if (!m) return null;
      gitDir = path.resolve(root, m[1].trim());
    }
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    if (ref) return labelText(ref[1], 40) || null;
    return /^[0-9a-f]{40,64}$/.test(head) ? head.slice(0, 7) : null;
  } catch {
    return null;
  }
}

const CACHE_MS = 15_000;

/** Labels per session, the git lookups cached 15 s per folder (one tree can hold dozens of panes). */
export class Labeler {
  private cache = new Map<string, { at: number; project: string | null; branch: string | null }>();
  private now: () => number;
  private home: string;

  constructor(now: () => number = Date.now, home = os.homedir()) {
    this.now = now;
    this.home = home;
  }

  private where(cwd: string): { project: string | null; branch: string | null } {
    const hit = this.cache.get(cwd);
    if (hit && this.now() - hit.at < CACHE_MS) return hit;
    const root = repoRoot(cwd);
    const base = root ?? path.resolve(cwd);
    const project = base === this.home ? "~" : labelText(path.basename(base), 40) || null;
    const v = { at: this.now(), project, branch: root ? gitBranch(root) : null };
    if (this.cache.size > 500) this.cache.clear();
    this.cache.set(cwd, v);
    return v;
  }

  /** `name`: the pane name the user set in Clusty, it wins over the folder. */
  label(s: { title?: string | null; cwd?: string | null; name?: string | null }, tabTitle?: string | null): SessionLabel {
    const w = s.cwd && path.isAbsolute(s.cwd) ? this.where(s.cwd) : { project: null, branch: null };
    const project = labelText(s.name, 40) || w.project;
    const task = taskFromTitle(s.title, project) ?? taskFromTitle(tabTitle, project);
    return { task, project, branch: w.branch };
  }
}

/** Title and subtitle of a labeled alert (docs/attention.md section 2). Null when nothing is known. */
export function labelLines(l: SessionLabel): { title: string; subtitle: string } | null {
  const title = l.task ?? l.project;
  if (!title) return null;
  const sub = [l.task ? l.project : null, l.branch].filter((x): x is string => !!x);
  return { title, subtitle: labelText(sub.join(" · "), 120) };
}
