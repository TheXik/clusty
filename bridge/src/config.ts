import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** ssh destination host -> machine label. None by default, only from config.json `remoteHosts`. */
export const DEFAULT_REMOTE_HOSTS: Readonly<Record<string, string>> = Object.freeze({});

export const SERVER_VERSION = "0.1.0";

/** Everything Pajama stores lives here, outside the repo. Override with PAJAMA_HOME (tests). */
export function pajamaHome(): string {
  return process.env.PAJAMA_HOME || path.join(os.homedir(), ".pajama");
}

export const paths = {
  get home() { return pajamaHome(); },
  get logs() { return path.join(pajamaHome(), "logs"); },
  get uploads() { return path.join(pajamaHome(), "uploads"); },
  get devices() { return path.join(pajamaHome(), "devices.json"); },
  get devicesSeen() { return path.join(pajamaHome(), "devices-seen.json"); },
  get pairing() { return path.join(pajamaHome(), "pairing.json"); },
  get pairingPending() { return path.join(pajamaHome(), "pairing-pending.json"); },
  get pairingDecision() { return path.join(pajamaHome(), "pairing-decision.json"); },
  get certKey() { return path.join(pajamaHome(), "tls-key.pem"); },
  get cert() { return path.join(pajamaHome(), "tls-cert.pem"); },
  get pairPng() { return path.join(pajamaHome(), "pair-qr.png"); },
  get config() { return path.join(pajamaHome(), "config.json"); },
  get pid() { return path.join(pajamaHome(), "bridge.pid"); },
  get apns() { return path.join(pajamaHome(), "apns.json"); },
  get pushTokens() { return path.join(pajamaHome(), "push-tokens.json"); },
  get screens() { return path.join(pajamaHome(), "screens"); },
  /** Claude Code hook events (ROUND7), a 0600 unix socket in a 0700 folder. */
  get hookSock() { return path.join(pajamaHome(), "hooks", "hooks.sock"); },
  /** The hash-pinned copy of claude-hook.mjs that settings.json points at (never the git tree). */
  get hookScript() { return path.join(pajamaHome(), "hooks", "claude-hook.mjs"); },
  /** Relay mode (docs/relay-protocol.md): the bridge's static X25519 secret, 32 raw bytes, 0600. */
  get relayKey() { return path.join(pajamaHome(), "relay-static.key"); },
  /** Relay mode: the server's answer to `pair` (room claimed or failed), no secrets. */
  get pairingRelay() { return path.join(pajamaHome(), "pairing-relay.json"); },
  /** hello.machine.id, 16 hex, fixed the first time it is needed so it never changes with the transport. */
  get machineId() { return path.join(pajamaHome(), "machine-id"); },
};

/** The hosted Clusty relay. Relay mode is on by default, config.json `relay: {enabled: false}` turns it off. */
export const DEFAULT_RELAY_URL = "https://relay.clusty.lukashellesch.com";

export interface RelayConfig {
  /** WebSocket base URL of the relay, wss:// (ws:// only for localhost). */
  url: string;
}

/**
 * A relay URL as the WebSocket base the QR and the bridge use: https -> wss, http -> ws (localhost only),
 * no path, query, fragment or credentials. Null when it is not a usable relay URL.
 */
export function relayWsUrl(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  let u: URL;
  try { u = new URL(v.trim()); } catch { return null; }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  const proto = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol;
  if (proto !== "wss:" && !(proto === "ws:" && local)) return null;
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  return `${proto}//${u.host}`;
}

/**
 * config.json `relay: {url?, enabled?}`. On by default: no `relay` key, `relay: true` or a block
 * without `url` uses the hosted relay. Off with `relay: false`, any `enabled` other than a real `true`
 * (so `"false"` or `0` turn it off too), or a `url` that is not a usable relay URL (never silently
 * swapped for another relay). Direct Tailscale mode runs next to it whenever Tailscale is up.
 */
export function parseRelay(v: unknown): RelayConfig | null {
  if (v === undefined || v === null || v === true) return { url: relayWsUrl(DEFAULT_RELAY_URL)! };
  if (typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if ("enabled" in o && o.enabled !== true) return null;
  if (o.url !== undefined && typeof o.url !== "string") return null;
  const url = relayWsUrl(o.url ?? DEFAULT_RELAY_URL);
  return url ? { url } : null;
}

export interface Config {
  port: number;
  /**
   * Full Tailscale login (user@domain) every peer node must belong to, compared exactly.
   * Empty = the login that owns this Mac's node.
   */
  owner: string;
  tailscaleBin: string;
  iterm2Socket: string;
  /** Tree re-list interval (ms). Status is polled every 1 s regardless. */
  relistMs: number;
  /**
   * Terminal host: iTerm2 (macOS) or tmux (Linux), or "pty" for only the Clusty PTY holders (no
   * iTerm2, no tmux: every session comes from `clusty run`). PAJAMA_BACKEND overrides.
   */
  backend: "iterm2" | "tmux" | "pty";
  /**
   * "Any terminal": the Clusty PTY holders (`clusty run`, the agent shims) as a second source next
   * to iTerm2 or tmux. Default on. config.json `ptySource: false` or PAJAMA_PTY=0 turns it off.
   */
  ptySource: boolean;
  /** tmux -L socket the bridge owns. PAJAMA_TMUX_SOCKET overrides. Default "pajama". */
  tmuxSocket: string;
  /** -f config if the bridge has to start that server itself. PAJAMA_TMUX_CONF overrides. Default /dev/null. */
  tmuxConf: string;
  /** Shown to the phone in hello.machine, trees and pushes. Default "Mac" on macOS, else the host name. */
  machineName: string;
  /** ssh destination host -> machine label, for remoteMachine and the iTerm2 tab label (macOS). */
  remoteHosts: Record<string, string>;
  /** Prefix iTerm2 tab titles of ssh tabs to remoteHosts with the label (macOS). Default on. */
  labelSshTabs: boolean;
  /**
   * Auto-trust for "Start Claude" (trust.ts). Null = off, the default: Claude Code shows its own
   * folder-trust prompt. On only with config.json `autoTrust: { enabled: true, roots: [...] }`.
   */
  autoTrust: AutoTrustConfig | null;
  /** Folders a Yap Lord worker may start in. Null = the agent's default (the existing ones of ~/code, ~/projects, ~/dev, ~/src, ~/Developer). */
  workerRoots: string[] | null;
  /** The user's name in Yap Lord's prompts. Empty = "the user". */
  userName: string;
  /** Spoken languages for speech to text (ISO 639-1, e.g. ["sk", "en"]). Empty = auto detect, nothing forced. */
  speechLanguages: string[];
  /** IANA time zone of the server alert quiet hours. Default: this machine's time zone. */
  quietHoursTimeZone: string;
  /** Folder a server checker writes state.json into. Null = no `health` feature. PAJAMA_MONITOR_DIR overrides. */
  monitorDir: string | null;
  /** Hosted relay (v2), on by default, null = off. Direct Tailscale mode runs either way when Tailscale is up. */
  relay?: RelayConfig | null;
  /** config.json `claude.permissionMode`: the mode every Claude started from the phone runs in. Default "default". */
  claudePermissionMode?: ClaudePermissionMode;
}

/** Claude Code permission modes the bridge may start Claude in. Never bypassPermissions. */
export const CLAUDE_PERMISSION_MODES = ["default", "acceptEdits", "auto", "plan"] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

/** config.json `claude: {permissionMode}`. "default" (Claude asks before risky steps) unless a listed mode is set. */
export function claudePermissionMode(claude: unknown): ClaudePermissionMode {
  const v = claude && typeof claude === "object" && !Array.isArray(claude) ? (claude as Record<string, unknown>).permissionMode : undefined;
  return (CLAUDE_PERMISSION_MODES as readonly unknown[]).includes(v) ? v as ClaudePermissionMode : "default";
}

export interface AutoTrustConfig {
  /** Folders whose git work trees (strictly below the root) may be auto-trusted. */
  roots: string[];
  /** Top-level folder names under a root that are never auto-trusted. */
  excludes: string[];
  /** GitHub owners whose repos may be auto-trusted. A repo with no remote always may. */
  owners: string[];
}

/** `~` and `~/x` to the home folder. Only absolute results are kept. */
export function expandHome(p: unknown): string | null {
  if (typeof p !== "string" || !p.trim()) return null;
  const s = p.trim();
  const out = s === "~" ? os.homedir() : s.startsWith("~/") ? path.join(os.homedir(), s.slice(2)) : s;
  return path.isAbsolute(out) ? path.resolve(out) : null;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : []);
const absPaths = (v: unknown): string[] => strings(v).map(expandHome).filter((x): x is string => x !== null);

/** Auto-trust is on only for a real `enabled: true` with at least one usable root. */
export function parseAutoTrust(v: unknown): AutoTrustConfig | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.enabled !== true) return null;
  const roots = absPaths(o.roots);
  if (!roots.length) return null;
  // Excludes are single folder names under a root, owners GitHub logins: anything else is dropped.
  const excludes = strings(o.excludes).filter((x) => !x.includes("/") && x !== "." && x !== "..");
  const owners = strings(o.owners).filter((x) => /^[A-Za-z0-9-]{1,39}$/.test(x));
  return { roots, excludes, owners };
}

/** A valid IANA zone, else this machine's own. */
export function timeZone(v: unknown): string {
  const sys = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (typeof v !== "string" || !v.trim()) return sys;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: v.trim() });
    return v.trim();
  } catch {
    return sys;
  }
}

/** ISO 639 codes, lower case, no duplicates. Anything else is dropped. */
export function speechLanguages(v: unknown): string[] {
  return [...new Set(strings(v).map((x) => x.toLowerCase()).filter((x) => /^[a-z]{2,3}$/.test(x)))];
}

/** A name for prompts: letters, spaces, dots, apostrophes and dashes only, at most 40 characters. */
export function userName(v: unknown): string {
  return typeof v === "string" ? v.normalize("NFC").replace(/\s+/g, " ").replace(/[^\p{L}\p{M} .'-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40) : "";
}

/** Machine names reach lock screens: plain, short, never program text. */
export function machineLabel(v: unknown, fallback: string): string {
  const s = String(v ?? "").replace(/[^A-Za-z0-9 ._-]/g, "").trim().slice(0, 20);
  return s || fallback;
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
}

/** Writes a file atomically with mode 0600. */
export function writeSecretFile(file: string, data: string | Buffer): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function pickBackend(v: unknown): "iterm2" | "tmux" | "pty" {
  if (v === "iterm2" || v === "tmux" || v === "pty") return v;
  return process.platform === "darwin" ? "iterm2" : "tmux";
}

export function loadConfig(): Config {
  let user: Record<string, unknown> & Partial<Omit<Config, "autoTrust" | "workerRoots" | "monitorDir" | "userName" | "speechLanguages" | "quietHoursTimeZone" | "relay">> = {};
  try { user = JSON.parse(fs.readFileSync(paths.config, "utf8")); } catch { /* defaults */ }
  return {
    port: Number(process.env.PAJAMA_PORT) || user.port || 7878,
    owner: process.env.PAJAMA_OWNER || user.owner || "",
    tailscaleBin: user.tailscaleBin || (process.platform === "darwin" ? "/Applications/Tailscale.app/Contents/MacOS/Tailscale" : "/usr/bin/tailscale"),
    iterm2Socket: user.iterm2Socket ||
      path.join(os.homedir(), "Library/Application Support/iTerm2/private/socket"),
    relistMs: user.relistMs || 2000,
    backend: pickBackend(process.env.PAJAMA_BACKEND || user.backend),
    ptySource: process.env.PAJAMA_PTY === "0" ? false : user.ptySource !== false,
    tmuxSocket: process.env.PAJAMA_TMUX_SOCKET || user.tmuxSocket || "pajama",
    tmuxConf: process.env.PAJAMA_TMUX_CONF || user.tmuxConf || "/dev/null",
    machineName: machineLabel(process.env.PAJAMA_MACHINE_NAME || user.machineName, process.platform === "darwin" ? "Mac" : machineLabel(os.hostname(), "Linux")),
    remoteHosts: user.remoteHosts && typeof user.remoteHosts === "object" && !Array.isArray(user.remoteHosts)
      ? Object.fromEntries(Object.entries(user.remoteHosts).map(([h, l]) => [h.toLowerCase(), machineLabel(l, "Remote")])) : { ...DEFAULT_REMOTE_HOSTS },
    // Only a real `true` (or nothing) keeps it on: "false" as a string must not.
    labelSshTabs: user.labelSshTabs === undefined || user.labelSshTabs === true,
    autoTrust: parseAutoTrust(user.autoTrust),
    workerRoots: absPaths(user.workerRoots).length ? absPaths(user.workerRoots) : null,
    userName: userName(user.userName),
    speechLanguages: speechLanguages(user.speechLanguages),
    quietHoursTimeZone: timeZone(user.quietHoursTimeZone),
    monitorDir: expandHome(process.env.PAJAMA_MONITOR_DIR) ?? expandHome(user.monitorDir),
    relay: parseRelay(user.relay),
    claudePermissionMode: claudePermissionMode(user.claude),
  };
}
