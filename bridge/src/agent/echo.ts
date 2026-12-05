// Placeholder agent: echoes what it hears. Replaced by the real Yap Lord later.
import { EventEmitter } from "node:events";
import type { Agent, AgentHost, AgentMsg, AgentSource, AgentStatus } from "./types.ts";

export class EchoAgent extends EventEmitter implements Agent {
  private host: AgentHost;

  constructor(host: AgentHost) {
    super();
    this.host = host;
  }

  say(text: string, source: AgentSource): void {
    this.emit("status", { state: "thinking" } satisfies AgentStatus);
    const tabs = this.host.tree().tabs.length;
    const reply: AgentMsg = { role: "agent", text: `Echo from ${source}: ${text} (${tabs} tabs open)`, speak: true };
    setImmediate(() => {
      this.emit("msg", reply);
      this.emit("status", { state: "idle" } satisfies AgentStatus);
    });
  }

  resolveApproval(_approvalId: string, _allow: boolean): void {
    // The echo agent never asks for approvals.
  }

  reset(): void {
    this.emit("status", { state: "idle" } satisfies AgentStatus);
  }
}

export function createAgent(host: AgentHost): Agent {
  return new EchoAgent(host);
}
