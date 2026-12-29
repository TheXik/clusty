// Direct WSS + HTTPS bound to the Tailscale IPv4 only (protocol v1, see PLAN.md), plus the hosted relay (v2, on by default).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import type http from "node:http";
import type net from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { defaultAgentFactory } from "../agent/yaplord.ts";
import type { Agent, AgentApproval, AgentApprovalCancel, AgentBriefing, AgentFactory, AgentItem, AgentTakeover } from "../agent/types.ts";
import { paths, SERVER_VERSION, type Config } from "../config.ts";
import { FrameStreamer, type FrameSink } from "../frames.ts";
import type { ScreenFrame } from "../iterm2/ansi.ts";
import type { TerminalBackend } from "../backend.ts";
import { ITerm, isSafeId, type Tree } from "../iterm2/client.ts";
import { TmuxBackend } from "../tmux/backend.ts";
import { CompositeBackend, type SourceEntry } from "../terminal/composite.ts";
import { TerminalError } from "../terminal/types.ts";
import { PtyBackend } from "../pty/backend.ts";
import { screenShowsDialog } from "../../../agent/src/tools.ts";
import { isHexColor } from "../iterm2/color.ts";
import { keyBytes } from "../keys.ts";
import { audit, log, peerText } from "../log.ts";
import {
  ApprovalBook, authMessage, checkPairMac, fromB64, isMacAction, MacChallenges, type MacAction, newNonce, pairingSas, RateLimiter, TokenStore, verifyApproval, verifyP256, watchAuthMessage, x963ToKey,
  type ApprovalKeyKind, type PairKeys,
} from "./auth.ts";
import { DeviceRegistry, type Device } from "./devices.ts";
import { normalizePresets, watchRefusal, WatchPolicyStore } from "./watchscope.ts";
import { KeepAwake } from "./keepawake.ts";
import { activePairing, activeRelayPairing, clearPending, consumePairing, readDecision, writePending, writeRelayStatus, type RelayPairing } from "./pairing.ts";
import { listPorts } from "./ports.ts";
import { PreviewManager } from "./preview.ts";
import { isFullLogin, normalizeIp, tailscaleSelf, WhoisChecker, type WhoIs } from "./tailscale.ts";
import { certFingerprint, ensureCert } from "./tls.ts";
import { procInfo, type ProcInfo } from "./proc.ts";
import { SshLabels } from "./sshlabel.ts";
import { PANE_NAME_MAX, PaneNames } from "./panenames.ts";
import { autoTrust } from "./trust.ts";
import { type Account, AccountError, agentCommand, claudeJsonFor, listAccounts, resolveAccount } from "../accounts.ts";
import { findTranscript, readReplies } from "./replies.ts";
import { UsageWatcher } from "../usage/usage.ts";
import { healthAlert, HealthWatcher } from "./health.ts";
import { AccountDetector, type TabAccount } from "../usage/detect.ts";
import { json, Uploads } from "./upload.ts";
import { LastClaudeStore } from "./lastclaude.ts";
import { clipboardGet, clipboardSet, MAX_CLIPBOARD, openUrl, Screenshots } from "./mac.ts";
import { Provenance } from "../agent/provenance.ts";
import { checkDialogAnswer, promptInfo } from "./dialog.ts";
import {
  checkClaudeOpts, claudeStartRefusal, claudeStateMatches, claudeTargetOk, isShellJob, DIALOG_ANSWER_COOLDOWN_MS, isExpect, SessionKinds, SessionLocks, type KindedTree,
} from "./kinds.ts";
import { ApnsClient, isPushToken, loadApnsConfig, parseSeal, PushManager, type PushKind, type RelayPushContent } from "./push.ts";
import { AttentionBoard } from "./attention.ts";
import { HookServer, mapToPane } from "../hooks/server.ts";
import { HOOK_SOURCE, hookSourceSha256, installHookCopy } from "../hooks/install.ts";
import { sha256File, verifyAgentPeer, verifyPeer } from "../hooks/peer.ts";
// ROUND8 B: Codex and agy tabs next to Claude.
import { AGENT_HOOK_SOURCE, agentHookScript, agentHookSha256 } from "../hooks/agent-install.ts";
import { AgentPanes } from "../providers/detect.ts";
import { DEFAULT_PROVIDER, installedProvidersCached, isProviderId, PROVIDERS, providersHello, type ProviderId } from "../providers/registry.ts";
import { TakeoverError, TakeoverManager } from "../takeover/manager.ts";
import { extensionOrigin, tokenFile } from "../takeover/install.ts";
import { DesktopProbe } from "../takeover/desktop.ts";
import { VoiceService } from "../voice/service.ts";
import { keyFileProblem } from "../voice/key.ts";
import { SttError, transcribe } from "../voice/stt.ts";
import { hasPrompts, listPrompts } from "./prompts.ts";
import { b64u32, ensureMachineId, loadStaticKey, RelayHub, relayPushRequest, type RelayChannel, type RelayRoom } from "./relay.ts";
import {
  authMessageV2, bridgeAdmitKey, equalBytes, fromHex, openPairPayload, pairAdmitKey, roomId as relayRoomId, roomKeys, sas as relaySas, toB64url, toHex,
  watchAuthMessageV2, type PairInputs,
} from "../../../relay/client/src/index.ts";

const MAX_MSG = 1024 * 1024;
const IS_MAC = process.platform === "darwin";
const MAX_TEXT = 64 * 1024;
const TREE_DEBOUNCE_MS = 250;
/** Minimum wait before a fresh tab's shell gets keys (ROUND2 item 1, BRAIN item 6). */
const CLAUDE_SHELL_WAIT_MS = 3000;
/** A second Start Claude on the same session within this window is refused. */
const CLAUDE_START_HOLD_MS = 10_000;
/** How long a just-started session keeps its account before Claude is verified in it. */
const ACCOUNT_START_GRACE_MS = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Linux: the job name is argv[0] (`exec -a zsh python3` fakes it), so the real executable must be a shell too. */
const realShell = (p: ProcInfo): boolean => p.exe === undefined || (!!p.exe && isShellJob(path.basename(p.exe.replace(/ \(deleted\)$/, ""))));
/** Sockets per IP that may sit in hello/pair/auth at once. */
const MAX_PREAUTH_PER_IP = 4;
/** Requests a relay Conn cannot use: HTTPS or binary frames (docs/relay-protocol.md section 16), and push.register (relay phones register at the relay, never for direct APNs). */
const RELAY_UNSUPPORTED = new Set(["ports.open", "mac.screenshot", "push.register", "takeover.accept", "takeover.tap", "takeover.scroll", "takeover.text", "takeover.key", "takeover.compose", "takeover.done"]);
/** hello.machine.features a relay Conn never gets, for the same reason. */
const RELAY_HIDDEN_FEATURES = new Set(["mac.screenshot", "takeover", "takeover.desktop", "voice"]);

type Req = Record<string, unknown> & { t: string; id?: string };

class ClientError extends Error {
  code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.code = code;
  }
}

function str(v: unknown, name: string, max = 4096): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new ClientError(`${name} must be a non-empty string`);
  return v;
}
function id(v: unknown, name: string): string {
  if (!isSafeId(v)) throw new ClientError(`${name} is invalid`);
  return v;
}
function optStr(v: unknown, name: string, max = 4096): string | undefined {
  return v === undefined || v === null ? undefined : str(v, name, max);
}

/** An optional boolean field. Absent or null is false (old phones never send it). */
function optBool(v: unknown, name: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== "boolean") throw new ClientError(`${name} must be a boolean`);
  return v;
}

/**
 * What a Conn talks through: the direct WSS socket, or one Noise channel through the relay. Every
 * request handler, auth check, rate limit, approval and tier rule sees only this, so both transports
 * run the exact same v1 protocol code.
 */
export interface Wire {
  readonly kind: "direct" | "relay";
  readonly open: boolean;
  /** Bytes queued on the underlying socket (slow link detection). */
  readonly buffered: number;
  send(text: string): void;
  /** A v1 close code. Through the relay: kick the channel, or phoneRemove for 4403 (spec section 9). */
  close(code: number, reason: string): void;
  terminate(): void;
}

/** The binary side of a socket (voice audio, takeover frames), structurally the `ws` WebSocket. */
type BinarySink = { readonly readyState: number; readonly bufferedAmount: number; send(data: Buffer, opts: { binary: boolean }, cb?: (err?: Error) => void): void };

function directWire(ws: WebSocket): Wire {
  return {
    kind: "direct",
    get open() { return ws.readyState === WebSocket.OPEN; },
    get buffered() { return ws.bufferedAmount; },
    send: (text) => ws.send(text),
    close: (code, reason) => ws.close(code, reason),
    terminate: () => ws.terminate(),
  };
}

function relayWire(ch: RelayChannel): Wire {
  return {
    kind: "relay",
    get open() { return ch.open; },
    get buffered() { return ch.buffered; },
    send: (text) => ch.sendText(text),
    close: (code, reason) => (code === 4403 ? ch.remove(code, reason) : ch.kick(code, reason)),
    terminate: () => ch.kick(4400, "terminated"),
  };
}

/**
 * Relay channels carry v1 JSON only (frame type 0x01). Voice audio and takeover frames are binary, so a
 * relay Conn never gets them: those features are off for it (see machineFor) and this sink drops.
 */
function noBinary(ch: RelayChannel): BinarySink {
  return {
    get readyState() { return ch.open ? WebSocket.OPEN : WebSocket.CLOSED; },
    get bufferedAmount() { return ch.buffered; },
    send: (_d, _o, cb) => { cb?.(); },
  };
}

/** The relay has no Tailscale peer: a fixed stand-in, never matched against a stored nodeId. */
const RELAY_PEER: WhoIs = { loginName: "", node: "relay", nodeId: "", tagged: false };

class Conn implements FrameSink {
  wire: Wire;
  /** Binary frames: the real socket on direct, a dropping sink on the relay. */
  ws: BinarySink;
  /** Rate limit key: the peer IP on direct, `relay:<room prefix>` on the relay. */
  ip: string;
  peer: WhoIs;
  /** Relay only: the Noise channel (handshake hash, phone static) and its room. */
  relay: RelayChannel | null = null;
  nonce: string | null;
  deviceId: string | null = null;
  authed = false;
  /** A valid `pair` message is waiting for the y/n on the Mac. */
  pairing = false;
  authTimer: NodeJS.Timeout | null = null;
  touchedAt = 0;
  /** Current session token (in memory only), revoked when refreshed. */
  token: string | null = null;
  /** "watch": signed with the watch key, limited to watchScopeRefusal's list, no session token. */
  scope: "full" | "watch" = "full";
  subs = new Set<string>();
  /** Sent agent.brief.get at least once: gets agent.brief pushes (ROUND5). Old phones never ask, so they never get one. */
  briefs = false;

  constructor(wire: Wire, ws: BinarySink, ip: string, peer: WhoIs) {
    this.wire = wire;
    this.ws = ws;
    this.ip = ip;
    this.peer = peer;
    this.nonce = newNonce();
  }

  static direct(ws: WebSocket, ip: string, peer: WhoIs): Conn {
    return new Conn(directWire(ws), ws, ip, peer);
  }

  static relay(ch: RelayChannel): Conn {
    const c = new Conn(relayWire(ch), noBinary(ch), `relay:${ch.room.key.slice(0, 16)}`, RELAY_PEER);
    c.relay = ch;
    return c;
  }

  send(obj: unknown): void {
    if (this.wire.open) this.wire.send(JSON.stringify(obj));
  }

  sendFrame(sessionId: string, f: ScreenFrame): void {
    if (!this.authed || !this.subs.has(sessionId)) return;
    if (this.wire.buffered > 8 * 1024 * 1024) return; // slow link: drop, the next change resends
    this.send({ t: "frame", sessionId, cols: f.cols, rows: f.rows, cursor: f.cursor, ansi: f.ansi });
  }
}

export interface BridgeOptions {
  config: Config;
  agentFactory?: AgentFactory;
}

export class BridgeServer {
  private cfg: Config;
  iterm: TerminalBackend;
  private frames: FrameStreamer;
  private devices = new DeviceRegistry();
  private limiter = new RateLimiter(5, 60_000);
  /** Bad approval signatures per device. Separate from `limiter`, so they never block reconnects. */
  private approvalLimiter = new RateLimiter(5, 60_000);
  /** Global cap on "tls client error" lines (10/min), so handshake spam cannot flood bridge.log. */
  private tlsLogLimiter = new RateLimiter(10, 60_000);
  private tlsLogDropped = 0;
  private tokens = new TokenStore();
  private keepAwake = new KeepAwake();
  private whois: WhoisChecker;
  private preview: PreviewManager | null = null;
  private agent: Agent;
  private conns = new Set<Conn>();
  private approvals = new ApprovalBook();
  private https: https.Server | null = null;
  private wss: WebSocketServer;
  private treeTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private uploads = new Uploads();
  /** Each pane's last verified Claude conversation, for "Resume" in that same tab. */
  private lastClaude = new LastClaudeStore(path.join(paths.home, "last-claude.json"));
  private push: PushManager = new PushManager(null);
  private attention: AttentionBoard | null = null;
  /** Per-device watch limits the iPhone registered (watch.policy.set) and its recent Claude folders. */
  private watchPolicy = new WatchPolicyStore();
  private screenshots: Screenshots | null = null;
  /** Claude Code hook events over a 0600 unix socket (ROUND7). Null when it could not start. */
  private hooks: HookServer | null = null;
  /** The sources behind `iterm`, and the Clusty PTY source when it is on ("Any terminal"). */
  private composite: CompositeBackend;
  private pty: PtyBackend | null;
  private ttys = new Map<string, { tty: string | null; at: number }>();
  /** sessionId -> last takeover offer attempt (one per pane per 2 min). */
  private takeoverOffers = new Map<string, number>();
  private macChallenges = new MacChallenges();
  /** kind per session, `claude` only for verified Claude Code panes (see kinds.ts). */
  private kinds: SessionKinds;
  private provenance: Provenance;
  /** input/key per session run one at a time: the fresh checks and the write are one step. */
  private inputLocks = new SessionLocks();
  private lastDialogAnswer = new Map<string, number>();
  private ssh: SshLabels | null = null;
  private readonly paneNames = new PaneNames();
  /** sessionId -> when startClaude typed `claude` (double-tap guard). */
  private claudeStarted = new Map<string, number>();
  /** sessionId -> the account startClaude typed there, until detection sees it. Dropped once Claude ran and exited. */
  private sessionAccounts = new Map<string, { account: string; label: string; at: number; seen: boolean }>();
  private usage: UsageWatcher;
  /** Server health from the checker's files (the app's Server tab). */
  private health: HealthWatcher;
  /** The account of every running Claude tab, Pajama-started or not (ROUND3 decision 6). */
  private detector: AccountDetector;
  /** Provider and model per pane, Codex accounts (ROUND8 B). */
  private agents: AgentPanes;
  private knownDevices = new Set<string>();
  private pendingUpgrades = new Map<string, number>();
  /** Taking over one Chrome tab from the phone (docs/ROUND7.md Part B), macOS only. */
  takeover: TakeoverManager | null = null;
  /** Screen Sharing on 5900, re-checked at most every 60 s: gates `takeover.desktop` (macOS only). */
  private desktop: DesktopProbe | null = IS_MAC ? new DesktopProbe() : null;
  /** Yap Lord's OpenAI voice (ROUND8 D), only while ~/.pajama/keys/openai is there and 0600. */
  private voice = new VoiceService({ viewers: () => this.conns });
  /** Connections with a transcription in flight (one each, every clip costs money). */
  private sttBusy = new WeakSet<object>();
  fp = "";
  ip = "";
  dnsName = "";
  /** hello.machine.id (16 hex), from the machine-id file once started. Empty: the cert fingerprint's prefix. */
  private machineId = "";
  /** Direct mode's TLS material, null while Tailscale is unavailable (relay only). */
  private tls: { key: string; cert: string; fp: string } | null = null;
  private directRetry: NodeJS.Timeout | null = null;
  private directRetryMs = 30_000;
  private stopped = false;
  /** Relay mode (docs/relay-protocol.md), null when config.json turns it off (`relay: {enabled: false}`). */
  relay: RelayHub | null = null;
  /** The relay pairing this server holds a room for, until it is spent, refused or expired. */
  private relayPairing: { pid: string; pairing: RelayPairing; room: RelayRoom; spent: boolean } | null = null;
  /** Device rooms the relay ended for good (deleted, revoked, denied): not reopened until a new pairing. */
  private goneRooms = new Set<string>();

  constructor(opts: BridgeOptions) {
    this.cfg = opts.config;
    // The agent's spawn_worker reads this, so voice-started workers get the same mode as phone-started Claude.
    process.env.PAJAMA_CLAUDE_PERMISSION_MODE = this.cfg.claudePermissionMode;
    // "Any terminal" (PLAN.md): iTerm2 or tmux under their old ids, plus the Clusty PTY holders
    // under "pty-", merged into one backend. Everything below sees only the composite.
    const primary = this.cfg.backend === "tmux"
      ? new TmuxBackend({ socket: this.cfg.tmuxSocket, config: this.cfg.tmuxConf, bin: this.cfg.tmuxBin, autostart: this.cfg.tmuxAutostart, relistMs: this.cfg.relistMs, showsDialog: screenShowsDialog })
      : this.cfg.backend === "iterm2" ? new ITerm(this.cfg.iterm2Socket, this.cfg.relistMs) : null;
    this.pty = this.cfg.backend === "pty" || this.cfg.ptySource ? new PtyBackend({ relistMs: this.cfg.relistMs, showsDialog: screenShowsDialog }) : null;
    const sources: SourceEntry[] = [
      ...(primary ? [{ name: this.cfg.backend, prefix: "", source: primary }] : []),
      ...(this.pty ? [{ name: "pty", prefix: "pty-", source: this.pty }] : []),
    ];
    this.composite = new CompositeBackend(sources);
    this.iterm = this.composite;
    this.frames = new FrameStreamer(this.iterm);
    if (IS_MAC && primary instanceof ITerm) {
      this.ssh = new SshLabels(primary, { hosts: this.cfg.remoteHosts, setTitles: this.cfg.labelSshTabs });
    }
    this.whois = new WhoisChecker(this.cfg.tailscaleBin, this.cfg.owner);
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MSG, perMessageDeflate: false });
    // Yap Lord by default (prewarms its Claude session now). PAJAMA_AGENT=echo keeps the stub.
    const provenance = new Provenance(this.iterm, { log: (msg) => log.debug(msg) });
    this.provenance = provenance;
    this.kinds = new SessionKinds((sid, job) => provenance.isClaude(sid, job), () => this.scheduleTree());
    this.agent = (opts.agentFactory ?? defaultAgentFactory(process.env, { workerRoots: this.cfg.workerRoots ?? undefined, userName: this.cfg.userName || undefined }))({
      tree: () => this.iterm.tree, iterm: this.iterm,
      machineId: () => this.machineRef.id,
      briefWanted: () => [...this.conns].some((c) => c.authed && c.briefs),
    });
    this.agent.on("msg", (m) => { this.voice.onAgentMsg({ t: "agent.msg", ...m }); });
    this.agent.on("item", (x: AgentItem) => this.broadcast({ t: "agent.item", threadId: x.threadId, item: x.item }));
    this.agent.on("status", (s) => this.broadcast({ t: "agent.status", ...s }));
    this.agent.on("approval", (a: AgentApproval) => this.onApproval(a));
    this.agent.on("brief", (b: AgentBriefing) => {
      const frame = { t: "agent.brief", ...this.briefWire(b) };
      for (const c of this.conns) if (c.authed && c.briefs) c.send(frame);
    });
    this.agent.on("takeover", (x: AgentTakeover) => { void this.offerTakeover(x); });
    this.agent.on("approvalCancel", (c: AgentApprovalCancel) => {
      this.approvals.cancel(c.approvalId);
      this.broadcast({ t: "agent.approval.cancel", approvalId: c.approvalId, reason: c.reason });
    });
    this.detector = new AccountDetector((sid) => provenance.verifiedPid(sid), () => this.scheduleTree());
    this.agents = new AgentPanes({
      agentOf: (sid, job) => provenance.agentOf(sid, job),
      verifiedAgent: (sid) => provenance.verifiedAgent(sid),
      onChange: () => this.scheduleTree(),
      screen: (sid) => this.iterm.freshScreenText(sid),
    });
    this.usage = new UsageWatcher((accounts) => this.broadcast({ t: "usage", accounts, machine: this.machineRef }));
    this.health = new HealthWatcher((report, fresh) => {
      this.broadcast({ t: "health", ...report, machine: this.machineRef });
      for (const e of fresh) {
        const a = healthAlert(e, new Date(), this.cfg.quietHoursTimeZone);
        if (a) this.push.alert(a.key, a.title, a.body, a.collapseId, undefined, undefined, { quiet: a.quiet, thread: "server" });
      }
    }, this.cfg.monitorDir);
    this.iterm.on("tree", () => this.scheduleTree());
    if (IS_MAC) {
      this.takeover = new TakeoverManager({
        verifyAccept: (v, message, sig) => this.verifyTakeoverSig(v.deviceId!, message, sig),
        // Takeover frames are binary: never offered to a relay Conn.
        eligible: (v) => v.authed && !!v.deviceId && !(v as { relay?: unknown }).relay && !!this.devices.get(v.deviceId)?.approvalPubkey,
        viewers: () => this.conns,
        push: (key, title, body) => this.push.alert(key, title, body),
      }, { sockPath: path.join(paths.home, "takeover.sock"), tokenPath: tokenFile(), extensionOrigin: extensionOrigin() });
    }
    // The composite names the source ("iTerm2", "tmux", "Clusty sessions").
    this.iterm.on("connected", (label?: string) => this.broadcast({ t: "notice", level: "info", text: `${label ?? "Terminal"} connected` }));
    this.iterm.on("disconnected", (label?: string) => this.broadcast({ t: "notice", level: "warn", text: `${label ?? "Terminal"} disconnected` }));
  }

  async start(): Promise<void> {
    await this.prepareDirect();
    // hello.machine.id is fixed once (machine-id file): the cert's id on a box that has one, so direct
    // phones keep theirs, else hex(rs)[0..16], the relay phone's own fallback. Never changes with the transport.
    try {
      this.machineId = ensureMachineId(() => this.fp || (fs.existsSync(paths.cert) ? certFingerprint(fs.readFileSync(paths.cert, "utf8")) : toHex(loadStaticKey().publicKey)));
    } catch { /* startRelay logs a key problem, the id falls back to the cert's */ }
    const apns = loadApnsConfig();
    let apnsClient: ApnsClient | null = null;
    try { if (apns) apnsClient = new ApnsClient(apns); } catch (e) {
      // A corrupt .p8 must never keep the bridge from starting: push is just off.
      log.warn("APNs key unreadable, push disabled", { err: String((e as Error)?.message ?? e).slice(0, 120) });
    }
    this.push = new PushManager(apnsClient);
    this.push.setMachine(this.machineRef);
    this.push.prune(this.devices.liveIds());
    // "A terminal needs you" carries the prompt read at send time (sealed), and binds a notification Yes to it.
    this.push.setPromptReader((sid) => this.iterm.freshScreenText(sid));
    // The Mac bubble (Clusty.app reads attention.json, docs/attention.md). macOS only.
    if (IS_MAC) {
      this.attention = new AttentionBoard();
      this.attention.setMachine(this.cfg.machineName);
      this.attention.onFocus = (tabId) => {
        audit("attention.focus", { tabId });
        void this.iterm.focusTab(tabId).catch((e) => log.warn("bubble focus failed", { err: String((e as Error)?.message ?? e).slice(0, 120) }));
      };
      this.attention.watch();
      this.push.setBoard(this.attention);
    }
    this.screenshots = IS_MAC ? new Screenshots() : null;
    this.uploads.sweep();
    this.sweepTimer = setInterval(() => this.uploads.sweep(), 6 * 3600_000);
    this.sweepTimer.unref();
    await this.iterm.start();
    await this.startHooks();
    // Takeover stays off (one log line) when another bridge already owns the socket.
    await this.desktop?.refresh();
    await this.takeover?.start().catch((e) => { log.warn("takeover off", { err: String((e as Error).message).slice(0, 120) }); this.takeover = null; });
    if (this.tls) await this.listenDirect(this.tls);
    this.knownDevices = this.devices.liveIds();
    this.usage.start();
    this.health.start();
    fs.watchFile(paths.devices, { interval: 500 }, () => this.onDevicesChanged());
    this.pingTimer = setInterval(() => {
      this.dropRevoked(); // also catches devices that expired while idle
      this.approvals.sweep();
      for (const [sid, at] of this.lastDialogAnswer) if (Date.now() - at > DIALOG_ANSWER_COOLDOWN_MS) this.lastDialogAnswer.delete(sid);
      for (const [sid, at] of this.claudeStarted) if (Date.now() - at > CLAUDE_START_HOLD_MS) this.claudeStarted.delete(sid);
      this.usage.poll(); // fs.watch can miss events, and account list changes come from the CLI
      for (const c of this.conns) {
        if (c.wire.kind !== "direct") continue; // relay liveness is the relay's `peer up:false`
        const w = c.ws as WebSocket & { alive?: boolean };
        if (w.alive === false) { w.terminate(); continue; }
        w.alive = false;
        w.ping();
      }
    }, 30_000);
    if (this.tls) this.logListening();
    // Tailscale often comes up after the bridge (login, sleep, VPN switch): keep looking, or phones paired
    // over Tailscale stay locked out until someone restarts Clusty.
    else if (fs.existsSync(this.cfg.tailscaleBin)) this.scheduleDirectRetry();
    if (this.cfg.relay) this.startRelay();
  }

  /** Reads the Tailscale identity and certificate for direct mode. A retry stays silent while Tailscale is still down. */
  private async prepareDirect(retry = false): Promise<void> {
    // Direct mode needs Tailscale. With the relay on (the default), a missing Tailscale only turns direct mode off.
    let self: Awaited<ReturnType<typeof tailscaleSelf>>;
    try {
      self = await tailscaleSelf(this.cfg.tailscaleBin);
      const owner = this.cfg.owner || self.loginName;
      if (!isFullLogin(owner)) throw new Error("cannot determine the Tailscale owner login (set owner to user@domain in ~/.pajama/config.json)");
      this.whois.setOwner(owner);
    } catch (e) {
      if (!this.cfg.relay) throw e;
      if (retry) return;
      // No Tailscale at all is the normal case for most users: one plain line. An installed but broken
      // Tailscale keeps its reason, its owner wants to know why direct mode is off.
      if (fs.existsSync(this.cfg.tailscaleBin)) log.warn("direct mode off (Tailscale unavailable), relay only", { err: String((e as Error)?.message ?? e).slice(0, 160) });
      else log.info("phones connect through the relay");
      return;
    }
    let tls: ReturnType<typeof ensureCert>;
    try {
      tls = ensureCert(self.dnsName, self.ip);
    } catch (e) {
      // A missing openssl or a broken certificate turns direct mode off, never the relay with it.
      if (!this.cfg.relay) throw e;
      if (!retry) log.warn("direct mode off (no TLS certificate), relay only", { err: String((e as Error)?.message ?? e).slice(0, 200) });
      return;
    }
    this.ip = self.ip;
    this.dnsName = self.dnsName;
    this.fp = tls.fp;
    this.tls = tls;
    // A preview cookie works only while its device is paired and only from that device's node.
    this.preview = new PreviewManager(this.ip, this.whois, (deviceId, peer) => {
      const d = this.devices.get(deviceId);
      return !!d?.nodeId && d.nodeId === peer.nodeId;
    });
  }

  private scheduleDirectRetry(): void {
    this.directRetry = setTimeout(() => { void this.retryDirect(); }, this.directRetryMs);
    this.directRetry.unref();
  }

  private async retryDirect(): Promise<void> {
    await this.prepareDirect(true);
    if (this.stopped) return;
    if (this.tls) {
      try {
        await this.listenDirect(this.tls);
        if (this.stopped) { this.https?.close(); return; }
        this.directRetry = null;
        this.logListening();
        return;
      } catch (e) {
        log.warn("direct mode still off (cannot listen)", { err: String((e as Error)?.message ?? e).slice(0, 160) });
        this.preview?.stop();
        this.preview = null;
        this.https = null;
        this.tls = null;
        this.fp = "";
      }
    }
    if (!this.stopped) this.scheduleDirectRetry();
  }

  private logListening(): void {
    log.info("bridge listening", { url: `wss://${this.dnsName}:${this.cfg.port}/v1`, ip: this.ip, fp: this.fp });
  }

  /** Direct mode: WSS + HTTPS on the Tailscale IP only. */
  private async listenDirect(tls: { key: string; cert: string }): Promise<void> {
    this.https = https.createServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.3" }, (req, res) => {
      this.onHttp(req, res).catch((e) => { log.warn("http error", { err: String(e) }); json(res, 500, { t: "err", error: "internal" }); });
    });
    this.https.on("upgrade", (req, sock, head) => { this.onUpgrade(req, sock as net.Socket, head).catch(() => sock.destroy()); });
    this.https.on("tlsClientError", (e, sock) => {
      // OpenSSL/Node error text and the peer IP only, never handshake bytes. Rate limited globally.
      if (this.tlsLogLimiter.blocked("tls")) { this.tlsLogDropped++; return; }
      this.tlsLogLimiter.fail("tls");
      const dropped = this.tlsLogDropped;
      this.tlsLogDropped = 0;
      log.warn("tls client error", {
        from: sock?.remoteAddress, code: (e as NodeJS.ErrnoException)?.code, err: String((e as Error)?.message ?? e).slice(0, 200),
        ...(dropped ? { dropped } : {}),
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.https!.once("error", reject);
      this.https!.listen(this.cfg.port, this.ip, () => resolve());
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.directRetry) clearTimeout(this.directRetry);
    fs.unwatchFile(paths.devices);
    fs.unwatchFile(paths.pairing);
    this.usage.stop();
    this.health.stop();
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const c of this.conns) if (c.wire.kind === "direct") c.wire.terminate();
    this.relay?.stop(); // ends every relay channel: the phones see `bridge up:false`
    this.keepAwake.stop();
    this.preview?.stop();
    this.push.stop();
    this.attention?.stop();
    this.screenshots?.stop();
    this.takeover?.stop();
    this.voice.close();
    this.hooks?.stop();
    this.agent.stop?.();
    this.iterm.stop();
    await new Promise<void>((r) => (this.https ? this.https.close(() => r()) : r()));
  }

  get authedClients(): number { return [...this.conns].filter((c) => c.authed).length; }
  get caffeinated(): boolean { return this.keepAwake.active; }
  get caffeinatePid(): number | null { return this.keepAwake.pid; }

  // ---------- HTTP ----------
  private async onHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const ip = normalizeIp(req.socket.remoteAddress);
    res.on("finish", () => { if (!req.complete) req.resume(); });
    if (this.limiter.blocked(ip)) return json(res, 429, { t: "err", error: "rate limited" });
    const peer = await this.whois.allowed(ip);
    if (!peer) { this.limiter.fail(ip); return json(res, 403, { t: "err", error: "forbidden" }); }
    const url = new URL(req.url ?? "/", "https://x");
    /** deviceId of a valid bearer token whose device is paired and used from its own node, else null. */
    const bearer = (): string | null => {
      const auth = String(req.headers.authorization ?? "");
      const info = this.tokens.check(auth.startsWith("Bearer ") ? auth.slice(7).trim() : "");
      const dev = info ? this.devices.get(info.deviceId) : undefined;
      if (!info || !dev || !dev.nodeId || dev.nodeId !== peer.nodeId) { this.limiter.fail(ip); return null; }
      return info.deviceId;
    };
    const shot = url.pathname.match(/^\/v1\/screenshot\/([0-9a-f]{32})$/);
    if (req.method === "GET" && shot) {
      const deviceId = bearer();
      if (!deviceId) return json(res, 401, { t: "err", error: "unauthorized" });
      const file = this.screenshots?.get(shot[1], deviceId);
      if (!file) return json(res, 404, { t: "err", error: "no such screenshot" });
      const data = await fs.promises.readFile(file);
      res.writeHead(200, { "content-type": "image/png", "content-length": data.length, "cache-control": "no-store" });
      res.end(data);
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/upload") {
      const deviceId = bearer();
      if (!deviceId) return json(res, 401, { t: "err", error: "unauthorized" });
      const info = { deviceId };
      log.info("upload", { deviceId: info.deviceId, name: String(req.headers["x-filename"] ?? "").slice(0, 80) });
      audit("upload", { deviceId: info.deviceId, bytes: Number(req.headers["content-length"] ?? 0) || null });
      return this.uploads.handle(req, res, info.deviceId);
    }
    return json(res, 404, { t: "err", error: "not found" });
  }

  private async onUpgrade(req: http.IncomingMessage, sock: net.Socket, head: Buffer): Promise<void> {
    const ip = normalizeIp(sock.remoteAddress);
    const url = new URL(req.url ?? "/", "https://x");
    if (url.pathname !== "/v1" || this.limiter.blocked(ip)) { sock.destroy(); return; }
    // The phone sends no Origin. A browser page always does, so any Origin is cross-site WebSocket hijacking.
    if (req.headers.origin) { this.limiter.fail(ip); audit("upgrade.refused", { ip, why: "origin" }); sock.destroy(); return; }
    // Count sockets still in whois too, so a burst during a whois cache miss cannot pass the cap.
    let preauth = this.pendingUpgrades.get(ip) ?? 0;
    for (const c of this.conns) if (!c.authed && c.ip === ip && c.wire.open) preauth++;
    if (preauth >= MAX_PREAUTH_PER_IP) { sock.destroy(); return; }
    this.pendingUpgrades.set(ip, (this.pendingUpgrades.get(ip) ?? 0) + 1);
    let peer: WhoIs | null;
    try {
      peer = await this.whois.allowed(ip);
    } finally {
      const n = (this.pendingUpgrades.get(ip) ?? 1) - 1;
      if (n > 0) this.pendingUpgrades.set(ip, n); else this.pendingUpgrades.delete(ip);
    }
    if (!peer) {
      this.limiter.fail(ip);
      log.warn("peer rejected by whois", { ip });
      sock.destroy();
      return;
    }
    this.wss.handleUpgrade(req, sock, head, (ws) => this.onConnection(ws, ip, peer));
  }

  // ---------- relay mode (docs/relay-protocol.md) ----------

  /**
   * Opens one relay room per paired relay device and watches pairing.json for `pair`. Relay trouble
   * (no key, relay down) only logs: direct mode is unaffected.
   */
  startRelay(): void {
    if (!this.cfg.relay || this.relay) return;
    let key;
    try {
      key = loadStaticKey();
    } catch (e) {
      log.warn("relay off: the static key is unusable", { err: String((e as Error)?.message ?? e).slice(0, 160) });
      return;
    }
    if (!this.machineId) this.machineId = ensureMachineId(() => this.fp || toHex(key.publicKey));
    this.relay = new RelayHub(key, {
      onChannel: (ch) => this.onRelayChannel(ch),
      onReady: (r) => this.onRelayReady(r),
      onGone: (r, code) => this.onRelayGone(r, code),
    });
    this.push.setMachine(this.machineRef);
    this.push.setRelay({
      devices: () => this.relayDevices().map((d) => d.deviceId),
      send: (deviceId, content, collapseName, event) => { void this.relayPush(deviceId, content, collapseName, event); },
    });
    this.syncRelayRooms();
    fs.watchFile(paths.pairing, { interval: 300 }, () => this.onPairingFile());
    this.onPairingFile();
    log.info("relay mode on", { url: this.cfg.relay.url, rooms: this.relay.all().length });
  }

  /** Paired relay devices that are live (not revoked, not expired). Fresh read. */
  private relayDevices(): Device[] {
    const live = this.devices.liveIds();
    return this.devices.devices.filter((d) => d.relay && live.has(d.deviceId));
  }

  /** One room per live relay device: opens missing ones, deletes the rooms of revoked or expired devices. */
  private syncRelayRooms(): void {
    const hub = this.relay;
    if (!hub) return;
    const want = new Map(this.relayDevices().map((d) => [d.relay!.roomId, d]));
    for (const r of hub.all()) {
      if (r.kind === "device" && !want.has(r.key)) {
        log.info("deleting the relay room of a revoked device", { deviceId: r.spec.deviceId });
        void r.destroy();
      }
    }
    for (const [key, d] of want) {
      if (hub.room(key) || this.goneRooms.has(key)) continue;
      try {
        hub.open({ url: d.relay!.url, room: fromHex(key), pid: b64u32(d.relay!.pid, 16), deviceId: d.deviceId, phoneVerifier: b64u32(d.relay!.phoneVerifier) });
      } catch {
        log.warn("relay device record unusable, pair it again", { deviceId: d.deviceId });
        this.goneRooms.add(key);
      }
    }
  }

  /** `pair` wrote (or removed) pairing.json: claim a room for a new v2 pairing, drop a cancelled one. */
  private onPairingFile(): void {
    const hub = this.relay;
    if (!hub) return;
    const p = activeRelayPairing();
    const pid = p ? toB64url(p.pid) : null;
    const cur = this.relayPairing;
    if (cur && !cur.spent && cur.pid !== pid) {
      // Cancelled (file gone) or replaced by a newer `pair`: that room goes now.
      this.relayPairing = null;
      void cur.room.destroy();
    }
    if (!p || !pid || this.relayPairing?.pid === pid) return;
    if (p.url !== this.cfg.relay?.url) {
      writeRelayStatus(p.pid, "error", "the pairing names another relay than config.json");
      return;
    }
    const room = relayRoomId(hub.publicKey, p.pid);
    const claim = { bridge: bridgeAdmitKey(hub.staticKey.secretKey, room).publicKey, pair: pairAdmitKey(p.s, room).publicKey, pairExp: p.exp };
    const r = hub.open({ url: p.url, room, pid: p.pid, claim });
    this.relayPairing = { pid, pairing: p, room: r, spent: false };
  }

  private onRelayReady(r: RelayRoom): void {
    const st = this.relayPairing;
    if (st && st.room === r && !st.spent) {
      writeRelayStatus(st.pairing.pid, "ready");
      log.info("relay pairing room ready");
    } else if (r.kind === "device") {
      log.info("relay room connected", { deviceId: r.spec.deviceId });
    }
  }

  private onRelayGone(r: RelayRoom, code: number): void {
    const st = this.relayPairing;
    if (st && st.room === r) {
      this.relayPairing = null;
      if (!st.spent) writeRelayStatus(st.pairing.pid, "error", code === 4401 ? "the relay refused the room claim" : `the relay link closed (${code})`);
      return;
    }
    if (r.kind === "device") {
      this.goneRooms.add(r.key);
      log.warn("relay room gone, the phone must pair again", { deviceId: r.spec.deviceId, code });
    }
  }

  /** A phone finished its Noise handshake on a room. */
  private onRelayChannel(ch: RelayChannel): void {
    const key = `relay:${ch.room.key.slice(0, 16)}`;
    if (this.limiter.blocked(key)) { ch.kick(4429, "rate limited"); return; }
    if (ch.room.kind === "pairing") { void this.onRelayPair(ch, key); return; }
    // A paired room takes normal connects only: empty message 3, the stored phone static (spec section 9).
    const dev = this.devices.get(ch.room.spec.deviceId!);
    let known = false;
    try { known = !!dev?.relay && ch.payload3.length === 0 && equalBytes(b64u32(dev.relay.noiseStatic), ch.remoteStatic); } catch { known = false; }
    if (!dev) { ch.remove(4403, "device revoked"); this.syncRelayRooms(); return; }
    if (!known) {
      this.limiter.fail(key);
      audit("auth.failed", { ip: key, node: "relay", why: "unknown noise static or pairing payload" });
      ch.kick(4400, "unknown phone");
      return;
    }
    const c = Conn.relay(ch);
    ch.onText = (t) => this.onText(c, t);
    ch.onClose = (code, reason) => this.onClosed(c, code, reason);
    this.attach(c);
  }

  /**
   * Pairing over the relay (spec section 7): message 3 carries the pairing payload. The same Mac
   * confirmation as v1: pairing-pending.json, the user types the phone's code in `pair`.
   */
  private async onRelayPair(ch: RelayChannel, key: string): Promise<void> {
    const st = this.relayPairing;
    const fail = (why: string): void => {
      this.limiter.fail(key);
      log.warn("relay pairing refused", { why });
      audit("pair.failed", { ip: key, node: "relay", why });
      ch.kick(4401, "pairing refused");
    };
    if (!st || st.room !== ch.room) return fail("no active pairing");
    if (st.spent) return fail("pairing secret already used"); // spec 7.7: a second valid attempt is refused
    if (Date.now() / 1000 > st.pairing.exp) return fail("pairing expired");
    if (!ch.payload3.length) return fail("normal connect on a pairing room");
    let inputs: PairInputs;
    try {
      inputs = openPairPayload(ch.payload3, st.pairing.s, st.pairing.pid, this.relay!.publicKey, ch.remoteStatic);
      for (const k of [inputs.pubkey, inputs.approvalPubkey, inputs.watchApprovalPubkey]) x963ToKey(Buffer.from(k));
    } catch (e) {
      return fail(String((e as Error)?.message ?? e).slice(0, 80));
    }
    st.spent = true;
    // Pending first, then consume, so `pair` never sees "no secret and nothing pending" in between.
    const name = inputs.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64) || "iPhone";
    const sas = relaySas(ch.handshakeHash);
    writePending({ name, node: "", sas, exp: st.pairing.exp, via: "relay" });
    consumePairing();
    log.info("pairing waiting for confirmation on the computer", { name, via: "relay" });
    audit("pair.request", { name, node: "relay", ip: key });
    // The phone sends nothing until the Mac answers (v1 rule).
    ch.onText = () => ch.kick(4401, "pairing in progress");
    let allow: boolean | null = null;
    while (allow === null && ch.open && Date.now() / 1000 <= st.pairing.exp) {
      await new Promise((r) => setTimeout(r, 200));
      allow = readDecision(sas);
    }
    const roomSecret = inputs.roomSecret;
    if (allow !== true || !ch.open) {
      roomSecret.fill(0);
      clearPending();
      this.relayPairing = null;
      const why = !ch.open ? "phone left" : allow === false ? "pairing rejected on the computer" : "pairing not confirmed in time";
      this.limiter.fail(key);
      audit("pair.failed", { ip: key, node: "relay", why });
      log.warn("relay pairing refused", { why });
      if (ch.open) ch.sendText(JSON.stringify({ t: "err", error: "pairing refused" }));
      await ch.room.destroy(); // deleteRoom: nothing of this pairing stays at the relay
      return;
    }
    const keys = roomKeys(roomSecret, ch.room.spec.room);
    roomSecret.fill(0); // the bridge keeps the derived keys only (spec section 2)
    const verifier = keys.phoneAdmit.publicKey;
    keys.phoneAdmit.seed.fill(0);
    let d: Device;
    try {
      d = this.devices.add({
        name, pubkey: Buffer.from(inputs.pubkey), approvalPubkey: Buffer.from(inputs.approvalPubkey), watchApprovalPubkey: Buffer.from(inputs.watchApprovalPubkey),
        relay: {
          url: ch.room.spec.url, roomId: ch.room.key, pid: toB64url(st.pairing.pid), noiseStatic: toB64url(ch.remoteStatic),
          phoneVerifier: toB64url(verifier), pushEncKey: toB64url(keys.pushEncKey), collapseKey: toB64url(keys.collapseKey),
        },
      });
    } finally {
      clearPending(); // only now, so `pair` reads devices.json after the device is in it
    }
    // The same room is this device's room from now on (keeps the link, reconnects on drops).
    ch.room.spec.deviceId = d.deviceId;
    ch.room.spec.phoneVerifier = verifier;
    this.relayPairing = null;
    ch.sendText(JSON.stringify({ t: "ok", deviceId: d.deviceId }));
    try {
      await ch.room.op({ t: "pairDone", ch: ch.ch, verifier: toB64url(verifier) });
    } catch (e) {
      // Without a phone verifier at the relay the phone could never come back: undo the pairing.
      log.warn("relay pairDone failed, pairing undone", { err: String((e as Error)?.message ?? e).slice(0, 80) });
      audit("pair.failed", { ip: key, node: "relay", why: "pairDone failed", deviceId: d.deviceId });
      this.devices.remove(d.deviceId);
      if (ch.open) ch.sendText(JSON.stringify({ t: "err", error: "pairing failed" }));
      await ch.room.destroy();
      return;
    }
    log.info("device paired", { deviceId: d.deviceId, name: d.name, via: "relay" });
    audit("pair.confirmed", { deviceId: d.deviceId, name: d.name, node: "relay", room: ch.room.key.slice(0, 16) });
    if (!ch.open) return;
    // hello and v1 auth continue on this same channel (spec section 7 step 6.4).
    const c = Conn.relay(ch);
    ch.onText = (t) => this.onText(c, t);
    ch.onClose = (code, reason) => this.onClosed(c, code, reason);
    this.attach(c);
  }

  /** An alert for a relay device: sealed for its phone, through its room (spec section 11). */
  private async relayPush(deviceId: string, content: RelayPushContent, collapseName: string | undefined, event: string): Promise<void> {
    const d = this.devices.get(deviceId);
    const r = d?.relay ? this.relay?.room(d.relay.roomId) : undefined;
    if (!d?.relay || !r?.ready) { audit("push", { deviceId, kind: "alert", event, via: "relay", status: 0, reason: "relay offline" }); return; }
    let req: { ct: string; collapseId?: string };
    try {
      req = relayPushRequest(r.spec.room, b64u32(d.relay.pushEncKey), b64u32(d.relay.collapseKey), content, collapseName);
    } catch {
      audit("push", { deviceId, kind: "alert", event, via: "relay", status: 0, reason: "too large" });
      return;
    }
    try {
      const res = await r.op({ t: "push", ...req });
      audit("push", { deviceId, kind: "alert", event, via: "relay", sent: res.sent, failed: res.failed, pruned: res.pruned });
    } catch (e) {
      audit("push", { deviceId, kind: "alert", event, via: "relay", status: 0, reason: String((e as { code?: string })?.code ?? (e as Error)?.message ?? e).slice(0, 40) });
    }
  }

  // ---------- WebSocket ----------
  private onConnection(ws: WebSocket, ip: string, peer: WhoIs): void {
    const c = Conn.direct(ws, ip, peer);
    (ws as WebSocket & { alive?: boolean }).alive = true;
    ws.on("pong", () => { (ws as WebSocket & { alive?: boolean }).alive = true; });
    ws.on("message", (data, isBinary) => {
      if (isBinary) { ws.close(4400, "text only"); return; }
      this.onText(c, String(data));
    });
    ws.on("close", (code: number, reason: Buffer) => this.onClosed(c, code, reason));
    ws.on("error", () => {});
    this.attach(c);
  }

  /** Both transports: the 10 s auth timer, then hello. */
  private attach(c: Conn): void {
    this.conns.add(c);
    // Unauthenticated sockets get 10 s to authenticate.
    // terminate, not close: a half-open socket must not hold a pre-auth slot for the close handshake.
    c.authTimer = setTimeout(() => { if (!c.authed && !c.pairing) c.wire.terminate(); }, 10_000);
    c.send({ t: "hello", nonce: c.nonce, serverVersion: SERVER_VERSION, machine: this.machineFor(c), ...(this.agent.brain ? { brain: this.agent.brain().current } : {}) });
  }

  /** One v1 text message from either transport. */
  private onText(c: Conn, text: string): void {
    let m: Req;
    try {
      m = JSON.parse(text);
      if (!m || typeof m !== "object" || typeof m.t !== "string") throw new Error();
    } catch {
      if (!c.authed) c.wire.close(4400, "bad message");
      else c.send({ t: "err", error: "bad message" });
      return;
    }
    this.onMessage(c, m).catch((e) => {
      // Terminal capability errors (groups, moves, focus) carry a sentence for people plus a code.
      const known = e instanceof ClientError || e instanceof TerminalError;
      const msg = known ? e.message : String((e as Error)?.message ?? e).slice(0, 200);
      if (!known) log.warn("request failed", { t: m.t, err: msg });
      c.send({ t: "err", id: m.id, error: msg, ...(known && e.code ? { code: e.code } : {}) });
    });
  }

  private onClosed(c: Conn, code: number, reason: Buffer | string): void {
    if (c.authTimer) clearTimeout(c.authTimer);
    this.conns.delete(c);
    this.frames.unsubscribeAll(c);
    this.takeover?.onClose(c);
    this.voice.onClose(c);
    if (c.authed) {
      this.keepAwake.release();
      // One line per close (no flood). The reason is peer text: at most 123 bytes by the protocol,
      // control characters replaced, clipped again here.
      log.info("client disconnected", { deviceId: c.deviceId, code, reason: peerText(reason), clients: this.authedClients, ...(c.relay ? { via: "relay" } : {}) });
    }
  }

  private reply(c: Conn, m: Req, payload: Record<string, unknown> = {}): void {
    // The request id and type always win over payload fields of the same name.
    c.send({ ...payload, t: "ok", ...(m.id !== undefined ? { id: m.id } : {}) });
  }

  private authFail(c: Conn, m: Req, why: string): void {
    this.limiter.fail(c.ip);
    log.warn("auth failed", { ip: c.ip, why });
    audit(m.t === "pair" ? "pair.failed" : "auth.failed", { ip: c.ip, node: c.peer.node, why });
    c.send({ t: "err", id: m.id, error: "auth failed" });
    c.wire.close(4401, "auth failed");
  }

  private async onMessage(c: Conn, m: Req): Promise<void> {
    if (!c.authed) {
      if (this.limiter.blocked(c.ip)) { c.send({ t: "err", id: m.id, error: "rate limited" }); c.wire.close(4429, "rate limited"); return; }
      if (c.pairing) { c.wire.close(4401, "pairing in progress"); return; }
      // Relay pairing happens only in Noise message 3 (onRelayPair), never as a v1 `pair` message.
      if (m.t === "pair" && c.relay) return this.authFail(c, m, "v1 pair over the relay");
      if (m.t === "pair") return this.onPair(c, m);
      if (m.t === "auth") return this.onAuth(c, m);
      c.wire.close(4401, "not authenticated");
      return;
    }
    // Re-check on every request: a revoked or expired device stops at once, not at the next poll.
    if (!this.devices.get(c.deviceId!)) {
      this.tokens.revokeDevice(c.deviceId!);
      c.wire.close(4403, "device revoked");
      return;
    }
    // lastSeen means "active", throttled to one write per hour, so a long session never expires.
    if (Date.now() - c.touchedAt > 3600_000) { c.touchedAt = Date.now(); this.devices.touch(c.deviceId!); }
    await this.dispatch(c, m);
  }

  private async onPair(c: Conn, m: Req): Promise<void> {
    const active = activePairing();
    if (!active) return this.authFail(c, m, "no active pairing");
    let keys: PairKeys;
    try {
      keys = {
        pubkey: fromB64(str(m.pubkey, "pubkey", 200)),
        approvalPubkey: fromB64(str(m.approvalPubkey, "approvalPubkey", 200)),
        watchApprovalPubkey: fromB64(str(m.watchApprovalPubkey, "watchApprovalPubkey", 200)),
      };
      for (const k of Object.values(keys)) x963ToKey(k);
    } catch {
      return this.authFail(c, m, "bad pubkey, approvalPubkey or watchApprovalPubkey");
    }
    const hexes = new Set(Object.values(keys).map((k) => k.toString("hex")));
    if (hexes.size !== 3) return this.authFail(c, m, "the three keys must differ");
    if (typeof m.mac !== "string" || !checkPairMac(active.secret, keys, m.mac)) return this.authFail(c, m, "bad pairing mac");
    if (!c.peer.nodeId) return this.authFail(c, m, "peer has no tailscale node id");

    // The Mac user compares the SAS with the phone and answers y/n in `pajama pair`.
    const name = typeof m.name === "string" ? m.name.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 64) || "iPhone" : "iPhone";
    const sas = pairingSas(this.fp, keys, active.secret);
    c.pairing = true;
    // Pending first, then consume, so `pajama pair` never sees "no secret and nothing pending" in between.
    writePending({ name, node: c.peer.node, sas, exp: active.exp });
    consumePairing(); // single use: a second phone with the same QR gets "no active pairing"
    log.info("pairing waiting for confirmation on the computer", { name, node: c.peer.node });
    audit("pair.request", { name, node: c.peer.node, ip: c.ip });
    let allow: boolean | null = null;
    try {
      while (allow === null && c.wire.open && Date.now() / 1000 <= active.exp) {
        await new Promise((r) => setTimeout(r, 200));
        allow = readDecision(sas);
      }
    } finally {
      c.pairing = false;
    }
    if (allow !== true || !c.wire.open) {
      clearPending();
      if (!c.wire.open) return;
      return this.authFail(c, m, allow === false ? "pairing rejected on the computer" : "pairing not confirmed in time");
    }
    // Fresh 10 s to send `auth` on this socket.
    if (c.authTimer) clearTimeout(c.authTimer);
    c.authTimer = setTimeout(() => { if (!c.authed) c.wire.terminate(); }, 10_000);
    let d;
    try {
      d = this.devices.add({ name, ...keys, node: c.peer.node, nodeId: c.peer.nodeId });
    } finally {
      clearPending(); // only now, so `pajama pair` reads devices.json after the device is in it
    }
    log.info("device paired", { deviceId: d.deviceId, name: d.name, node: c.peer.node });
    audit("pair.confirmed", { deviceId: d.deviceId, name: d.name, node: c.peer.node, nodeId: c.peer.nodeId });
    this.reply(c, m, { deviceId: d.deviceId });
  }

  private onAuth(c: Conn, m: Req): void {
    const deviceId = typeof m.deviceId === "string" ? m.deviceId : "";
    const dev = deviceId ? this.devices.get(deviceId) : undefined;
    const nonce = c.nonce;
    c.nonce = null; // one attempt per nonce
    if (!dev || !nonce || typeof m.sig !== "string") return this.authFail(c, m, "unknown device or missing sig");
    // A relay device authenticates only through its own room, a direct device only directly.
    if (!!dev.relay !== !!c.relay) return this.authFail(c, m, dev.relay ? "relay device on the direct path" : "direct device on the relay");
    if (c.relay && dev.relay && dev.approvalPubkey && dev.watchApprovalPubkey) {
      // v2 (spec section 9): the signature binds to this Noise handshake, and the phone's Noise static
      // and room must be the ones stored at pairing. Together they replace Tailscale whois + node id.
      let staticOk = false;
      try { staticOk = equalBytes(b64u32(dev.relay.noiseStatic), c.relay.remoteStatic) && dev.relay.roomId === c.relay.room.key; } catch { staticOk = false; }
      if (!staticOk) return this.authFail(c, m, "noise static or room does not match the device");
      const h = c.relay.handshakeHash;
      const watch = m.scope === "watch";
      const ok = watch
        ? verifyP256(Buffer.from(dev.watchApprovalPubkey, "base64"), watchAuthMessageV2(nonce, h, deviceId), m.sig)
        : verifyP256(Buffer.from(dev.pubkey, "base64"), authMessageV2(nonce, h, deviceId), m.sig);
      if (!ok) return this.authFail(c, m, "bad signature");
      return this.authOk(c, m, deviceId, watch);
    }
    if (!dev.nodeId || !dev.approvalPubkey || !dev.watchApprovalPubkey) {
      // Paired before node binding and approval keys: needs a new pairing. Not an attack, so no rate-limit strike.
      log.warn("legacy device, re-pair needed", { deviceId });
      audit("auth.failed", { ip: c.ip, deviceId, why: "legacy device" });
      c.send({ t: "err", id: m.id, error: "device must be paired again" });
      c.wire.close(4403, "re-pair needed");
      return;
    }
    if (dev.nodeId !== c.peer.nodeId) return this.authFail(c, m, "device used from another tailscale node");
    // scope "watch": the iPhone in the background serving its watch, signed with the watch key (no Face ID).
    const watch = m.scope === "watch";
    const ok = watch
      ? verifyP256(Buffer.from(dev.watchApprovalPubkey, "base64"), watchAuthMessage(nonce, this.fp, deviceId), m.sig)
      : verifyP256(Buffer.from(dev.pubkey, "base64"), authMessage(nonce, this.fp, deviceId), m.sig);
    if (!ok) return this.authFail(c, m, "bad signature");
    this.authOk(c, m, deviceId, watch);
  }

  /** Signature and binding verified (either transport): the same session setup for both. */
  private authOk(c: Conn, m: Req, deviceId: string, watch: boolean): void {
    c.authed = true;
    c.deviceId = deviceId;
    c.scope = watch ? "watch" : "full";
    this.keepAwake.acquire();
    this.devices.touch(deviceId);
    c.touchedAt = Date.now();
    log.info("client authenticated", { deviceId, node: c.peer.node, scope: c.scope, clients: this.authedClients });
    audit("auth.ok", { deviceId, node: c.peer.node, ip: c.ip, scope: c.scope });
    if (watch) {
      // No session token: uploads, screenshots and takeover stay behind Face ID.
      this.reply(c, m, { scope: "watch" });
      c.send({ t: "tree", ...this.clientTree() });
    } else {
      const tok = this.tokens.issue(deviceId);
      c.token = tok.token;
      this.reply(c, m, { sessionToken: tok.token, expiresAt: tok.expiresAt });
      c.send({ t: "tree", ...this.clientTree() });
      this.takeover?.onAuthed(c);
    }
    if (!this.iterm.connected) {
      c.send({ t: "notice", level: "warn", text: this.iterm.permissionProblem ?? "iTerm2 is not connected" });
    }
  }

  private async dispatch(c: Conn, m: Req): Promise<void> {
    const it = this.iterm;
    if (c.scope === "watch") {
      const why = watchRefusal(m, this.watchPolicy.get(c.deviceId));
      if (why) { audit("watch.refused", { deviceId: c.deviceId, t: String(m.t).slice(0, 40), code: why.code }); throw new ClientError(why.message, why.code); }
    }
    // Relay channels carry JSON only: no HTTPS side channel (preview, screenshot fetch) and no binary frames (takeover).
    if (c.relay && RELAY_UNSUPPORTED.has(m.t)) throw new ClientError(`E_RELAY_UNSUPPORTED: ${m.t} needs the direct Tailscale connection`, "E_RELAY_UNSUPPORTED");
    switch (m.t) {
      case "ping": return this.reply(c, m);
      case "token.refresh": {
        this.tokens.revoke(c.token, 30_000); // the old token dies 30 s after the refresh (in-flight uploads)
        const tok = this.tokens.issue(c.deviceId!);
        c.token = tok.token;
        if (Date.now() - c.touchedAt > 3600_000) { c.touchedAt = Date.now(); this.devices.touch(c.deviceId!); }
        return this.reply(c, m, { sessionToken: tok.token, expiresAt: tok.expiresAt });
      }
      case "snapshot": {
        await it.relist();
        const tree = this.clientTree();
        this.reply(c, m, { ...tree });
        c.send({ t: "tree", ...tree });
        return;
      }
      case "subscribe": {
        const sid = id(m.sessionId, "sessionId");
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        c.subs.add(sid);
        await this.frames.subscribe(sid, c).catch((e) => { c.subs.delete(sid); throw e; });
        return this.reply(c, m);
      }
      case "unsubscribe": {
        const sid = id(m.sessionId, "sessionId");
        c.subs.delete(sid);
        this.frames.unsubscribe(sid, c);
        return this.reply(c, m);
      }
      case "input": {
        const sid = id(m.sessionId, "sessionId");
        const text = str(m.text, "text", MAX_TEXT);
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        await this.inputLocks.run(sid, async () => {
          await this.requireClaudeTarget(sid, m, c);
          await it.sendText(sid, text);
          if (m.expect === "waiting") this.lastDialogAnswer.set(sid, Date.now());
        });
        return this.reply(c, m);
      }
      case "key": {
        const sid = id(m.sessionId, "sessionId");
        const k = keyBytes(m.key);
        if (!k) throw new ClientError("unknown key");
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        await this.inputLocks.run(sid, async () => {
          await this.requireClaudeTarget(sid, m, c);
          await it.sendText(sid, k);
          if (m.expect === "waiting") this.lastDialogAnswer.set(sid, Date.now());
        });
        return this.reply(c, m);
      }
      case "replies": {
        // Claude's recent answers in this tab as source text, for clean copying (no wraps or quote bars).
        const sid = id(m.sessionId, "sessionId");
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        const last = this.lastClaude.get(sid);
        const dirs = [path.join(os.homedir(), ".claude"), ...listAccounts().map((a) => a.dir).filter((d): d is string => !!d)];
        const file = last ? findTranscript(last.claudeSessionId, last.cwd, dirs) : null;
        return this.reply(c, m, { replies: file ? readReplies(file) : [] });
      }
      case "scrollback": {
        const sid = id(m.sessionId, "sessionId");
        const n = Math.max(1, Math.min(10_000, Math.floor(Number(m.lines) || 500)));
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        // Fetch N plus a screen, drop blank rows below the content, return the last N.
        const rows = it.findSession(sid)?.rows ?? 0;
        const contents = await it.trailingLines(sid, n + rows);
        let end = contents.length;
        while (end > 0 && !contents[end - 1].text.trim()) end--;
        const lines = contents.slice(Math.max(0, end - n), end).map((l) => l.ansi);
        return this.reply(c, m, { lines });
      }
      case "tab.create": {
        const groupId = m.groupId === undefined || m.groupId === null ? undefined : id(m.groupId, "groupId");
        if (m.claude !== undefined && typeof m.claude !== "boolean") throw new ClientError("claude must be a boolean");
        const command = optStr(m.command, "command", 8192);
        // ROUND8 B: `provider` starts that CLI, `claude:true` stays the same as provider claude.
        const provider = m.provider === undefined || m.provider === null ? (m.claude ? "claude" : null) : this.provider(m.provider);
        if (m.claude && provider !== "claude") throw new ClientError("claude:true goes only with provider claude");
        if (provider && command) throw new ClientError(`${m.claude ? "claude" : "provider"} and command are exclusive`);
        if (m.account !== undefined && !provider) throw new ClientError("account needs claude:true or a provider");
        const resume = optBool(m.resume, "resume");
        if (resume && !provider) throw new ClientError("resume needs claude:true or a provider");
        // Before the tab exists: an unknown account or provider creates nothing.
        const account = provider ? this.account(m.account, provider) : null;
        const cwd = optStr(m.cwd, "cwd", 1024);
        const r = await it.createTab({ groupId, cwd, command, profile: optStr(m.profile, "profile", 200) });
        if (!provider) return this.reply(c, m, { tabId: r.tabId, sessionId: r.sessionId });
        const st = await this.inputLocks.run(r.sessionId, async () => {
          await this.waitForTabShell(r.sessionId);
          return this.startAgent(r.sessionId, c, provider, account!, resume, cwd);
        });
        return this.reply(c, m, { tabId: r.tabId, sessionId: r.sessionId, ...st });
      }
      case "claude.start":
      case "agent.start": {
        const sid = id(m.sessionId, "sessionId");
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        const provider = m.t === "claude.start" ? "claude" : m.provider === undefined || m.provider === null ? DEFAULT_PROVIDER : this.provider(m.provider);
        const account = this.account(m.account, provider);
        const resume = optBool(m.resume, "resume");
        const st = await this.inputLocks.run(sid, () => this.startAgent(sid, c, provider, account, resume));
        return this.reply(c, m, st);
      }
      case "watch.policy.set": {
        // Full scope only (watchscope.ts refuses it): the iPhone's quick replies and its "Answer
        // Claude prompts from watch" setting, the only things a watch-scope connection may then type.
        const presets = normalizePresets(m.presets);
        if (!presets) throw new ClientError("presets must be a list of strings");
        if (typeof m.promptAnswers !== "boolean") throw new ClientError("promptAnswers must be a boolean");
        const p = this.watchPolicy.setPolicy(c.deviceId!, presets, m.promptAnswers);
        audit("watch.policy", { deviceId: c.deviceId, presets: presets.length, promptAnswers: m.promptAnswers });
        return this.reply(c, m, { presets: p.presets, promptAnswers: p.promptAnswers, recentFolders: p.recentFolders });
      }
      case "tab.account": {
        // Tab details: the only place the email goes on the wire.
        const sid = id(m.sessionId, "sessionId");
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        const kinded = this.kinds.annotate(it.tree).tabs.flatMap((t) => t.sessions).find((s) => s.id === sid);
        const account = kinded?.kind === "claude" ? await this.detector.details(sid) : null;
        return this.reply(c, m, { sessionId: sid, account });
      }
      case "usage.get": return this.reply(c, m, { accounts: this.usage.current(), machine: this.machineRef });
      case "health.get": this.health.poll(); return this.reply(c, m, { ...this.health.current(), machine: this.machineRef });
      case "tab.close": await it.closeTab(this.knownTab(m.tabId)); return this.reply(c, m);
      case "tab.move": {
        const tabId = this.knownTab(m.tabId);
        const groupId = m.groupId === null ? null : m.groupId === undefined ? undefined : id(m.groupId, "groupId");
        const index = m.index === undefined || m.index === null ? undefined : Math.floor(Number(m.index));
        if (index !== undefined && !Number.isFinite(index)) throw new ClientError("index is invalid");
        await it.moveTab(tabId, groupId, index);
        return this.reply(c, m);
      }
      case "tab.rename": await it.renameTab(this.knownTab(m.tabId), str(m.title, "title", 200)); return this.reply(c, m);
      case "session.rename": {
        // An empty name clears it: the pane shows its own title again.
        const sid = id(m.sessionId, "sessionId");
        if (!it.findSession(sid)) throw new ClientError("unknown session");
        if (typeof m.name !== "string" || m.name.length > PANE_NAME_MAX * 2) throw new ClientError("name must be a string");
        const live = new Set(it.tree.tabs.flatMap((t) => t.sessions.map((s) => s.id)));
        const name = this.paneNames.set(sid, m.name, live);
        // The Mac shows it too. A backend that cannot name panes keeps it on the bridge only.
        if (name && it.renameSession) await it.renameSession(sid, name).catch((e) => log.warn("pane rename on the Mac failed", { err: String((e as Error)?.message ?? e) }));
        this.scheduleTree();
        return this.reply(c, m, { name });
      }
      case "tab.focus": await it.focusTab(this.knownTab(m.tabId)); return this.reply(c, m);
      case "group.create": {
        const name = str(m.name, "name", 100);
        if (!isHexColor(m.color)) throw new ClientError("color must be #rrggbb");
        let tabIds: string[] | undefined;
        if (Array.isArray(m.tabIds) && m.tabIds.length) tabIds = m.tabIds.map((t) => this.knownTab(t));
        const parentId = m.parentId == null ? undefined : this.knownGroup(m.parentId);
        const r = await it.createGroup(name, m.color, tabIds, parentId);
        return this.reply(c, m, r);
      }
      case "group.parent": {
        const parentId = m.parentId == null ? null : this.knownGroup(m.parentId);
        await it.setGroupParent(this.knownGroup(m.groupId), parentId);
        return this.reply(c, m);
      }
      case "group.rename": await it.renameGroup(this.knownGroup(m.groupId), str(m.name, "name", 100)); return this.reply(c, m);
      case "group.color": {
        if (!isHexColor(m.color)) throw new ClientError("color must be #rrggbb");
        await it.colorGroup(this.knownGroup(m.groupId), m.color);
        return this.reply(c, m);
      }
      case "group.delete": await it.deleteGroup(this.knownGroup(m.groupId)); return this.reply(c, m);
      case "prompts.list": return this.reply(c, m, { prompts: listPrompts() ?? [] });
      case "ports.list": {
        const ports = await listPorts(this.ownPorts(), await this.sessionTitlesByPid());
        return this.reply(c, m, { ports, machine: this.machineRef });
      }
      case "ports.open": {
        const port = Math.floor(Number(m.port));
        if (!(port > 0 && port < 65536)) throw new ClientError("port is invalid");
        const listening = await listPorts(this.ownPorts(), await this.sessionTitlesByPid());
        const hit = listening.find((p) => p.port === port);
        if (!hit) throw new ClientError("nothing listens on that port");
        // Only dev servers started from a terminal open directly. Anything else (DevTools, databases)
        // needs force:true, which the phone sends only after the user confirmed a warning.
        if (!hit.terminal && m.force !== true) throw new ClientError("port is not from a terminal, confirm and resend with force");
        const url = await this.preview!.open(port, c.deviceId!, hit.dialHost, hit.listeners.map((l) => l.pid));
        audit("preview.open", { deviceId: c.deviceId, port, process: hit.process, terminal: hit.terminal });
        return this.reply(c, m, { url, machine: this.machineRef });
      }
      case "agent.say": {
        const text = str(m.text, "text", 8000);
        const source = m.source === "watch" ? "watch" : m.source === "phone-talk" ? "phone-talk" : "phone";
        // A real turn can wait 30+ s on an approval, so reply now and run the turn in the background.
        this.reply(c, m);
        void Promise.resolve().then(() => this.agent.say(text, source)).catch((e) => {
          log.warn("agent turn failed", { err: String((e as Error)?.message ?? e).slice(0, 200) });
          this.broadcast({ t: "agent.status", state: "idle", detail: "error" });
        });
        return;
      }
      case "stt": {
        const format = m.format === "wav" ? "wav" : m.format === "m4a" ? "m4a" : null;
        if (!format) throw new ClientError("format must be m4a or wav");
        if (typeof m.audio !== "string" || m.audio.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(m.audio)) throw new ClientError("audio must be base64");
        if (this.sttBusy.has(c)) throw new ClientError("a transcription is still running", "E_BUSY");
        const audio = Buffer.from(m.audio, "base64");
        this.sttBusy.add(c);
        audit("stt", { deviceId: c.deviceId, bytes: audio.length, scope: c.scope });
        try {
          return this.reply(c, m, { text: await transcribe(audio, format, { languages: this.cfg.speechLanguages }) });
        } catch (e) {
          const why = e instanceof SttError ? e.message : "transcription failed";
          log.warn("stt failed", { err: why });
          throw new ClientError(why, "E_STT");
        } finally {
          this.sttBusy.delete(c);
        }
      }
      case "agent.approve": return this.onApprove(c, m);
      case "agent.reset": this.agent.reset(); this.voice.stop("stopped"); return this.reply(c, m);
      case "voice.subscribe": {
        // Bridge voice is binary PCM: a relay phone speaks the text itself.
        const r = this.voice.subscribe(c, c.relay ? false : optBool(m.enabled, "enabled"));
        return this.reply(c, m, c.relay ? { ...r, voice: false } : r);
      }
      case "voice.stop": this.voice.stopViewer(c); return this.reply(c, m); // review H5: only this phone, agent.reset stops all
      case "agent.history": {
        const before = m.before === undefined || m.before === null ? undefined : Number(m.before);
        if (before !== undefined && (!Number.isInteger(before) || before < 1)) throw new ClientError("before must be a positive integer");
        const limit = m.limit === undefined || m.limit === null ? undefined : Number(m.limit);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) throw new ClientError("limit must be 1..200");
        const h = this.agent.history?.(before, limit) ?? { threadId: null, items: [], more: false };
        return this.reply(c, m, { threadId: h.threadId, items: h.items, more: h.more });
      }
      case "agent.active": this.agent.markActive?.(); return this.reply(c, m);
      // ROUND8 C: a settings change from an authenticated phone, audited, no approval key (it runs nothing).
      case "agent.brain.get": {
        if (!this.agent.brain) throw new ClientError("E_NO_BRAIN: this agent has one fixed brain", "E_NO_BRAIN");
        return this.reply(c, m, { ...this.agent.brain() });
      }
      case "agent.brain.set": {
        if (!this.agent.setBrain) throw new ClientError("E_NO_BRAIN: this agent has one fixed brain", "E_NO_BRAIN");
        const choice = { provider: str(m.provider, "provider", 20), ...(m.model === undefined || m.model === null ? {} : { model: str(m.model, "model", 80) }) };
        const setBrain = this.agent.setBrain.bind(this.agent);
        const r = (() => { try { return setBrain(choice); } catch (e) {
          const code = String((e as { code?: unknown })?.code ?? "");
          if (/^E_[A-Z_]+$/.test(code)) throw new ClientError(`${code}: ${String((e as Error).message).slice(0, 200)}`, code);
          throw e;
        } })();
        audit("agent.brain.set", { deviceId: c.deviceId, provider: r.current.provider, model: r.current.model });
        return this.reply(c, m, { ...r });
      }
      case "agent.brief.get": {
        if (typeof this.agent.brief !== "function") throw new ClientError("the briefing is not available on this bridge", "E_NO_BRIEF");
        c.briefs = true;
        return this.reply(c, m, this.briefWire(await this.agent.brief()));
      }
      case "push.register": {
        const kind: PushKind = m.kind === "liveactivity" ? "liveactivity" : m.kind === "alert" ? "alert" : (() => { throw new ClientError("kind must be alert or liveactivity"); })();
        if (!isPushToken(m.token)) throw new ClientError("token must be 64 to 200 hex characters");
        // A seal (docs/attention.md section 3) makes this device's alerts sealed, so they can carry labels.
        const seal = kind === "alert" && m.seal !== undefined ? parseSeal(m.seal) : null;
        if (kind === "alert" && m.seal !== undefined && !seal) throw new ClientError("seal must be {key: 32 bytes, room: 16 bytes} in b64url");
        this.push.register(c.deviceId!, kind, m.token, seal);
        audit("push.register", { deviceId: c.deviceId, kind, enabled: this.push.enabled, sealed: !!seal });
        return this.reply(c, m, { enabled: this.push.enabled, ...(kind === "alert" ? { sealed: this.push.sealedFor(c.deviceId!) } : {}) });
      }
      case "push.unregister": {
        const kind = m.kind === "alert" || m.kind === "liveactivity" ? m.kind : undefined;
        this.push.unregister(c.deviceId!, kind);
        audit("push.unregister", { deviceId: c.deviceId, kind: kind ?? "all" });
        return this.reply(c, m);
      }
      case "mac.clipboard.set":
      case "mac.challenge":
      case "mac.clipboard.get":
      case "mac.open":
      case "mac.screenshot":
        if (!IS_MAC) throw new ClientError(`E_NOT_ON_MACHINE: ${m.t} is macOS only, ${this.cfg.machineName} runs ${process.platform}`, "E_NOT_ON_MACHINE");
        return this.onMacAction(c, m);
      case "takeover.accept":
      case "takeover.tap":
      case "takeover.scroll":
      case "takeover.text":
      case "takeover.key":
      case "takeover.compose":
      case "takeover.done": {
        if (!this.takeover) throw new ClientError(`E_NOT_ON_MACHINE: takeover is not available on ${this.cfg.machineName}`, "E_NOT_ON_MACHINE");
        try {
          return this.reply(c, m, await this.takeover.handle(c, m));
        } catch (e) {
          if (e instanceof TakeoverError) throw new ClientError(e.message, e.code);
          throw e;
        }
      }
      default: throw new ClientError(`unknown type ${m.t}`);
    }
  }

  /** hello.machine: which box this bridge is, for labels and per-machine keys in the app (ROUND2 item 6/7). */
  get machine(): { id: string; name: string; os: string; backend: string; features: string[]; desktopHost?: string; providers: ReturnType<typeof providersHello> } {
    // Full-desktop fallback: only while Screen Sharing listens, and only the bridge's own tailnet name.
    const desktopHost = this.dnsName && this.desktop?.available() ? this.dnsName : "";
    return { ...this.machineRef, os: process.platform, backend: this.cfg.backend, ...(desktopHost ? { desktopHost } : {}), features: [...(desktopHost ? ["takeover.desktop"] : []), ...(IS_MAC ? ["mac.clipboard", "mac.open", "mac.screenshot", "keepAwake"] : []), "accounts", "usage", "resume", "replies", "push.prompt", "watch.policy", ...(this.iterm.nestedGroups ? ["groups.nest"] : []), ...(this.composite.groupsEverywhere ? ["groups.any"] : []), ...(this.health?.available ? ["health"] : []), ...(this.takeover ? ["takeover"] : []), ...(typeof this.agent?.brief === "function" ? ["brief"] : []), ...(this.hooks?.listening ? ["hooks"] : []), ...(this.voice.available() ? ["voice"] : []), ...(keyFileProblem() === null ? ["stt"] : []), ...(hasPrompts() ? ["prompts"] : []), "providers"], providers: providersHello(installedProvidersCached()) };
  }

  /**
   * hello.machine for one connection. A relay Conn gets `transport: "relay"` and no feature that needs
   * the direct path (screenshot fetch, takeover, desktop, bridge voice). Upload and port preview have no
   * feature flag: the app hides them when `transport` is "relay" (PLAN.md "Relay mode").
   */
  private machineFor(c: Conn): Omit<BridgeServer["machine"], "desktopHost"> & { desktopHost?: string; transport?: "relay" } {
    const m = this.machine;
    if (!c.relay) return m; // direct hello stays exactly as before
    const { desktopHost: _direct, ...rest } = m;
    return { ...rest, features: m.features.filter((f) => !RELAY_HIDDEN_FEATURES.has(f)), transport: "relay" };
  }

  private async onMacAction(c: Conn, m: Req): Promise<void> {
    switch (m.t) {
      case "mac.clipboard.set": {
        if (typeof m.text !== "string" || Buffer.byteLength(m.text) > MAX_CLIPBOARD) throw new ClientError("text must be a string up to 64 KB");
        await clipboardSet(m.text);
        audit("mac.clipboard.set", { deviceId: c.deviceId, length: m.text.length });
        return this.reply(c, m);
      }
      case "mac.challenge": {
        if (!isMacAction(m.action)) throw new ClientError("action must be clipboard.get or screenshot");
        return this.reply(c, m, this.macChallenges.issue(c.deviceId!, m.action));
      }
      case "mac.clipboard.get": {
        this.requireMacSig(c, m, "clipboard.get");
        const r = await clipboardGet();
        audit("mac.clipboard.get", { deviceId: c.deviceId, length: r.text.length, truncated: r.truncated });
        return this.reply(c, m, r);
      }
      case "mac.open": {
        let href: string;
        try { href = await openUrl(m.url); } catch (e) { throw new ClientError((e as Error).message); }
        audit("mac.open", { deviceId: c.deviceId, host: new URL(href).host });
        return this.reply(c, m, { url: href });
      }
      case "mac.screenshot": {
        this.requireMacSig(c, m, "screenshot");
        let r: { id: string; expiresAt: number };
        try { r = await this.screenshots!.capture(c.deviceId!); } catch (e) { throw new ClientError((e as Error).message); }
        audit("mac.screenshot", { deviceId: c.deviceId, id: r.id });
        // Not `id`: that field is the request id of every reply.
        return this.reply(c, m, { screenshotId: r.id, path: `/v1/screenshot/${r.id}`, expiresAt: r.expiresAt });
      }
      default: throw new ClientError(`unknown type ${m.t}`);
    }
  }

  /**
   * `requireClaude:true` (watch quick replies): fresh Provenance check right before writing, and with
   * `expect` also a fresh status + screen read that must still show the state the user saw.
   */
  /**
   * A fresh tab runs .zshrc children (subshells, zoxide, nvm) before its shell reads input. Waits
   * at least 3 s, then until the job is the tab's own shell with the same pid on two reads 500 ms
   * apart (max 20 s). startClaude re-checks everything, so a timeout only means a refusal there.
   */
  private async waitForTabShell(sid: string): Promise<void> {
    await sleep(CLAUDE_SHELL_WAIT_MS);
    const end = Date.now() + 20_000;
    let last = "";
    while (Date.now() < end) {
      const [j, jp, rp] = await this.iterm.sessionVars(sid, ["jobName", "jobPid", "pid"]).catch(() => [null, null, null]);
      const proc = isShellJob(typeof j === "string" ? j : null) ? await procInfo(Number(jp)) : null;
      const key = proc && proc.ppid === Number(rp) && proc.foreground && realShell(proc) ? `${j}:${jp}` : "";
      if (key && key === last) return;
      last = key;
      await sleep(500);
    }
  }

  /**
   * Types `claude` (`claude --continue` with `resume`) + Enter into the tab's own idle shell. Job, pids, uid and cwd are read fresh (cwd
   * from the kernel, not iTerm2's program-settable `path`). With auto-trust configured, a cwd inside a
   * git work tree strictly below a configured root is auto-trusted in ~/.claude.json first (trust.ts),
   * anywhere else (and always when auto-trust is off, the default) Claude's own trust prompt shows. Every start, refusal, failure and auto-trust is audited.
   */
  private async startAgent(sid: string, c: Conn, provider: ProviderId, account: Account, resume = false, requestedCwd?: string): Promise<{ trusted: boolean; cwd: string | null; account: string; resume: boolean; provider: ProviderId; resumed?: "tab" | "folder" }> {
    // Claude keeps its audit names, the other CLIs log agent.start with the provider (ROUND8 B).
    const ev = provider === "claude" ? "claude.start" : "agent.start";
    const tag = provider === "claude" ? {} : { provider };
    const refuse = (bad: { code: string; message: string }): never => {
      audit(`${ev}.refused`, { deviceId: c.deviceId, sessionId: sid, account: account.id, resume, ...tag, why: bad.code });
      throw new ClientError(bad.message, bad.code);
    };
    // Typed a moment ago but not forked yet: no check can see it, so the bridge remembers its own start.
    if (Date.now() - (this.claudeStarted.get(sid) ?? -Infinity) < CLAUDE_START_HOLD_MS) {
      refuse(provider === "claude" ? { code: "E_ALREADY_CLAUDE", message: "E_ALREADY_CLAUDE: Claude was just started in this session" }
        : { code: "E_ALREADY_AGENT", message: "E_ALREADY_AGENT: an agent was just started in this session" });
    }
    const [j, jp, rp] = await this.iterm.sessionVars(sid, ["jobName", "jobPid", "pid"]);
    const job = typeof j === "string" && j ? j : null;
    const jobPid = Number(jp);
    const byName = claudeStartRefusal(job) ?? ((await this.provenance.isClaudeFresh(sid)) ? claudeStartRefusal("claude") : null);
    if (byName) refuse(byName);
    const proc = await procInfo(jobPid);
    // iTerm2's jobName lags right after a program starts (it can still say zsh while Claude runs), so
    // the kernel decides: the tab's own shell must lead the tty's foreground process group.
    const shellBad = claudeStartRefusal(job, proc && { isTabShell: proc.ppid === Number(rp) && realShell(proc), inFront: proc.foreground, sameUser: proc.uid === process.getuid?.() });
    if (shellBad) refuse(shellBad);
    // The watch starts Claude only where the iPhone itself started it lately (the real folder, read from the kernel).
    if (c.scope === "watch" && !this.watchPolicy.isRecentFolder(c.deviceId, proc!.cwd)) {
      refuse({ code: "E_NEEDS_FACE_ID", message: "the watch can only start Claude in a folder you used from the iPhone recently" });
    }
    // Trust goes into the account's own .claude.json (CLAUDE_CONFIG_DIR moves it there). Codex and
    // agy keep their own folder trust prompts: Pajama never writes their trust lists.
    // Off unless config.json `autoTrust` turns it on (roots, excludes and owners all come from there).
    const at = this.cfg.autoTrust;
    const t: ReturnType<typeof autoTrust> = provider === "claude"
      ? autoTrust(proc!.cwd, { claudeJson: claudeJsonFor(account), ...(at ? { roots: at.roots, excluded: at.excludes, owners: at.owners } : {}) })
      : { trusted: false, path: null, reason: "the CLI asks itself" };
    if (t.trusted) audit("trust.auto", { deviceId: c.deviceId, sessionId: sid, account: account.id, path: t.path, changed: t.changed });
    // The trust write can wait for a lock: make sure the same shell is still in front.
    const [j2, jp2] = await this.iterm.sessionVars(sid, ["jobName", "jobPid"]);
    const still = await procInfo(jobPid);
    if (j2 !== j || Number(jp2) !== jobPid || !still?.foreground) refuse({ code: "E_TARGET_CHANGED", message: "E_TARGET_CHANGED: the session changed, try again" });
    const cwd = t.path ?? proc!.cwd;
    // What "resume" turned into: this tab's own chat, or the folder's newest (`--continue`).
    let resumed: "tab" | "folder" | undefined;
    try {
      // Ctrl-C drops a half-typed line (and a continuation prompt) in the idle shell first.
      await this.iterm.sendText(sid, "\x03");
      await sleep(150);
      // Resume in a tab continues that tab's own last conversation when it is known (same folder,
      // transcript in this account), not the folder's newest one from some other terminal.
      const own = resume && provider === "claude" ? this.lastClaude.resumable(sid, account.dir ?? path.join(os.homedir(), ".claude")) : null;
      resumed = own ? "tab" : resume ? "folder" : undefined;
      await this.iterm.sendText(sid, agentCommand(provider, account, { resume, resumeId: own?.id, resumeCwd: own && own.cwd !== proc!.cwd ? own.cwd : null, permissionMode: this.cfg.claudePermissionMode }) + "\r");
      this.claudeStarted.set(sid, Date.now());
      // agy and the Gemini CLI have no accounts: nothing to show until detection runs.
      if (PROVIDERS[provider].accountEnv) this.sessionAccounts.set(sid, { account: account.id, label: account.label, at: Date.now(), seen: false });
      this.scheduleTree();
    } catch (e) {
      audit(`${ev}.failed`, { deviceId: c.deviceId, sessionId: sid, account: account.id, resume, ...tag, cwd });
      throw e;
    }
    audit(ev, { deviceId: c.deviceId, sessionId: sid, account: account.id, resume, ...tag, cwd, trusted: t.trusted, ...(t.trusted ? {} : { why: t.reason }) });
    // A Claude start behind Face ID makes its folder one the watch may start Claude in later.
    if (c.scope !== "watch" && provider === "claude" && c.deviceId) {
      try { this.watchPolicy.addRecentFolders(c.deviceId, [proc!.cwd, cwd, requestedCwd]); } catch (e) { log.warn("watch recent folders not saved", { err: String((e as Error)?.message ?? e) }); }
    }
    return { trusted: t.trusted, cwd, account: account.id, resume, provider, ...(resumed ? { resumed } : {}) };
  }

  /** The registry entry for a phone's `account` (an id, never a path) of that provider. Absent means `main`. */
  private account(v: unknown, provider: ProviderId = "claude"): Account {
    if (v !== undefined && v !== null && typeof v !== "string") throw new ClientError("account must be a string", "E_UNKNOWN_ACCOUNT");
    try {
      return resolveAccount(v, {}, provider);
    } catch (e) {
      if (e instanceof AccountError) throw new ClientError(e.message, e.code);
      throw e;
    }
  }

  /** A provider id from the allowlist that is installed on this machine (ROUND8 B). */
  private provider(v: unknown): ProviderId {
    if (!isProviderId(v)) throw new ClientError("E_UNKNOWN_PROVIDER: provider must be claude, codex, agy or gemini", "E_UNKNOWN_PROVIDER");
    if (!installedProvidersCached().includes(v)) throw new ClientError(`E_PROVIDER_MISSING: ${PROVIDERS[v].label} is not installed on this machine`, "E_PROVIDER_MISSING");
    return v;
  }

  /**
   * The account of a Claude session: detected from the running process (any tab), else, while a
   * start by the bridge is not verified yet (up to ACCOUNT_START_GRACE_MS), the account it typed.
   * The start record goes once Claude ran and exited, so a later hand-typed `claude` is detected fresh.
   */
  private accountOf(sid: string, kind: string): TabAccount | null {
    const e = this.sessionAccounts.get(sid);
    if (kind === "claude") {
      if (e) e.seen = true;
      return this.detector.get(sid) ?? (e ? { id: e.account, label: e.label, plan: null, color: null } : null);
    }
    if (!e) return null;
    if (e.seen || Date.now() - e.at > ACCOUNT_START_GRACE_MS) { this.sessionAccounts.delete(sid); return null; }
    return { id: e.account, label: e.label, plan: null, color: null };
  }

  private async requireClaudeTarget(sid: string, m: Req, c: Conn): Promise<void> {
    const bad = checkClaudeOpts(m.requireClaude, m.expect, m.dialogHash);
    if (bad) throw new ClientError(bad.message, bad.code);
    // A Yes or No from a notification: bound to the exact prompt the bridge alerted (hash taken when
    // the push was sent), a single option digit or Esc only.
    const viaPush = m.via === "push";
    if (viaPush) {
      const answer = m.t === "input" ? typeof m.text === "string" && /^[1-9]$/.test(m.text) : m.key === "esc";
      if (m.expect !== "waiting" || !answer) throw new ClientError("E_OPTION_REFUSED: a notification can only pick an option or press Esc", "E_OPTION_REFUSED");
      const pushed = this.push.pushedPrompt(sid);
      if (!pushed || pushed.hash !== String(m.dialogHash).toLowerCase()) {
        audit("input.refused", { why: "push prompt changed", sessionId: sid });
        throw new ClientError("E_TARGET_CHANGED: the prompt changed since the notification", "E_TARGET_CHANGED");
      }
    }
    // Picking an option without the app open (notification, watch key): read-only prompts only.
    const readOnlyOnly = m.t === "input" && m.expect === "waiting" && (viaPush || c.scope === "watch");
    if (!(await claudeTargetOk((s) => this.provenance.isClaudeFresh(s), sid, m.requireClaude))) {
      audit("input.refused", { why: "target not verified claude", sessionId: sid });
      throw new ClientError("E_TARGET_CHANGED: this pane is no longer a verified Claude Code session", "E_TARGET_CHANGED");
    }
    if (isExpect(m.expect)) {
      let screen = "";
      const r = await claudeStateMatches({
        status: () => this.iterm.freshStatus(sid),
        screen: async () => (screen = await this.iterm.freshScreenText(sid)),
      }, m.expect);
      if (!r.ok) {
        audit("input.refused", { why: "state changed", sessionId: sid, expect: m.expect, now: r.now });
        throw new ClientError(`E_TARGET_CHANGED: Claude is ${r.now === "unknown" ? "in an unknown state" : r.now} now, not ${m.expect}`, "E_TARGET_CHANGED");
      }
      if (m.expect === "waiting") {
        // A second answer right after an accepted one would hit the next dialog before anyone saw it.
        if (Date.now() - (this.lastDialogAnswer.get(sid) ?? -Infinity) < DIALOG_ANSWER_COOLDOWN_MS) {
          audit("input.refused", { why: "dialog answer cooldown", sessionId: sid });
          throw new ClientError("E_TARGET_CHANGED: an answer was just sent, wait for the screen to update", "E_TARGET_CHANGED");
        }
        // The answer is bound to the exact dialog the user saw, and never picks a persistent option.
        const v = checkDialogAnswer(screen, String(m.dialogHash), m.t === "key" ? { key: String(m.key) } : { text: String(m.text) });
        if (!v.ok) {
          audit("input.refused", { why: v.code, sessionId: sid });
          throw new ClientError(v.message, v.code);
        }
        if (readOnlyOnly && !promptInfo(screen)?.readOnly) {
          audit("input.refused", { why: "not read-only", sessionId: sid, scope: c.scope, via: viaPush ? "push" : "watch" });
          throw new ClientError("E_OPEN_TO_APPROVE: Open Clusty to approve this prompt", "E_OPEN_TO_APPROVE");
        }
      }
    }
  }

  private knownTab(v: unknown): string {
    const t = id(v, "tabId");
    if (!this.iterm.findTab(t)) throw new ClientError("unknown tab");
    return t;
  }
  private knownGroup(v: unknown): string {
    const g = id(v, "groupId");
    if (!this.iterm.findGroup(g)) throw new ClientError("unknown group");
    return g;
  }

  private ownPorts(): Set<number> {
    // Preview proxies listen on the 100.x address with the target's own port number, and listPorts
    // keeps loopback/wildcard listeners only (and drops our pid), so excluding them would hide the
    // very dev server the 502 page asks to reopen.
    return new Set([this.cfg.port]);
  }

  private async sessionTitlesByPid(): Promise<Map<number, string>> {
    const pids = await this.iterm.sessionPids().catch(() => new Map<number, string>());
    const out = new Map<number, string>();
    for (const [pid, sid] of pids) {
      const tab = this.iterm.tree.tabs.find((t) => t.sessions.some((s) => s.id === sid));
      if (tab) out.set(pid, tab.title);
    }
    return out;
  }

  /** takeover.accept: approval-key signature over "pajama-takeover-v1|<id>|<origin>|<tabId>|accept[-shared]", same limiter as approvals. */
  private verifyTakeoverSig(deviceId: string, message: string, sig: unknown): boolean {
    if (this.approvalLimiter.blocked(deviceId)) return false;
    const dev = this.devices.get(deviceId);
    const ok = !!dev?.approvalPubkey && typeof sig === "string" && verifyP256(Buffer.from(dev.approvalPubkey, "base64"), message, sig);
    if (!ok) this.approvalLimiter.fail(deviceId);
    return ok;
  }

  /** Reading the Mac's clipboard or screen needs a fresh Face ID signature (approval key) over a one-time challenge. */
  private requireMacSig(c: Conn, m: Req, action: MacAction): void {
    const deviceId = c.deviceId!;
    if (this.approvalLimiter.blocked(deviceId)) throw new ClientError("too many bad signatures, wait a minute");
    const dev = this.devices.get(deviceId);
    if (!dev || !this.macChallenges.verify(dev, deviceId, action, m.challengeId, m.sig)) {
      this.approvalLimiter.fail(deviceId);
      audit("mac.bad_signature", { deviceId, action });
      throw new ClientError("mac action needs a fresh approval-key signature (mac.challenge first)");
    }
  }

  // ---------- takeover trigger (ROUND7 Part B item 3) ----------
  /**
   * A pane turned needs_me:takeover AND used a Claude in Chrome tool in the last 5 min (the agent
   * only emits then). Offers the tab Claude in Chrome named (chromeTabId), else the active one, and
   * via "agent" the manager only accepts a tab under a debugger. At most one attempt per pane per 2 minutes. When the tab cannot be
   * identified (no extension, not driven, not https) there is no offer, the briefing push stays.
   */
  async offerTakeover(x: AgentTakeover, now = Date.now()): Promise<"offered" | "limited" | "no_tab" | "off"> {
    if (!this.takeover) return "off";
    const sid = typeof x?.sessionId === "string" && isSafeId(x.sessionId) ? x.sessionId : null;
    if (!sid) return "no_tab";
    const last = this.takeoverOffers.get(sid);
    if (last !== undefined && now - last < 2 * 60_000) return "limited";
    this.takeoverOffers.set(sid, now);
    for (const [k, at] of this.takeoverOffers) if (now - at > 10 * 60_000) this.takeoverOffers.delete(k);
    const reason = (["sign_in", "captcha", "two_factor", "other"] as const).includes(x.reason) ? x.reason : "other";
    // The exact tab Claude in Chrome named when known. The manager still requires a debugger on it.
    const tabId = Number.isInteger(x.chromeTabId) && (x.chromeTabId as number) >= 0 ? x.chromeTabId : undefined;
    try {
      await this.takeover.offer({ ...(tabId !== undefined ? { tabId } : {}), reason, via: "agent" });
      return "offered";
    } catch (e) {
      log.info("takeover offer skipped, the briefing shows needs_me:takeover", { code: (e as { code?: string })?.code ?? "error" });
      return "no_tab";
    }
  }

  // ---------- Claude Code hooks (ROUND7) ----------
  /** Starts the hook socket. A failure only turns hooks off: the screen summarizer stays the fallback. */
  private async startHooks(): Promise<void> {
    if (typeof this.agent.hookEvent !== "function") return;
    // The installed copy must have the hash of this bridge's own hook source.
    const pin = hookSourceSha256();
    const agentPin = agentHookSha256();
    // An update changes the hook source, so a copy the user installed earlier would be refused until they
    // ran `clusty hooks install` again. Refresh copies that exist (the agent settings point at these fixed
    // paths and stay as they are). A missing copy means hooks were never installed: leave that to setup.
    for (const [file, sha, source] of [[paths.hookScript, pin, HOOK_SOURCE], [agentHookScript(), agentPin, AGENT_HOOK_SOURCE]] as const) {
      if (!fs.existsSync(file) || sha256File(file) === sha) continue;
      try {
        installHookCopy(file, source);
        log.info("hook copy refreshed for this bridge version", { file: path.basename(file) });
      } catch (e) {
        log.warn("hook copy refresh failed, events are refused until `clusty hooks install` runs again", { err: String((e as Error)?.message ?? e).slice(0, 120) });
      }
    }
    if (sha256File(paths.hookScript) !== pin) log.warn("installed hook copy missing or outdated, events are refused until `clusty hooks install` runs again");
    const hooks = new HookServer({
      socketPath: paths.hookSock,
      // Codex and agy run agent-hook.mjs (its own pinned copy and argv), Claude claude-hook.mjs.
      verifyPeer: (fd, pid, provider) => provider
        ? verifyAgentPeer(fd, pid, provider, { script: agentHookScript(), socket: paths.hookSock, sha256: agentPin })
        : verifyPeer(fd, pid, { script: paths.hookScript, socket: paths.hookSock, sha256: pin }),
      map: (ev, peerParent) => mapToPane(ev, {
        backend: this.iterm,
        kind: this.cfg.backend,
        provenance: this.provenance,
        ttyOf: (sid) => this.ttyOf(sid),
        pty: this.pty ? async (cid) => {
          const r = await this.pty!.hookPids(cid);
          const sid = r && this.composite.idOf("pty", r.sessionId);
          return r && sid ? { sessionId: sid, pids: r.pids } : null;
        } : undefined,
      }, peerParent),
      onEvent: (e) => this.agent.hookEvent?.(e),
      onLine: (e, pane) => {
        if (e.provider) { if (isProviderId(e.provider)) this.agents.noteHookModel(pane.sessionId, e.provider, e.model); }
        else if (e.event !== "SessionEnd") this.lastClaude.note(pane.sessionId, e.claudeSessionId, e.cwd);
      },
      log: (msg, data) => log.debug(msg, data),
    });
    try {
      await hooks.start();
      this.hooks = hooks;
      log.info("hook socket listening", { path: paths.hookSock });
    } catch (e) {
      log.warn("hook socket off", { err: String((e as Error)?.message ?? e).slice(0, 160) });
    }
  }

  /** A session's tty (for hooks without a terminal id), cached 30 s. */
  private async ttyOf(sid: string): Promise<string | null> {
    const c = this.ttys.get(sid);
    if (c && Date.now() - c.at < 30_000) return c.tty;
    const [t] = await this.iterm.sessionVars(sid, ["tty"], 3000).catch(() => [null]);
    const tty = typeof t === "string" && /^\/dev\/(ttys\d+|pts\/\d+)$/.test(t) ? t : null;
    this.ttys.set(sid, { tty, at: Date.now() });
    if (this.ttys.size > 500) this.ttys.delete(this.ttys.keys().next().value as string);
    return tty;
  }

  // ---------- agent approvals ----------
  private onApproval(a: AgentApproval): void {
    // The tier comes from the agent's gate, never from a client. Not a number = phone key only.
    const tier = typeof a.tier === "number" ? a.tier : undefined;
    this.approvals.add(a.approvalId, { bytes: a.actionBytes, expiresAt: a.expiresAt, tier });
    this.broadcast({
      t: "agent.approval", approvalId: a.approvalId, tool: a.action.tool, summary: a.summary, action: a.action,
      actionBytesB64: a.actionBytes.toString("base64"), expiresAt: a.expiresAt, tier,
      warnings: Array.isArray(a.warnings) ? a.warnings : [], utterance: a.utterance ?? null,
      influencedByTerminalOutput: a.influencedByTerminalOutput !== false,
      // ROUND7 item 6: optional, tier 1 and 2 only. The signature check above is unchanged.
      ...(typeof a.readBack === "string" && a.readBack && typeof tier === "number" && tier < 3 ? { readBack: a.readBack.slice(0, 200) } : {}),
    });
    this.push.onApprovalPending(a.approvalId, this.authedClients);
  }

  private onApprove(c: Conn, m: Req): void {
    const deviceId = c.deviceId!;
    if (this.approvalLimiter.blocked(deviceId)) throw new ClientError("too many bad approvals, wait a minute");
    const approvalId = str(m.approvalId, "approvalId", 200);
    const allow = m.allow === true;
    const p = this.approvals.peek(approvalId);
    if (!p) throw new ClientError("unknown or expired approval");
    // Approval key for any tier, watch key only for tier <= 2, never the auth key.
    const keyKind: ApprovalKeyKind = m.key === "watch" ? "watch" : "approval";
    const dev = this.devices.get(deviceId);
    if (!dev || !verifyApproval(dev, keyKind, p.tier, approvalId, p.bytes, allow, m.sig)) {
      this.approvalLimiter.fail(deviceId);
      audit("approval.bad_signature", { approvalId, deviceId, key: keyKind, tier: p.tier });
      throw new ClientError("bad approval signature");
    }
    this.approvals.consume(approvalId);
    log.info("approval", { approvalId, allow, deviceId, key: keyKind, tier: p.tier });
    audit("approval", { approvalId, allow, deviceId, key: keyKind, tier: p.tier });
    this.agent.resolveApproval(approvalId, allow);
    this.reply(c, m);
  }

  /**
   * agent.brief.get reply and agent.brief push body (docs/ROUND5.md section 2): the agent's briefing
   * plus each live Claude pane's account label, and the machine like every other machine-scoped frame.
   */
  private briefWire(b: AgentBriefing): Record<string, unknown> {
    const items = (Array.isArray(b?.items) ? b.items : []).map((i) => {
      const live = typeof i.sessionId === "string" && isSafeId(i.sessionId) && !!this.iterm.findSession(i.sessionId);
      const label = live && i.status !== "gone" ? this.accountOf(i.sessionId, "claude")?.label : undefined;
      // The result file path is local to the Mac and never goes to the phone.
      const { account: _drop, evidence: _local, ...rest } = i;
      return label ? { ...rest, account: label } : rest;
    });
    return { generatedAt: b.generatedAt, headline: b.headline, items, machine: this.machineRef };
  }

  // ---------- broadcast ----------
  private broadcast(obj: Record<string, unknown>): void {
    for (const c of this.conns) if (c.authed) c.send(obj);
  }

  private scheduleTree(): void {
    if (this.treeTimer) return;
    this.treeTimer = setTimeout(() => {
      this.treeTimer = null;
      const tree = this.clientTree();
      this.broadcast({ t: "tree", ...tree });
      this.push.onTree(tree); // stale statuses of non-Claude panes never alert
      // ssh labels follow the tree. New labels mean one more push, unchanged ones none (no loop).
      if (this.ssh) void this.ssh.update(this.iterm.tree).then((changed) => { if (changed) this.scheduleTree(); }, () => {});
    }, TREE_DEBOUNCE_MS);
  }

  /** The tree as phones and watches see it: `kind` on every session, `claude` null unless verified. */
  private clientTree(): KindedTree & { machine: { id: string; name: string } } {
    const t = this.kinds.annotate(this.iterm.tree);
    const live = new Set<string>();
    const tabs = t.tabs.map((tab) => ({ ...tab, sessions: tab.sessions.map((s) => {
      live.add(s.id);
      // ROUND8 B: provider and model only for a verified CLI, a Codex pane's account from CODEX_HOME.
      const claudeAccount = this.accountOf(s.id, s.kind);
      const ag = this.agents.info(s.id, s.job, s.kind, claudeAccount?.id ?? null);
      const account = s.kind === "claude" ? claudeAccount : (ag?.account ?? claudeAccount);
      const name = this.paneNames.get(s.id);
      return { ...s, remoteMachine: this.ssh?.label(s.id) ?? null, ...(name ? { name } : {}), ...(account ? { account } : {}), ...(ag ? { provider: ag.provider, model: ag.model } : {}) };
    }) }));
    for (const sid of this.sessionAccounts.keys()) if (!live.has(sid)) this.sessionAccounts.delete(sid);
    this.agents.prune(live);
    this.paneNames.prune(live);
    this.detector.refresh(t.tabs.flatMap((tab) => tab.sessions).filter((s) => s.kind === "claude").map((s) => s.id));
    return { ...t, tabs, machine: this.machineRef };
  }

  /** {id, name}: id = first 16 hex of the cert fingerprint (stable per box), name from config only. */
  get machineRef(): { id: string; name: string } {
    return { id: this.machineId || this.fp.slice(0, 16), name: this.cfg.machineName };
  }

  private onDevicesChanged(): void {
    this.dropRevoked();
  }

  /**
   * Revokes everything of a device that was removed or expired: sockets, tokens, preview cookies and
   * streams, a running upload. Works for devices with no open socket too (diff against the last list).
   */
  private dropRevoked(): void {
    const live = this.devices.liveIds();
    const gone = new Set([...this.knownDevices].filter((id) => !live.has(id)));
    for (const c of this.conns) if (c.deviceId && !live.has(c.deviceId)) gone.add(c.deviceId);
    this.knownDevices = live;
    for (const id of gone) {
      log.info("device revoked, closing", { deviceId: id });
      audit("device.revoked", { deviceId: id });
      this.tokens.revokeDevice(id);
      this.preview?.revokeDevice(id);
      this.uploads.abort(id);
      this.push.revokeDevice(id);
      this.watchPolicy.revoke(id);
      this.screenshots?.revokeDevice(id);
      this.macChallenges.revokeDevice(id);
      this.takeover?.revokeDevice(id);
    }
    for (const c of this.conns) if (c.deviceId && gone.has(c.deviceId)) c.wire.close(4403, "device revoked");
    // Relay: a revoked device's room is deleted at the relay (deleteRoom), a newly paired one gets its link.
    this.syncRelayRooms();
  }
}

