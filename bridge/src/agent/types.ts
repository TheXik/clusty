// Seam for Yap Lord. The server owns transport and security (approval signatures are verified
// in the server before resolveApproval is called). An agent only sees text and emits events.
import type { EventEmitter } from "node:events";
import type { TerminalBackend } from "../backend.ts";
import type { Tree } from "../terminal/types.ts";
import type { PaneHookEvent } from "../../../agent/src/hookstate.ts";

export type { PaneHookEvent };

/** "phone-talk" = hands-free talk mode on the phone (the gate never treats it as dictation). */
export type AgentSource = "phone" | "watch" | "phone-talk";
export type AgentState = "listening" | "thinking" | "acting" | "idle";

/** agent.msg. `seq` = the thread item the text belongs to. */
/** `terminalDerived`: may carry terminal-derived text, voiced only by a non-conversational TTS. Bridge-internal, never sent to a phone. */
export interface AgentMsg { role: "agent"; text: string; speak: boolean; seq?: number; terminalDerived?: boolean }
/** agent.item: a new or updated thread item (PLAN.md "Yap Lord thread and lieutenants"). */
export interface AgentItem { threadId: string; item: { seq: number; at: number; kind: string } & Record<string, unknown> }
/** agent.history reply. */
export interface AgentHistory { threadId: string | null; items: AgentItem["item"][]; more: boolean }
/** The brain answering (ROUND8 section C). */
export interface AgentBrain { provider: "claude" | "openai" | "gemini"; model: string }
/** agent.status. `brain` rides on every status. */
export interface AgentStatus { state: AgentState; detail?: string; brain?: AgentBrain }
/**
 * agent.brain.get reply and agent.brain.set reply. `needsKey`: the key file is missing or refused,
 * that brain cannot be selected. `keyFile` (home-relative) and `keyProblem` are for the "add key" help.
 * Never a key.
 */
export interface AgentBrainState {
  current: AgentBrain;
  available: Array<AgentBrain & { needsKey: boolean; keyFile?: string; keyProblem?: string }>;
}
/**
 * agent.approval (PLAN.md "Approvals v1"). Built by the agent's gate. `actionBytes` are the exact
 * bytes the phone must show and sign over (sha256 of them goes into the approval signature), the
 * server base64-encodes them on the wire. `tier` decides which key may sign (watch key only <= 2),
 * the server must take it from here, never from the client.
 */
export interface AgentApproval {
  approvalId: string;
  summary: string;
  action: { tool: string; args: unknown };
  actionBytes: Buffer;
  expiresAt: number;
  tier: 1 | 2 | 3;
  warnings: string[];
  utterance: string | null;
  influencedByTerminalOutput: boolean;
  /** Tier 1 and 2 only: the spoken implicit read-back (ROUND7 item 6). Optional on the wire. The approval is still required. */
  readBack?: string;
}

/** agent.approval.cancel: the request was withdrawn (timeout, reset, close). Drop the card and the pending entry. */
export interface AgentApprovalCancel {
  approvalId: string;
  reason: "timeout" | "reset" | "closed";
}

/** ROUND5 briefing item (docs/ROUND5.md section 2). `account` is added by the server. */
export interface AgentBriefItem {
  tabId: string;
  sessionId: string;
  title: string;
  folder: string;
  account?: string;
  status: "waiting" | "working" | "idle" | "done" | "gone";
  /** ROUND7: why a "waiting" item needs Lukáš. Optional, old phones ignore it. */
  reason?: "permission" | "question" | "review" | "stalled" | "takeover";
  /** Local path of a finished hand-off's result file. The server never sends it. */
  evidence?: string;
  task: { text: string; from: "yaplord" | "unknown"; at: number } | null;
  needs: string | null;
  doing: string | null;
  updatedAt: number;
}
/** agent.brief.get reply and agent.brief push body. */
export interface AgentBriefing { generatedAt: number; headline: string; items: AgentBriefItem[] }

/** A pane needs a browser takeover (ROUND7 Part B item 3). The server offers the tab Claude drives. */
export interface AgentTakeover { sessionId: string; tabId: string; reason: "sign_in" | "captcha" | "two_factor" | "other"; /** The Chrome tab Claude in Chrome named, when known. */ chromeTabId?: number }

/** What the bridge gives an agent. */
export interface AgentHost {
  tree(): Tree;
  /** The live iTerm2 client. Yap Lord drives it through bridge/src/agent/adapter.ts. */
  iterm?: TerminalBackend;
  /** hello.machine.id, stored with every hand-off in the ledger. Empty before the server started. */
  machineId?: () => string;
  /** True while at least one authenticated client asked for briefings (agent.brief.get). */
  briefWanted?: () => boolean;
}

/**
 * Events: "msg" (AgentMsg), "item" (AgentItem), "status" (AgentStatus), "approval" (AgentApproval),
 * "approvalCancel" (AgentApprovalCancel), "brief" (AgentBriefing, debounced 2 s).
 * The server broadcasts them to every authenticated client.
 */
export interface Agent extends EventEmitter {
  say(text: string, source: AgentSource): void | Promise<void>;
  /** Called only after the server verified the device signature, expiry and single use. */
  resolveApproval(approvalId: string, allow: boolean): void;
  reset(): void;
  /** The persistent thread, oldest first. Agents without one leave it out. */
  history?(before: number | undefined, limit: number | undefined): AgentHistory;
  /** A client has the Yap Lord screen open: keeps background screen summaries running for 15 min. */
  markActive?(): void;
  /** The briefing (ROUND5). Agents without one leave it out, and the bridge then omits the "brief" feature. */
  brief?(): Promise<AgentBriefing>;
  /** A Claude Code hook event mapped to a pane (ROUND7). Agents without hook state leave it out. Emits "takeover" (AgentTakeover). */
  hookEvent?(ev: PaneHookEvent): void;
  /** The current brain and the choices (ROUND8 section C). Agents without brains leave it out. */
  brain?(): AgentBrainState;
  /** Switch the brain. Throws an error with `code` E_UNKNOWN_BRAIN, E_BAD_MODEL or E_NEEDS_KEY. */
  setBrain?(choice: { provider: string; model?: string }): AgentBrainState;
  stop?(): void;
}

export type AgentFactory = (host: AgentHost) => Agent;
