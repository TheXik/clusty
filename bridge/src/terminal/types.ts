// Terminal-neutral shapes every backend speaks (iTerm2, tmux, the Clusty PTY holders) and the
// composite merges. The phone protocol is built from these, so a field here is a wire field.
// Moved out of iterm2/ (client.ts and ansi.ts re-export them for older imports).

export type ClaudeStatus = "working" | "idle" | "done" | "waiting" | string;

export interface TreeSession {
  id: string;
  title: string;
  cwd: string | null;
  job: string | null;
  cols: number;
  rows: number;
  claude: { status: ClaudeStatus; detail?: string } | null;
}

/** Which terminal source a tab or group lives in (set by the composite). */
export type TreeSource = "iterm2" | "tmux" | "pty";

export interface TreeTab {
  id: string;
  title: string;
  /** null for an ungrouped tab, always null on a backend without groups. */
  groupId: string | null;
  windowId: string;
  index: number;
  sessions: TreeSession[];
  /** The source this tab lives in. A tab moves only into a group of the same source. */
  source?: TreeSource;
  /** false: the bridge cannot raise this tab on the computer. Missing = true (old bridges). */
  canFocus?: boolean;
  /** The terminal app the tab is shown in, for people ("Ghostty", "iTerm2", "Windows Terminal",
   * "Background" for a session no window shows). Missing when unknown. */
  terminal?: string;
}

export interface TreeGroup {
  id: string;
  name: string;
  color: string | null;
  collapsed: boolean;
  windowId: string;
  /** Direct member tabs. A parent group whose tabs all sit in sub-groups has none. */
  tabIds: string[];
  /** The group this one is nested in (backends with nesting, one level deep). null = top-level. */
  parentId: string | null;
  /** The source this group lives in. */
  source?: TreeSource;
  /** This group's source nests groups one level deep. Missing = the machine-wide "groups.nest" feature. */
  canNest?: boolean;
}

export interface Tree {
  groups: TreeGroup[];
  tabs: TreeTab[];
}

/** A full repaint of one session's visible screen. */
export interface ScreenFrame {
  cols: number;
  rows: number;
  cursor: { x: number; y: number };
  ansi: string;
}

/**
 * A terminal capability error for the phone: `code` (E_UNSUPPORTED, E_SOURCE_MISMATCH, E_NOT_FOUND,
 * ...) and a plain sentence for people as the message, never prefixed with the code.
 */
export class TerminalError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

/** Session/tab/window/group ids are injected into invocation strings and argv, so they must be plain. */
export function isSafeId(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(s);
}

/** Strips control characters from names and titles. */
export function cleanLabel(s: string, max = 120): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, max);
}
