// `kind` per session in the tree the phone and watch see. iTerm2's claude status can be stale
// (a zsh tab keeps the last status of a Claude that exited), so `claude` is only passed on for
// sessions whose foreground process Provenance verified as the Claude Code binary.
import type { Tree, TreeSession } from "../terminal/types.ts";
import { screenShowsDialog } from "../../../agent/src/tools.ts";
import { parseDialog } from "./dialog.ts";

export type SessionKind = "claude" | "shell" | "other";
export type KindedSession = TreeSession & { kind: SessionKind };
/** Groups without a color (a tmux session with no @pajama_color, an iTerm2 group with none) go out in
 * the palette's gray: phones before 2026-11-19 fail the whole tree on a null color. */
export const DEFAULT_GROUP_COLOR = "#8e8e93";
export type KindedGroup = Omit<Tree["groups"][number], "color"> & { color: string };
export interface KindedTree { groups: KindedGroup[]; tabs: (Omit<Tree["tabs"][number], "sessions"> & { sessions: KindedSession[] })[] }

const SHELLS = new Set(["zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "pwsh", "login"]);

export function isShellJob(job: string | null | undefined): boolean {
  if (!job) return false;
  return SHELLS.has(job.replace(/^-/, "").split("/").pop()!.toLowerCase());
}

/** Job names that claim to be Claude Code (same rule as the agent's Provenance). */
export function claimsClaudeJob(job: string | null | undefined): boolean {
  return !!job && (job === "claude" || /^\d+\.\d+\.\d+$/.test(job));
}

/**
 * Why `claude` must not be typed into a session, or null. `job` is the fresh jobName. `shell` are
 * kernel facts about the job: only the tab's own interactive shell (direct child of iTerm2's root
 * process, same uid as the bridge) gets it. A bash script at `read`, a nested shell or `sudo -s`
 * also have a shell job name, but the keys would land in the wrong place there.
 */
export function claudeStartRefusal(
  job: string | null | undefined,
  shell?: { isTabShell: boolean; inFront: boolean; sameUser: boolean } | null,
): { code: string; message: string } | null {
  if (claimsClaudeJob(job)) return { code: "E_ALREADY_CLAUDE", message: "E_ALREADY_CLAUDE: Claude is already running in this session" };
  if (!isShellJob(job)) return { code: "E_NOT_SHELL", message: `E_NOT_SHELL: the session is running ${job ? "another program" : "an unknown program"}, not a shell` };
  if (shell === undefined) return null;
  if (shell && shell.isTabShell && !shell.inFront) return { code: "E_NOT_SHELL", message: "E_NOT_SHELL: another program is running in front of the shell (Claude may be starting)" };
  if (!shell || !shell.isTabShell) return { code: "E_NOT_SHELL", message: "E_NOT_SHELL: this is a script or a nested shell, not the tab's own shell" };
  if (!shell.sameUser) return { code: "E_NOT_SHELL", message: "E_NOT_SHELL: the shell runs as another user" };
  return null;
}

const RECHECK_MS = 10_000;

export class SessionKinds {
  private verdict = new Map<string, { job: string; ok: boolean; at: number }>();
  private pending = new Set<string>();
  private isClaude: (sessionId: string, job: string) => Promise<boolean>;
  private onChange: () => void;
  private now: () => number;

  constructor(isClaude: (sessionId: string, job: string) => Promise<boolean>, onChange: () => void, now: () => number = Date.now) {
    this.isClaude = isClaude;
    this.onChange = onChange;
    this.now = now;
  }

  /** Synchronous. Unverified Claude claims show as "other" with claude:null until the check lands (fails closed). */
  kindOf(s: TreeSession): SessionKind {
    if (claimsClaudeJob(s.job)) {
      const v = this.verdict.get(s.id);
      if (!v || v.job !== s.job || this.now() - v.at > RECHECK_MS) this.check(s.id, s.job!);
      return v && v.job === s.job && v.ok ? "claude" : "other";
    }
    return isShellJob(s.job) ? "shell" : "other";
  }

  annotate(tree: Tree): KindedTree {
    const live = new Set<string>();
    const out: KindedTree = {
      groups: tree.groups.map((g) => ({ ...g, color: g.color ?? DEFAULT_GROUP_COLOR })),
      tabs: tree.tabs.map((t) => ({
        ...t,
        sessions: t.sessions.map((s) => {
          live.add(s.id);
          const kind = this.kindOf(s);
          return { ...s, kind, claude: kind === "claude" ? s.claude : null };
        }),
      })),
    };
    for (const id of this.verdict.keys()) if (!live.has(id)) this.verdict.delete(id);
    return out;
  }

  private check(sessionId: string, job: string): void {
    if (this.pending.has(sessionId)) return;
    this.pending.add(sessionId);
    this.isClaude(sessionId, job).catch(() => false).then((ok) => {
      this.pending.delete(sessionId);
      const prev = this.verdict.get(sessionId);
      this.verdict.set(sessionId, { job, ok, at: this.now() });
      if (!prev || prev.ok !== ok || prev.job !== job) this.onChange();
    });
  }
}

/**
 * `input`/`key` with `requireClaude:true`: the target must be verified Claude Code right now
 * (fresh check, no cache), else nothing is written. Fails closed, a check error counts as "no".
 */
export async function claudeTargetOk(isClaudeFresh: (sessionId: string) => Promise<boolean>, sessionId: string, requireClaude: unknown): Promise<boolean> {
  if (requireClaude !== true) return true;
  try { return (await isClaudeFresh(sessionId)) === true; } catch { return false; }
}

export type ExpectState = "idle" | "waiting";

export function isExpect(v: unknown): v is ExpectState {
  return v === "idle" || v === "waiting";
}

/**
 * `expect` on input/key (with requireClaude): the state the watch showed the user must still be the
 * state now. working/idle/done = "idle". "waiting" status, or a permission dialog on a fresh screen
 * read (the agent's own regex) = "waiting". An unreadable or unknown state is a mismatch (fails closed).
 */
export async function claudeStateMatches(
  fresh: { status: () => Promise<string | null>; screen: () => Promise<string> },
  expect: ExpectState,
): Promise<{ ok: boolean; now: ExpectState | "unknown" }> {
  let status: string | null;
  let screen: string;
  try { [status, screen] = await Promise.all([fresh.status(), fresh.screen()]); } catch { return { ok: false, now: "unknown" }; }
  // "waiting" needs BOTH signals: Claude reports waiting AND an answerable dialog is on screen.
  // Any disagreement (status waiting without a dialog, or dialog-like text while not waiting, e.g.
  // a fake menu printed by a program) is "unknown", which never matches (fails closed).
  const dialog = parseDialog(screen) !== null;
  const looksLikeDialog = dialog || screenShowsDialog(screen);
  let now: ExpectState | "unknown";
  if (status === "waiting") now = dialog ? "waiting" : "unknown";
  else if (status === "working" || status === "idle" || status === "done") now = looksLikeDialog ? "unknown" : "idle";
  else now = "unknown";
  return { ok: now === expect, now };
}

/**
 * Wire rule for input/key: `expect` only with requireClaude, and requireClaude only WITH a valid
 * `expect` (E_EXPECT_REQUIRED). The agent's own path (adapter) does not go through this.
 */
export function checkClaudeOpts(requireClaude: unknown, expect: unknown, dialogHash?: unknown): { code?: string; message: string } | null {
  if (expect !== undefined && (requireClaude !== true || !isExpect(expect))) {
    return { message: 'expect must be "idle" or "waiting" and needs requireClaude:true' };
  }
  if (requireClaude === true && !isExpect(expect)) {
    return { code: "E_EXPECT_REQUIRED", message: 'E_EXPECT_REQUIRED: requireClaude needs expect "idle" or "waiting"' };
  }
  if (expect === "waiting" && !(typeof dialogHash === "string" && /^[0-9a-f]{64}$/i.test(dialogHash))) {
    return { code: "E_DIALOG_HASH_REQUIRED", message: "E_DIALOG_HASH_REQUIRED: expect waiting needs dialogHash (hex sha256 of the normalized dialog)" };
  }
  if (expect !== "waiting" && dialogHash !== undefined) return { message: "dialogHash only goes with expect waiting" };
  return null;
}

/** Runs tasks per key strictly one after another (check + write of one input never interleaves with another). */
export class SessionLocks {
  private tails = new Map<string, Promise<void>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const result = prev.then(fn);
    const tail = result.then(() => {}, () => {});
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    return result;
  }

  get size(): number { return this.tails.size; }
}

/** After an accepted dialog answer the screen needs a moment, a second answer inside this window is refused. */
export const DIALOG_ANSWER_COOLDOWN_MS = 1000;
