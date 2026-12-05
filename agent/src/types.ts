import type { Briefing } from './brief.ts';
import type { ThreadItem } from './thread.ts';

// Public types for Yap Lord. The bridge implements TerminalControl and wires
// emit/requestApproval to the WSS protocol (see PLAN.md "Protocol v1").

/** Keys the agent may press. Same names as protocol v1 `key`. */
export const KEYS = [
  'enter', 'esc', 'tab', 'shift-tab', 'ctrl-c', 'ctrl-d', 'ctrl-z', 'ctrl-l',
  'up', 'down', 'left', 'right', 'backspace', 'pgup', 'pgdn',
] as const;
export type Key = (typeof KEYS)[number];

export const CLAUDE_STATUSES = ['working', 'idle', 'done', 'waiting', 'error'] as const;
/** Bridge values outside this enum are mapped to null before the model sees them. */
export type ClaudeStatus = (typeof CLAUDE_STATUSES)[number] | null;

/** Same shape as the protocol v1 `tree` message (without `t`). */
export interface TerminalTree {
  groups: TerminalGroup[];
  tabs: TerminalTab[];
}

export interface TerminalGroup {
  id: string;
  name: string;
  color?: string;
  collapsed?: boolean;
  tabIds: string[];
  /** True when the group holds tmux integration tabs (its name comes from a program-writable tmux option). Unset = unknown = treated as true. */
  tmux?: boolean;
}

export interface TerminalTab {
  id: string;
  title: string;
  groupId: string | null;
  windowId?: string;
  index?: number;
  sessions: TerminalSession[];
}

export interface TerminalSession {
  id: string;
  title: string;
  cwd?: string;
  job?: string;
  /** The bridge may pass any string here. The agent maps it onto ClaudeStatus. */
  claude?: { status: ClaudeStatus | string; detail?: string } | null;
  /** Set by the bridge after resolving the foreground pid to the Claude Code binary. Required for kind "claude". */
  claudeVerified?: boolean;
}

export interface CreateTabOptions {
  /** Group to put the new tab in. null or undefined = ungrouped. */
  groupId?: string | null;
  /** Absolute working directory. */
  cwd?: string;
  /**
   * Program to run, as an argv array. Element 0 is the executable.
   * Never join it with plain spaces: if it has to go through a shell,
   * quote every element (see `shellJoin`).
   */
  command?: string[];
  title?: string;
}

export interface SendOptions {
  /**
   * The send was approved for a verified Claude Code tab. Re-read the session's job and pid
   * bypassing every cache right before sending, and throw an error with code "E_TARGET_CHANGED"
   * if it is no longer verified Claude (for example Claude exited and a shell took over).
   */
  requireClaude?: boolean;
}

/** Thrown by a TerminalControl when a fresh pre-send check fails. */
export class TargetChangedError extends Error {
  readonly code = 'E_TARGET_CHANGED';
  constructor() {
    super('target changed');
    this.name = 'TargetChangedError';
  }
}

/**
 * Everything Yap Lord can do to iTerm2. Implemented by the bridge.
 * Every method may throw. The error message is shown to the model, so keep it short
 * and never put terminal contents in it.
 */
export interface TerminalControl {
  /** Full tab and group tree, same data as the protocol `tree` message. */
  listTree(): Promise<TerminalTree>;
  /** Last `lines` lines of the session's screen plus scrollback, as plain text (ANSI may be left in, the agent strips it). */
  readScreenText(sessionId: string, lines: number): Promise<string>;
  /** Types text into the session. The agent has already stripped control characters. Must not append a newline. */
  sendText(sessionId: string, text: string, opts?: SendOptions): Promise<void>;
  /** Presses one named key in the session. */
  sendKey(sessionId: string, key: Key, opts?: SendOptions): Promise<void>;
  /** Opens a new tab. Returns the new tab id and the id of its first session. */
  createTab(opts: CreateTabOptions): Promise<{ tabId: string; sessionId: string }>;
  closeTab(tabId: string): Promise<void>;
  /**
   * Creates a group around existing tabs (iTerm2 cannot hold an empty group). `tabIds` is never
   * empty and the implementation must not open any tab of its own.
   */
  createGroup(opts: { name: string; color?: string; tabIds: string[] }): Promise<{ groupId: string }>;
  /** groupId null = ungroup. index = position inside the group (optional). */
  moveTab(opts: { tabId: string; groupId: string | null; index?: number }): Promise<void>;
  /**
   * Optional. A value that changes when a session id is reused by a new pane (tmux pane ids restart
   * with the tmux server): the shell pid on iTerm2, the tmux server pid on tmux. null = unknown.
   */
  paneGeneration?(sessionId: string): Promise<string | null>;
}

export type ApprovalToolName = 'send_to_terminal' | 'spawn_worker' | 'close_tab';
/** 1 = key-only to a Claude tab, 2 = normal, 3 = high risk (always carries a warning). */
export type ApprovalTier = 1 | 2 | 3;
export type SessionKind = 'claude' | 'shell' | 'other';

/**
 * What the user is asked to approve. Built entirely by the gate. The bridge sends it as
 * `agent.approval` (actionBytes base64) and answers only from a verified `agent.approve`.
 */
export interface ApprovalRequest {
  approvalId: string;
  tool: ApprovalToolName;
  /** Exact normalized arguments that run if approved. Also shown to the user. */
  args: Record<string, unknown>;
  /** UTF-8 of "pajama-action-v1\n" + tool + "\n" + stableStringify(args). The phone signs sha256 of these bytes. */
  actionBytes: Buffer;
  /** One line for the phone UI. */
  summary: string;
  tier: ApprovalTier;
  /** Risk flags. Every tier 3 request has at least one. */
  warnings: string[];
  /** The user utterance that started this turn. */
  utterance: string | null;
  /** True once the agent has read terminal-derived data in this session (sticky until reset). */
  influencedByTerminalOutput: boolean;
  /** ms epoch. No answer by then = deny. */
  expiresAt: number;
  /** Tier 1 and 2 only: the spoken implicit read-back ("Sending 'run tests' to api-server"). The approval is still required. */
  readBack?: string;
  /** Aborted on timeout, reset or close. The bridge should drop the card. */
  signal: AbortSignal;
}

export interface ApprovalAnswer {
  approvalId: string;
  allow: boolean;
}

/** @deprecated old name */
export type ApprovalAction = ApprovalRequest;

export type AgentState = 'listening' | 'thinking' | 'acting' | 'idle';

/** Messages Yap Lord emits. Shapes match protocol v1 server -> client frames. */
export type AgentServerMessage =
  /** terminalDerived: the sentence may carry terminal-derived text (a briefing line, any text of a turn that read terminal output). The bridge voices it only with a non-conversational TTS. */
  | { t: 'agent.msg'; role: 'agent'; text: string; speak: boolean; seq?: number; terminalDerived?: boolean }
  /** New or updated thread item (PLAN.md "Yap Lord thread and lieutenants"). */
  | { t: 'agent.item'; threadId: string; item: ThreadItem }
  /** `brain`: the brain answering (ROUND8 section C), on every status. */
  | { t: 'agent.status'; state: AgentState; detail?: string; brain?: { provider: 'claude' | 'openai' | 'gemini'; model: string } }
  | { t: 'agent.approval.cancel'; approvalId: string; reason: 'timeout' | 'reset' | 'closed' }
  /** The briefing changed state (ROUND5, debounced 2 s). The bridge adds `account` per item. */
  | { t: 'agent.brief'; brief: Briefing }
  /**
   * A pane turned needs_me/takeover (ROUND7 Part B item 3) AND ran a Claude in Chrome tool in the
   * last 5 min: the bridge offers that Chrome tab (chromeTabId when known) to the phone, rate limited
   * per pane. Code-built fields only. Without Claude in Chrome use only the briefing shows it.
   */
  | { t: 'agent.takeover'; sessionId: string; tabId: string; reason: 'sign_in' | 'captcha' | 'two_factor' | 'other'; chromeTabId?: number };

/** 'phone-talk' = hands-free talk mode: any speech near the phone, so it never vouches for text (gate). */
export type AgentSource = 'phone' | 'watch' | 'phone-talk';
