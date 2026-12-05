// The real agent for the bridge: Yap Lord (agent/) on top of the iTerm2 adapter.
// The server verifies every agent.approve signature (key kind vs tier, expiry, single use) and only
// then calls resolveApproval. This file only routes: it never treats anything as approved itself.
import { EventEmitter } from "node:events";
import path from "node:path";
import { createYapLord, type ApprovalAnswer, type ApprovalRequest, type YapLord, type YapLordOptions } from "../../../agent/src/index.ts";
import { paths } from "../config.ts";
import { log } from "../log.ts";
import { createTerminalControl } from "./adapter.ts";
import { createAgent as createEchoAgent } from "./echo.ts";
import type { Agent, AgentApproval, AgentApprovalCancel, AgentBrainState, AgentBriefing, AgentFactory, AgentHistory, AgentHost, AgentSource, PaneHookEvent } from "./types.ts";

export interface YapLordAgentOptions {
  /** Only these group names (plus tabs the agent creates) are visible and touchable. For live tests. */
  onlyGroups?: string[];
  model?: string;
  /** Replace createYapLord (tests). */
  createYapLordFn?: (opts: YapLordOptions) => YapLord;
  /** Replace the TerminalControl (tests). */
  terminals?: YapLordOptions["terminals"];
  workDir?: string;
  auditLogPath?: string | null;
  workerRoots?: string[];
  /** The user's name in Yap Lord's prompts (config.json `userName`). Default "the user". */
  userName?: string;
}

interface Waiting {
  resolve: (a: ApprovalAnswer) => void;
}

export class YapLordAgent extends EventEmitter implements Agent {
  private yap: YapLord;
  private waiting = new Map<string, Waiting>();

  constructor(host: AgentHost, opts: YapLordAgentOptions = {}) {
    super();
    const terminals = opts.terminals ?? (host.iterm
      ? createTerminalControl(host.iterm, { onlyGroups: opts.onlyGroups, log: (msg) => log.debug("agent terminal op", { msg }) })
      : null);
    if (!terminals) throw new Error("Yap Lord needs the iTerm2 client");
    const make = opts.createYapLordFn ?? createYapLord;
    const t0 = Date.now();
    this.yap = make({
      terminals,
      model: opts.model,
      workDir: opts.workDir ?? path.join(paths.home, "yaplord"),
      auditLogPath: opts.auditLogPath === undefined ? path.join(paths.logs, "agent-audit.log") : opts.auditLogPath,
      workerRoots: opts.workerRoots,
      userName: opts.userName,
      machineId: host.machineId,
      wantBrief: host.briefWanted,
      emit: (m) => {
        if (m.t === "agent.msg") this.emit("msg", { role: m.role, text: m.text, speak: m.speak, ...(m.seq === undefined ? {} : { seq: m.seq }), ...(m.terminalDerived ? { terminalDerived: true } : {}) });
        else if (m.t === "agent.item") this.emit("item", { threadId: m.threadId, item: m.item });
        else if (m.t === "agent.status") this.emit("status", { state: m.state, ...(m.detail ? { detail: m.detail } : {}), ...(m.brain ? { brain: m.brain } : {}) });
        else if (m.t === "agent.approval.cancel") this.cancel(m.approvalId, m.reason);
        else if (m.t === "agent.brief") this.emit("brief", m.brief satisfies AgentBriefing);
        else if (m.t === "agent.takeover") this.emit("takeover", { sessionId: m.sessionId, tabId: m.tabId, reason: m.reason, ...(m.chromeTabId !== undefined ? { chromeTabId: m.chromeTabId } : {}) });
      },
      requestApproval: (req) => this.request(req),
      log: (line) => log.info("yaplord", { line: line.slice(0, 300) }),
    });
    void this.yap.ready().then(
      () => log.info("yaplord prewarmed", { ms: Date.now() - t0, scope: opts.onlyGroups ?? null }),
      (e) => log.warn("yaplord prewarm failed", { err: String((e as Error)?.message ?? e).slice(0, 200) }),
    );
  }

  private request(req: ApprovalRequest): Promise<ApprovalAnswer> {
    const deny = { approvalId: req.approvalId, allow: false };
    if (req.signal.aborted) return Promise.resolve(deny);
    return new Promise<ApprovalAnswer>((resolve) => {
      this.waiting.set(req.approvalId, { resolve });
      req.signal.addEventListener("abort", () => this.finish(req.approvalId, false), { once: true });
      const a: AgentApproval = {
        approvalId: req.approvalId,
        summary: req.summary,
        action: { tool: req.tool, args: req.args },
        actionBytes: req.actionBytes,
        expiresAt: req.expiresAt,
        tier: req.tier,
        warnings: req.warnings,
        utterance: req.utterance,
        influencedByTerminalOutput: req.influencedByTerminalOutput,
        ...(req.readBack ? { readBack: req.readBack } : {}),
      };
      this.emit("approval", a);
    });
  }

  private finish(approvalId: string, allow: boolean): void {
    const w = this.waiting.get(approvalId);
    if (!w) return;
    this.waiting.delete(approvalId);
    w.resolve({ approvalId, allow });
  }

  private cancel(approvalId: string, reason: AgentApprovalCancel["reason"]): void {
    this.finish(approvalId, false);
    this.emit("approvalCancel", { approvalId, reason } satisfies AgentApprovalCancel);
  }

  say(text: string, source: AgentSource): Promise<void> {
    return this.yap.say(text, source);
  }

  /** Called by the server only after it verified the signature, key kind for the tier, expiry and single use. */
  resolveApproval(approvalId: string, allow: boolean): void {
    this.finish(approvalId, allow === true);
  }

  reset(): void {
    this.yap.reset();
  }

  history(before: number | undefined, limit: number | undefined): AgentHistory {
    return this.yap.history(before, limit) as AgentHistory;
  }

  markActive(): void {
    this.yap.markActive();
  }

  brief(): Promise<AgentBriefing> {
    return this.yap.brief();
  }

  hookEvent(ev: PaneHookEvent): void {
    this.yap.hookEvent?.(ev);
  }

  brain(): AgentBrainState {
    return this.yap.brain();
  }

  /** A settings change from an authenticated phone, audited by the agent and the server. No approval key: it runs nothing. */
  setBrain(choice: { provider: string; model?: string }): AgentBrainState {
    return this.yap.setBrain(choice);
  }

  stop(): void {
    this.yap.close();
    for (const id of [...this.waiting.keys()]) this.finish(id, false);
  }
}

/**
 * Agent selection. PAJAMA_AGENT=echo keeps the echo stub (tests). PAJAMA_AGENT_SCOPE=NAME[,NAME]
 * limits Yap Lord to those groups plus the tabs it creates. PAJAMA_AGENT_MODEL picks the model.
 * `cfg` carries config.json's `workerRoots` and `userName`, both optional.
 */
export function defaultAgentFactory(env: NodeJS.ProcessEnv = process.env, cfg: { workerRoots?: string[]; userName?: string } = {}): AgentFactory {
  if (env.PAJAMA_AGENT === "echo") return createEchoAgent;
  const onlyGroups = env.PAJAMA_AGENT_SCOPE ? env.PAJAMA_AGENT_SCOPE.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  return (host: AgentHost) => {
    try {
      return new YapLordAgent(host, { onlyGroups, model: env.PAJAMA_AGENT_MODEL || undefined, workerRoots: cfg.workerRoots, userName: cfg.userName });
    } catch (e) {
      log.error("yaplord failed to start, using the echo agent", { err: String((e as Error)?.message ?? e).slice(0, 200) });
      return createEchoAgent(host);
    }
  };
}
