// What a watch-scoped connection may do. The iPhone opens one in the background, without Face ID,
// signed with its watch key, only to serve the paired Apple Watch. Everything else needs the
// Face ID identity key (a normal connection).
type Req = { t?: unknown; [k: string]: unknown };

/** Read-only requests plus the watch's own actions. Anything not listed is refused. */
const ALLOWED = new Set([
  "ping", "snapshot", "subscribe", "unsubscribe", "scrollback", "tab.account", "usage.get",
  "input", "key", "tab.create", "claude.start",
  "agent.say", "agent.approve", "agent.history", "agent.active", "agent.brain.get", "agent.brief.get",
  "voice.subscribe", "voice.stop", "stt",
]);

const HASH = /^[0-9a-f]{64}$/;
/** A quick reply: one line of at most 60 printable characters, then Enter (CustomReplies.maxLength). */
const REPLY = /^[^\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]{1,60}\r$/u;

/** The same vocabulary the iPhone's QuickReplyGate forwards, checked again here. */
function paneWriteRefusal(m: Req): string | null {
  if (m.requireClaude !== true) return "the watch can only answer a verified Claude";
  if (m.expect === "waiting") {
    if (typeof m.dialogHash !== "string" || !HASH.test(m.dialogHash)) return "the watch can only answer a verified Claude";
    if (m.t === "input" ? typeof m.text === "string" && /^[1-9]$/.test(m.text) : m.key === "esc") return null;
    return "the watch can only pick a prompt option or press Esc";
  }
  if (m.expect === "idle") {
    if (m.t === "input" ? typeof m.text === "string" && REPLY.test(m.text) : m.key === "esc" || m.key === "ctrl-c") return null;
    return "the watch can only send a quick reply";
  }
  return "the watch can only answer a verified Claude";
}

/** Null when allowed, else the reason. */
export function watchScopeRefusal(m: Req): string | null {
  const t = typeof m.t === "string" ? m.t : "";
  if (!ALLOWED.has(t)) return `${t || "this"} needs Face ID on the iPhone`;
  // Pane writes only into a verified Claude in the state the watch saw (quick replies, Stop, Exit).
  if (t === "input" || t === "key") return paneWriteRefusal(m);
  // New tabs only start Claude, never a command or another CLI.
  if (t === "tab.create" && (m.claude !== true || m.command != null || m.profile != null || (m.provider != null && m.provider !== "claude"))) {
    return "the watch can only open a Claude tab";
  }
  // Watch key only, so tier 3 stays on the iPhone's Face ID approval key.
  if (t === "agent.approve" && m.key !== "watch") return "the watch approves with its own key";
  return null;
}
