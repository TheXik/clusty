// The terminal backend seam: everything the server, frame streamer, provenance and Yap Lord's
// adapter need from a terminal host. ITerm (macOS, iTerm2 API) and TmuxBackend (Linux) implement
// all of it. A TerminalSource is the smaller core a source must have: CompositeBackend
// (terminal/composite.ts) merges several sources into one TerminalBackend and answers a missing
// capability with a clear error. The Clusty PTY holders (pty/backend.ts) keep their groups in the
// bridge's own store, so every source has groups now.
import type { EventEmitter } from "node:events";
import type { ScreenFrame, Tree, TreeGroup, TreeSession, TreeTab } from "./terminal/types.ts";

/** Session variables every backend answers. Unknown or unreadable ones come back null. */
export type SessionVar = "jobName" | "jobPid" | "pid" | "path" | "tty";

export interface CreateTabOpts { windowId?: string; groupId?: string; cwd?: string; command?: string; profile?: string }

/**
 * The core every source implements. Events: "tree" (Tree), "screen" (sessionId), "connected",
 * "disconnected". Ids are the source's own (the composite prefixes them).
 */
export interface TerminalSource extends EventEmitter {
  readonly tree: Tree;
  readonly connected: boolean;
  /** Why the source cannot connect (shown to the phone), or null. */
  readonly permissionProblem: string | null;
  start(): Promise<void>;
  stop(): void;
  relist(): Promise<void>;
  findTab(tabId: string): TreeTab | undefined;
  findGroup(groupId: string): TreeGroup | undefined;
  findSession(sessionId: string): TreeSession | undefined;

  /** Fresh (uncached) session variables, in the order asked. */
  sessionVars(sessionId: string, names: SessionVar[], timeoutMs?: number): Promise<unknown[]>;
  /** Fresh Claude status of the session, or null. */
  freshStatus(sessionId: string): Promise<string | null>;
  /** Fresh plain text of the visible screen. */
  freshScreenText(sessionId: string): Promise<string>;
  /** Full repaint of the visible screen. */
  screenFrame(sessionId: string): Promise<ScreenFrame>;
  /** The last `count` lines (scrollback plus screen), plain text and SGR-styled, untrimmed. */
  trailingLines(sessionId: string, count: number): Promise<{ text: string; ansi: string }[]>;
  subscribeScreen(sessionId: string): Promise<void>;
  unsubscribeScreen(sessionId: string): Promise<void>;

  /** Exact bytes to the session's input. */
  sendText(sessionId: string, text: string): Promise<void>;
  createTab(o: CreateTabOpts): Promise<{ tabId: string; sessionId: string; windowId: string }>;
  closeTab(tabId: string): Promise<void>;
  renameTab(tabId: string, title: string): Promise<void>;
  focusTab(tabId: string): Promise<void>;
  /** Root process pid of each session, for mapping listening ports to tabs. */
  sessionPids(): Promise<Map<number, string>>;

  // ---------- optional capabilities ----------
  /** Moves a tab into a group (null = ungroup) and/or to an index. Absent = tabs cannot move. */
  moveTab?(tabId: string, groupId: string | null | undefined, index?: number): Promise<void>;
  /** Names one pane (session) on the terminal side. Absent = the name stays on the bridge only. */
  renameSession?(sessionId: string, name: string): Promise<void>;
  /** Groups. Absent = the source has no groups (its tabs are always ungrouped). */
  createGroup?(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }>;
  renameGroup?(groupId: string, name: string): Promise<void>;
  colorGroup?(groupId: string, color: string): Promise<void>;
  deleteGroup?(groupId: string): Promise<void>;
  /** Whether groups can nest (one level, iTerm2 protocol 1.24+). Absent = no. */
  readonly nestedGroups?: boolean;
  setGroupParent?(groupId: string, parentId: string | null): Promise<void>;
  /** Tabs whose group name a program can set. null = unknown = all. Absent = none (no groups). */
  programNamedTabs?(): Promise<Set<string> | null>;
  /** The terminal a tab lives in, for people ("Ghostty"). Absent or null = the source's own name. */
  terminalLabel?(tabId: string): string | null;
}

/** The full surface the server consumes: a source with every capability (the composite answers them). */
export interface TerminalBackend extends TerminalSource {
  moveTab(tabId: string, groupId: string | null | undefined, index?: number): Promise<void>;
  renameSession?(sessionId: string, name: string): Promise<void>;
  createGroup(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }>;
  readonly nestedGroups: boolean;
  setGroupParent(groupId: string, parentId: string | null): Promise<void>;
  renameGroup(groupId: string, name: string): Promise<void>;
  colorGroup(groupId: string, color: string): Promise<void>;
  deleteGroup(groupId: string): Promise<void>;
  programNamedTabs(): Promise<Set<string> | null>;
}
