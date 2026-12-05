// Hook events from Claude Code (ROUND7 item 1). bridge/src/hooks/claude-hook.mjs sends one JSON line
// per event over a unix socket at <PAJAMA_HOME>/hooks/hooks.sock. The socket is 0600 in a 0700
// folder owned by the bridge's user, so only that user (and root) can connect. Node cannot read the
// peer uid of a unix socket, so the file mode and the folder are the gate, checked at start and
// again every 30 s. Nothing listens on TCP.
//
// Hook input is untrusted (it carries model and program text): every field is validated, free text
// is sanitized and secret-redacted with the agent's helpers and capped, a connection may send at
// most 16 KB in 2 s, and events are rate limited. Nothing the line says about processes is
// believed: the bridge asks the kernel which process holds the other end of the connection
// (hooks/peer.ts), checks that it runs the installed, hash-pinned hook copy, and reads its parent
// pid itself. An event counts only when it maps to a pane and that parent is exactly the pane's
// verified Claude Code (so a nested `claude -p` that inherited the pane's environment never speaks
// for it, and a same-user process that forges a line is never the hook's parent's child). SessionEnd alone may come after Claude
// left: it is passed on unverified and the agent accepts it only for the session it already knows.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { cleanHookText, HOOK_EVENTS, type HookProvider, LAST_MESSAGE_MAX, MESSAGE_MAX, NOTIFICATION_TYPES, type PaneHookEvent } from "../../../agent/src/hookstate.ts";
import type { TerminalBackend } from "../backend.ts";

export const MAX_LINE = 16 * 1024;
const CONN_TIMEOUT_MS = 2000;
const MAX_CONNS = 16;
/** Token bucket: 20 events per second, bursts of 40. */
const RATE = 20;
const BURST = 40;
/** A hook timestamp further off than this from the receive time is replaced by the receive time. */
const MAX_SKEW_MS = 60_000;

/** Claude in Chrome's MCP tools. Only their PreToolUse may name a Chrome tab. */
export const CHROME_PREFIX = "mcp__claude-in-chrome__";
const PERMISSION_MODES = new Set(["default", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"]);

/** The hook script's line, validated. Free text sanitized and redacted. */
export interface HookLine {
  event: PaneHookEvent["event"];
  claudeSessionId: string;
  cwd?: string;
  iterm?: string;
  tmuxPane?: string;
  tmuxServer?: number;
  tty?: string;
  /** CLUSTY_SESSION_ID of a Clusty PTY holder ("Any terminal"): 16 hex, a claim checked against the holder's pids. */
  clusty?: string;
  /** The sender's own pid, a claim checked against the kernel before anything else. */
  pid?: number;
  notificationType?: PaneHookEvent["notificationType"];
  message?: string;
  lastMessage?: string;
  permissionMode?: PaneHookEvent["permissionMode"];
  /** PreToolUse and PostToolUse: the tool name token only. */
  toolName?: string;
  /** PreToolUse of a Claude in Chrome tool: the Chrome tab id it drives. */
  chromeTabId?: number;
  /** Set only by agent-hook.mjs (ROUND8 B, Any terminal): which CLI sent it. Absent = Claude Code. */
  provider?: LineProvider;
  /** The model the CLI reports in its hook input (Codex `model`, agy `modelName`), a plain token. */
  model?: string;
  ts: number;
}

/** CLIs that send lines through agent-hook.mjs. Amp has no hooks (the bridge reads its PTY stream). */
export const LINE_PROVIDERS = ["codex", "agy", "gemini", "opencode", "aider"] as const;
export type LineProvider = Exclude<HookProvider, "amp">;
/**
 * CLIs without a Provenance install check (OpenCode, Aider): their lines count only through a Clusty
 * PTY holder, whose own pids the hook's parent must be.
 */
export const PTY_ONLY_PROVIDERS: ReadonlySet<string> = new Set(["opencode", "aider"]);

/** Parses one line from the socket. Null when anything required is missing or malformed. */
export function parseHookLine(line: string, now = Date.now()): HookLine | null {
  if (line.length > MAX_LINE) return null;
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.v !== 1) return null;
  if (!(HOOK_EVENTS as readonly string[]).includes(String(r.event))) return null;
  const sid = typeof r.sessionId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(r.sessionId) ? r.sessionId : null;
  if (!sid) return null;
  const out: HookLine = { event: r.event as HookLine["event"], claudeSessionId: sid, ts: now };
  const ts = Number(r.ts);
  if (Number.isFinite(ts) && Math.abs(ts - now) <= MAX_SKEW_MS) out.ts = Math.floor(ts);
  if (typeof r.cwd === "string" && r.cwd.startsWith("/")) out.cwd = cleanHookText(r.cwd, 1024);
  if (typeof r.iterm === "string" && /^w\d{1,4}t\d{1,4}p\d{1,4}:[0-9A-Fa-f-]{36}$/.test(r.iterm)) out.iterm = r.iterm;
  if (typeof r.tmuxPane === "string" && /^%\d{1,6}$/.test(r.tmuxPane)) out.tmuxPane = r.tmuxPane;
  if (Number.isInteger(r.tmuxServer) && (r.tmuxServer as number) > 1) out.tmuxServer = r.tmuxServer as number;
  if (typeof r.tty === "string" && /^(ttys\d{1,4}|pts\/\d{1,4})$/.test(r.tty)) out.tty = r.tty;
  if (typeof r.clusty === "string" && /^[0-9a-f]{16}$/.test(r.clusty)) out.clusty = r.clusty;
  if (Number.isInteger(r.pid) && (r.pid as number) > 1) out.pid = r.pid as number;
  if (out.event === "Notification") {
    const nt = String(r.notificationType ?? "");
    out.notificationType = (NOTIFICATION_TYPES as readonly string[]).includes(nt) ? nt as HookLine["notificationType"] : "other";
    if (typeof r.message === "string") { const m = cleanHookText(r.message, MESSAGE_MAX); if (m) out.message = m; }
  }
  if (out.event === "Stop" && typeof r.lastMessage === "string") { const m = cleanHookText(r.lastMessage, LAST_MESSAGE_MAX); if (m) out.lastMessage = m; }
  if (typeof r.permissionMode === "string" && PERMISSION_MODES.has(r.permissionMode)) out.permissionMode = r.permissionMode as HookLine["permissionMode"];
  if ((out.event === "PreToolUse" || out.event === "PostToolUse") && typeof r.toolName === "string" && /^[A-Za-z][A-Za-z0-9_]{0,39}(?:__[A-Za-z0-9_-]{1,40}){0,2}$/.test(r.toolName)) out.toolName = r.toolName;
  if ((LINE_PROVIDERS as readonly unknown[]).includes(r.provider)) {
    out.provider = r.provider as LineProvider;
    if (typeof r.model === "string" && /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,63}$/.test(r.model)) out.model = r.model;
    // Only Claude's own hooks may name a Claude in Chrome tool (a browser takeover starts from it).
    if (out.toolName?.startsWith(CHROME_PREFIX)) delete out.toolName;
  } else if (r.provider !== undefined) return null;
  if (!out.provider && out.event === "PreToolUse" && out.toolName?.startsWith(CHROME_PREFIX) && Number.isInteger(r.chromeTabId) && (r.chromeTabId as number) >= 0 && (r.chromeTabId as number) < 2 ** 31) out.chromeTabId = r.chromeTabId as number;
  return out;
}

export interface PaneMapDeps {
  backend: Pick<TerminalBackend, "tree" | "findSession" | "sessionVars">;
  kind: "iterm2" | "tmux" | "pty";
  provenance: {
    isClaude(sessionId: string, job: string | null | undefined): Promise<boolean>;
    verifiedPid(sessionId: string): number | null;
    /** ROUND8 B: the verified CLI of a pane (Codex, agy), for agent-hook.mjs lines. */
    agentOf?(sessionId: string, job: string | null | undefined): Promise<string | null>;
    verifiedAgentPid?(sessionId: string, provider: string): number | null;
  };
  /** The tty of a session ("ttys003", "pts/2"), or null. */
  ttyOf?: (sessionId: string) => Promise<string | null>;
  /**
   * A Clusty PTY holder by its CLUSTY_SESSION_ID: the bridge session id and the pids the hook's
   * parent may be (the process the holder spawned, and the kernel's foreground process of its pty,
   * read fresh). Null when no live holder has that id.
   */
  pty?: (clustyId: string) => Promise<{ sessionId: string; pids: number[] } | null>;
}

/**
 * The bridge session id of the pane the hook ran in, and whether the hook's parent is that pane's
 * verified Claude. iTerm2: ITERM_SESSION_ID's UUID. tmux: TMUX_PANE, only when the hook's tmux
 * server is the bridge's own. Else the tty. Null when no pane matches.
 */
export async function mapToPane(ev: HookLine, d: PaneMapDeps, peerParent?: number | null): Promise<{ sessionId: string; verified: boolean } | null> {
  let sid: string | null = null;
  /** Set for a Clusty PTY session: the hook's parent must be one of these, on top of every other check. */
  let holderPids: number[] | null = null;
  // The id is only a claim (any process can set the variable): it picks the session, the parent
  // check below against the holder's real pids decides. An id no live holder has (inherited by a
  // tmux or a shell that outlived its holder) falls through to the other ids.
  const p = ev.clusty && d.pty ? await d.pty(ev.clusty).catch(() => null) : null;
  if (p) {
    sid = p.sessionId;
    holderPids = p.pids.filter((x) => Number.isInteger(x) && x > 1);
  } else if (PTY_ONLY_PROVIDERS.has(ev.provider ?? "")) {
    return null;
  } else if (d.kind === "iterm2" && ev.iterm) {
    const uuid = ev.iterm.slice(ev.iterm.indexOf(":") + 1);
    sid = d.backend.findSession(uuid) ? uuid : d.backend.tree.tabs.flatMap((t) => t.sessions).find((s) => s.id.toLowerCase() === uuid.toLowerCase())?.id ?? null;
  } else if (d.kind === "tmux" && ev.tmuxPane) {
    const cand = `p${ev.tmuxPane.slice(1)}`;
    if (!d.backend.findSession(cand) || !ev.tmuxServer) return null;
    // %7 of another tmux server is another pane: the server pid must be ours.
    const [server] = await d.backend.sessionVars(cand, ["pid"], 3000).catch(() => [null]);
    if (Number(server) !== ev.tmuxServer) return null;
    sid = cand;
  } else if (ev.tty && d.ttyOf) {
    const want = ev.tty.replace(/^\/dev\//, "");
    for (const s of d.backend.tree.tabs.flatMap((t) => t.sessions)) {
      const t = await d.ttyOf(s.id).catch(() => null);
      if (t && t.replace(/^\/dev\//, "") === want) { sid = s.id; break; }
    }
  }
  if (!sid) return null;
  const job = d.backend.findSession(sid)?.job ?? null;
  let verified = false;
  const holderOk = holderPids === null || (!!peerParent && holderPids.includes(peerParent));
  if (ev.provider && PTY_ONLY_PROVIDERS.has(ev.provider)) {
    // OpenCode and Aider: no install check exists for them, the holder's pid is the whole proof.
    return { sessionId: sid, verified: holderPids !== null && holderOk };
  }
  if (!holderOk) return { sessionId: sid, verified: false };
  if (ev.provider) {
    // Codex or agy: the hook's parent must be exactly the pane's verified CLI of that provider.
    if (peerParent && d.provenance.agentOf && d.provenance.verifiedAgentPid && (await d.provenance.agentOf(sid, job)) === ev.provider) {
      const vp = d.provenance.verifiedAgentPid(sid, ev.provider);
      verified = vp !== null && peerParent === vp;
    }
    return { sessionId: sid, verified };
  }
  if (peerParent && await d.provenance.isClaude(sid, job)) {
    // peerParent is the parent of the kernel-verified peer, read with ps, never from the line.
    // Exec form (what `pajama hooks install` writes): the hook's parent IS the pane's Claude. No
    // step up is allowed: a nested `claude -p` started by that Claude is its child, so accepting a
    // grandchild would let it speak for the pane.
    const vp = d.provenance.verifiedPid(sid);
    verified = vp !== null && peerParent === vp;
  }
  return { sessionId: sid, verified };
}

/** The agent-side event for a mapped line. */
export function toPaneEvent(ev: HookLine, pane: { sessionId: string; verified: boolean }): PaneHookEvent {
  return {
    sessionId: pane.sessionId, claudeSessionId: ev.claudeSessionId, event: ev.event, ts: ev.ts, verified: pane.verified,
    ...(ev.notificationType ? { notificationType: ev.notificationType } : {}),
    ...(ev.message ? { message: ev.message } : {}),
    ...(ev.lastMessage ? { lastMessage: ev.lastMessage } : {}),
    ...(ev.permissionMode ? { permissionMode: ev.permissionMode } : {}),
    ...(ev.toolName ? { toolName: ev.toolName } : {}),
    ...(ev.chromeTabId !== undefined ? { chromeTabId: ev.chromeTabId } : {}),
    ...(ev.provider ? { provider: ev.provider } : {}),
  };
}

export class HookSocketError extends Error {}

/**
 * Makes `dir` a 0700 folder owned by this user and checks a socket path in it is free. A live
 * socket (another bridge on the same PAJAMA_HOME) is never taken over, a stale one is removed, any
 * other file there is refused.
 */
export async function prepareSocket(socketPath: string): Promise<void> {
  const dir = path.dirname(socketPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!st.isDirectory() || st.isSymbolicLink() || (uid !== undefined && st.uid !== uid)) throw new HookSocketError("the hooks folder is not a plain folder of this user");
  fs.chmodSync(dir, 0o700);
  let cur: fs.Stats | null = null;
  try { cur = fs.lstatSync(socketPath); } catch { return; }
  if (!cur.isSocket()) throw new HookSocketError("something that is not a socket sits at the hooks socket path, left alone");
  const live = await new Promise<boolean>((resolve) => {
    const c = net.createConnection(socketPath);
    c.once("connect", () => { c.destroy(); resolve(true); });
    c.once("error", () => resolve(false));
    c.setTimeout(500, () => { c.destroy(); resolve(false); });
  });
  if (live) throw new HookSocketError("another bridge already listens on the hooks socket");
  fs.unlinkSync(socketPath);
}

export interface HookServerOptions {
  socketPath: string;
  /**
   * The live peer of a connection (fd of the accepted socket, the pid the line claims), or null.
   * Without it every event is refused (fail closed).
   */
  verifyPeer?: (fd: number, claimedPid: number, provider?: string) => Promise<{ pid: number; ppid: number } | null>;
  map: (ev: HookLine, peerParent: number) => Promise<{ sessionId: string; verified: boolean } | null>;
  onEvent: (ev: PaneHookEvent) => void;
  /** Every accepted line with its pane (the bridge keeps the reported model of Codex and agy panes). */
  onLine?: (ev: HookLine, pane: { sessionId: string; verified: boolean }) => void;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  now?: () => number;
}

export class HookServer {
  private server: net.Server | null = null;
  private ino: number | null = null;
  private checkTimer: NodeJS.Timeout | null = null;
  private tokens = BURST;
  private refillAt: number;
  private readonly o: HookServerOptions;
  private readonly now: () => number;
  /** Counters for tests and logs. */
  stats = { accepted: 0, unmapped: 0, invalid: 0, limited: 0, badPeer: 0 };

  constructor(o: HookServerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.refillAt = this.now();
  }

  get listening(): boolean { return !!this.server?.listening; }

  async start(): Promise<void> {
    await prepareSocket(this.o.socketPath);
    const server = net.createServer({ allowHalfOpen: false }, (c) => this.onConn(c));
    server.maxConnections = MAX_CONNS;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.o.socketPath, () => { server.off("error", reject); resolve(); });
    });
    fs.chmodSync(this.o.socketPath, 0o600);
    this.ino = fs.lstatSync(this.o.socketPath).ino;
    server.on("error", (e) => this.o.log?.("hook socket error", { err: String(e.message).slice(0, 120) }));
    this.server = server;
    this.checkTimer = setInterval(() => this.check(), 30_000);
    this.checkTimer.unref();
  }

  /** The socket must still be ours with mode 0600 in a 0700 folder. Fixed or logged, never ignored. */
  check(): boolean {
    try {
      const st = fs.lstatSync(this.o.socketPath);
      const dir = fs.lstatSync(path.dirname(this.o.socketPath));
      if (st.ino !== this.ino || !st.isSocket()) { this.o.log?.("hook socket was replaced, hooks off until restart"); this.stop(false); return false; }
      if ((st.mode & 0o077) !== 0) fs.chmodSync(this.o.socketPath, 0o600);
      if ((dir.mode & 0o077) !== 0) fs.chmodSync(path.dirname(this.o.socketPath), 0o700);
      return true;
    } catch {
      this.o.log?.("hook socket is gone, hooks off until restart");
      this.stop(false);
      return false;
    }
  }

  stop(unlink = true): void {
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
    this.server?.close();
    this.server = null;
    if (unlink && this.ino !== null) {
      try { if (fs.lstatSync(this.o.socketPath).ino === this.ino) fs.unlinkSync(this.o.socketPath); } catch { /* gone */ }
    }
    this.ino = null;
  }

  private take(): boolean {
    const t = this.now();
    this.tokens = Math.min(BURST, this.tokens + ((t - this.refillAt) / 1000) * RATE);
    this.refillAt = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  private onConn(c: net.Socket): void {
    let buf = "";
    let done = false;
    c.setEncoding("utf8");
    c.setTimeout(CONN_TIMEOUT_MS, () => c.destroy());
    const fd = (c as unknown as { _handle?: { fd?: number } })._handle?.fd ?? -1;
    const finish = () => {
      if (done) return;
      done = true;
      const line = buf.split("\n")[0] ?? "";
      // The peer is checked while the hook still waits for this ack, then the connection closes.
      void this.handle(line, { fd, ack: () => { c.end("ok\n"); } }).finally(() => { if (!c.destroyed) c.end(); });
    };
    c.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_LINE) { done = true; this.stats.invalid++; c.destroy(); return; }
      if (buf.includes("\n")) finish();
    });
    c.on("end", finish);
    c.on("error", () => c.destroy());
  }

  /** One line from one connection. Public for tests. */
  async handle(line: string, conn: { fd: number; ack?: () => void } = { fd: -1 }): Promise<boolean> {
    if (!this.take()) { this.stats.limited++; return false; }
    const ev = parseHookLine(line, this.now());
    if (!ev) { this.stats.invalid++; return false; }
    let peer: { pid: number; ppid: number } | null = null;
    if (this.o.verifyPeer && ev.pid) {
      try { peer = await this.o.verifyPeer(conn.fd, ev.pid, ev.provider); } catch { peer = null; }
    }
    try { conn.ack?.(); } catch { /* the hook may be gone */ }
    if (!peer) {
      this.stats.badPeer++;
      this.o.log?.("hook connection refused: not the installed hook", { event: ev.event });
      return false;
    }
    let pane: { sessionId: string; verified: boolean } | null = null;
    try { pane = await this.o.map(ev, peer.ppid); } catch (e) { this.o.log?.("hook map failed", { err: String((e as Error).message).slice(0, 120) }); }
    // Only Claude's SessionEnd may pass unverified (it can arrive after Claude left). A provider line never does (review H4).
    if (!pane || (!pane.verified && (ev.event !== "SessionEnd" || ev.provider))) {
      this.stats.unmapped++;
      this.o.log?.("hook event not mapped to a verified Claude pane", { event: ev.event, mapped: !!pane });
      return false;
    }
    this.stats.accepted++;
    this.o.log?.("hook event", { event: ev.event, sessionId: pane.sessionId, verified: pane.verified, ...(ev.provider ? { provider: ev.provider } : {}), ...(ev.notificationType ? { type: ev.notificationType } : {}) });
    try { if (pane.verified) this.o.onLine?.(ev, pane); } catch { /* model capture only */ }
    try { this.o.onEvent(toPaneEvent(ev, pane)); } catch (e) { this.o.log?.("hook event handler failed", { err: String((e as Error).message).slice(0, 120) }); }
    return true;
  }
}
