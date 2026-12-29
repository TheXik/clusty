// tmux backend (Linux default, "tmux mode" on macOS): group = tmux session, tab = window,
// session = pane. Every call is execFile(tmux, ["-u", "-L", socket, ...argv]), never a shell. The
// bridge only talks to its own socket (default "pajama"), so a user's interactive tmux server is
// never touched.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import type { CreateTabOpts, SessionVar, TerminalBackend } from "../backend.ts";
import { cleanLabel, isSafeId, type ScreenFrame, type Tree, type TreeGroup, type TreeSession, type TreeTab } from "../terminal/types.ts";
import { log } from "../log.ts";
import { defaultTmuxBin, paths, writeSecretFile } from "../config.ts";
import { repoFile } from "../runtime.ts";

const ESC = "\x1b";
const SGR = /\x1b\[[0-9;:]*m/g;
/** OSC sequences (OSC 8 hyperlinks, titles), ended by BEL or ST. A link's hidden target never reaches the phone. */
export const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** All tmux windows can move between sessions, so the whole server counts as one "window". */
export const TMUX_WINDOW = "tmux";
/** Where tabs go when their group is deleted or they are ungrouped. */
export const MAIN_SESSION = "main";
const SEND_CHUNK = 2048;

/**
 * Field and record separators for -F output, random per call. pane_current_path and
 * pane_current_command come out raw (tabs and newlines included), so a fixed separator would let a
 * directory name or argv[0] inject fake fields or whole fake pane rows.
 */
function separators(): { fs: string; rs: string } {
  const r = randomBytes(8).toString("hex");
  return { fs: `<${r}|`, rs: `<${r}/>` };
}

/**
 * Text for a name or start folder argument, kept literal. tmux expands #{...} and runs #(...) there, "##" is
 * a plain "#". It leaves "#[" (a style) alone, so doubling that one would change the text. A ";" at the end
 * of an argument would end the command.
 */
export const literal = (name: string): string =>
  name.replace(/#+(\[)?/g, (m, style) => (style ? m : m + m)).replace(/;$/, "\\;");

/** tmux ids ($3, @5, %7) <-> bridge ids (s3, w5, p7), which pass isSafeId. */
export const toId = (raw: string): string => raw.replace(/^\$/, "s").replace(/^@/, "w").replace(/^%/, "p");
export function fromId(id: string, kind: "s" | "w" | "p"): string {
  if (!isSafeId(id) || !new RegExp(`^${kind}\\d+$`).test(id)) throw new Error("bad id");
  return ({ s: "$", w: "@", p: "%" } as const)[kind] + id.slice(1);
}

/** tmux session names cannot hold ":" or "." and must not be empty. */
export function sessionName(name: string): string {
  return cleanLabel(name, 100).replace(/[:.]/g, "-") || "group";
}

/**
 * Claude Code status from its screen (tmux has no status API): "waiting" while a permission or
 * choice dialog is open, "working" while it shows its interrupt hint, else "idle".
 */
export function statusFromScreen(text: string, showsDialog: (s: string) => boolean): string {
  if (showsDialog(text)) return "waiting";
  if (/\besc to interrupt\b/i.test(text)) return "working";
  return "idle";
}

/** `claude` or a bare version number (Claude Code's process title). */
const claimsClaude = (job: string | null) => !!job && (job === "claude" || /^\d+\.\d+\.\d+$/.test(job));

const PANE_FIELDS = [
  "session_id", "session_name", "@pajama_color", "window_id", "window_index", "window_name",
  "pane_id", "pane_index", "pane_current_path", "pane_current_command", "pane_width", "pane_height", "pane_pid",
] as const;

export interface TmuxOptions {
  /** -L socket name. Default "pajama". */
  socket?: string;
  /**
   * -f config for a server this backend starts. Default /dev/null: the bridge's server must not run
   * the user's ~/.tmux.conf (it can run shell code, add hooks and change window behavior).
   * "" = the shipped pajama.conf, written to <PAJAMA_HOME>/tmux/ only when a call can start a server.
   */
  config?: string;
  /** The tmux binary. Default: config.ts defaultTmuxBin() (Homebrew, /usr/local, /usr/bin, then PATH). */
  bin?: string;
  relistMs?: number;
  screenPollMs?: number;
  /**
   * Start the server (with a detached `main` session) when none runs: macOS, tests, dev. tmux
   * daemonizes into its own session, so launchd does not kill it with the bridge. Linux leaves the
   * server to clusty-tmux.service.
   */
  autostart?: boolean;
  /** Claude permission-dialog detector (the agent's screenShowsDialog). */
  showsDialog?: (screen: string) => boolean;
}

/**
 * The environment of every tmux call. Only a server start uses it (pane shells inherit it): under
 * launchd or systemd there is no locale, and shells and agents in the panes would mangle UTF-8.
 */
const TMUX_ENV: NodeJS.ProcessEnv = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG
  ? process.env
  : { ...process.env, LANG: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" };

/** The shipped server config, repo-relative (embedded in the compiled binary). */
export const SHIPPED_CONF = "bridge/src/tmux/pajama.conf";

export class TmuxBackend extends EventEmitter implements TerminalBackend {
  /**
   * The shipped pajama.conf as a real file tmux can read (<PAJAMA_HOME>/tmux/pajama.conf),
   * rewritten when it differs. Falls back to /dev/null when it cannot be written.
   */
  static shippedConfig(): string {
    try {
      const text = fs.readFileSync(repoFile(SHIPPED_CONF), "utf8");
      const file = paths.tmuxConf;
      let cur: string | null = null;
      try { cur = fs.readFileSync(file, "utf8"); } catch { /* first run */ }
      if (cur !== text) writeSecretFile(file, text);
      return file;
    } catch (e) {
      log.warn("tmux config not written, using none", { err: String((e as Error).message) });
      return "/dev/null";
    }
  }

  tree: Tree = { groups: [], tabs: [] };
  connected = false;
  permissionProblem: string | null = null;
  private socket: string;
  /** null: the shipped config, not written yet. */
  private config: string | null;
  private bin: string;
  private relistMs: number;
  private screenPollMs: number;
  private autostart: boolean;
  private showsDialog: (s: string) => boolean;
  private treeJson = "";
  private relistTimer: NodeJS.Timeout | null = null;
  private screenTimer: NodeJS.Timeout | null = null;
  private screenSubs = new Map<string, string>(); // pane id -> last screen hash
  private panePid = new Map<string, number>();

  constructor(o: TmuxOptions = {}) {
    super();
    this.socket = o.socket ?? "pajama";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(this.socket)) throw new Error("bad tmux socket name");
    this.bin = o.bin ?? defaultTmuxBin();
    this.config = o.config === undefined ? "/dev/null" : o.config || null;
    this.relistMs = o.relistMs ?? 2000;
    this.screenPollMs = o.screenPollMs ?? 250;
    this.autostart = o.autostart ?? false;
    this.showsDialog = o.showsDialog ?? (() => false);
  }

  /** Runs tmux with argv on our socket. Rejects with tmux's first stderr line. */
  run(args: string[], timeoutMs = 5000): Promise<string> {
    return new Promise((resolve, reject) => {
      // -f only takes effect when this call starts the server, so it is safe on every call.
      // -u: without a UTF-8 locale (systemd, launchd, Docker) tmux 3.3 turns tabs, control characters
      // and every non-ASCII byte of -F, display -p and capture-pane output into "_".
      execFile(this.bin, ["-u", "-L", this.socket, "-f", this.configFor(args), ...args], { env: TMUX_ENV, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).split("\n")[0].slice(0, 200)));
        else resolve(stdout);
      });
    });
  }

  /**
   * Only new-session starts a server, so only it needs the shipped config on disk. Every other call
   * gets /dev/null, which a running server ignores like any -f.
   */
  private configFor(args: string[]): string {
    if (this.config !== null) return this.config;
    if (args[0] !== "new-session") return "/dev/null";
    return (this.config = TmuxBackend.shippedConfig());
  }

  async start(): Promise<void> {
    try {
      await this.run(["list-sessions"]);
    } catch (e) {
      if (!this.autostart) {
        this.permissionProblem = `tmux server "${this.socket}" is not running`;
        log.warn("tmux not reachable", { socket: this.socket, err: String((e as Error).message) });
      } else {
        await this.run(["new-session", "-d", "-s", MAIN_SESSION, "-c", os.homedir(), "-x", "120", "-y", "40"]);
        log.info("tmux server started", { socket: this.socket, config: this.config });
      }
    }
    await this.relist().catch(() => {});
    this.relistTimer = setInterval(() => { void this.relist().catch(() => {}); }, this.relistMs);
    this.relistTimer.unref();
  }

  stop(): void {
    if (this.relistTimer) clearInterval(this.relistTimer);
    if (this.screenTimer) clearInterval(this.screenTimer);
    this.relistTimer = this.screenTimer = null;
    this.screenSubs.clear();
  }

  private setConnected(on: boolean): void {
    if (on === this.connected) return;
    this.connected = on;
    if (on) this.permissionProblem = null;
    this.emit(on ? "connected" : "disconnected");
  }

  private relistChain: Promise<void> = Promise.resolve();
  private relistQueued = false;

  /**
   * One relist at a time, in order: a slow older one must never overwrite a newer tree. Calls that
   * arrive while one is queued share it (the periodic timer never piles up).
   */
  relist(): Promise<void> {
    if (this.relistQueued) return this.relistChain;
    this.relistQueued = true;
    this.relistChain = this.relistChain.catch(() => {}).then(() => {
      this.relistQueued = false;
      return this.relistOnce();
    });
    return this.relistChain;
  }

  private async relistOnce(attempt = 0): Promise<void> {
    let out: string;
    let sep = separators();
    try {
      // Per session with an explicit target: `list-panes -a` resolves a "current" session first and
      // fails with "no current target" right after a session is created without a client.
      sep = separators();
      const fmt = PANE_FIELDS.map((f) => `#{${f}}`).join(sep.fs) + sep.rs;
      const ids = (await this.run(["list-sessions", "-F", "#{session_id}"])).split("\n").filter((x) => /^\$\d+$/.test(x));
      let torn = false;
      out = (await Promise.all(ids.map((id) => this.run(["list-panes", "-s", "-t", id, "-F", fmt]).catch(() => { torn = true; return ""; })))).join("");
      // A session vanished between list-sessions and list-panes (windows moving): the snapshot is
      // torn, never publish it. Read again.
      if (torn) {
        if (attempt < 3) return this.relistOnce(attempt + 1);
        throw new Error("tmux tree kept changing");
      }
    } catch (e) {
      this.setConnected(false);
      this.setTree({ groups: [], tabs: [] });
      throw e;
    }
    this.setConnected(true);
    const groups = new Map<string, TreeGroup>();
    const tabs = new Map<string, TreeTab>();
    this.panePid.clear();
    const seen = new Set<string>();
    for (const rec of out.split(sep.rs)) {
      const f = rec.replace(/^\n/, "").split(sep.fs);
      if (f.length !== PANE_FIELDS.length) continue;
      if (seen.has(f[6])) continue; // a pane is listed once
      seen.add(f[6]);
      const [sid, sname, color, wid, widx, wname, pid, , cwd, cmd, w, h, ppid] = f;
      const gid = toId(sid), tid = toId(wid), psid = toId(pid);
      if (!isSafeId(gid) || !isSafeId(tid) || !isSafeId(psid)) continue;
      let g = groups.get(gid);
      if (!g) {
        g = { id: gid, name: cleanLabel(sname), color: /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : null, collapsed: false, windowId: TMUX_WINDOW, tabIds: [], parentId: null };
        groups.set(gid, g);
      }
      let tab = tabs.get(tid);
      if (!tab) {
        tab = { id: tid, title: cleanLabel(wname), groupId: gid, windowId: TMUX_WINDOW, index: Number(widx) || 0, sessions: [] };
        tabs.set(tid, tab);
        g.tabIds.push(tid);
      }
      const prev = this.findSession(psid);
      const s: TreeSession = {
        id: psid, title: cleanLabel(wname), cwd: cwd || null, job: cmd ? cleanLabel(cmd, 60) : null,
        cols: Number(w) || 80, rows: Number(h) || 24, claude: claimsClaude(cmd) ? prev?.claude ?? null : null,
      };
      tab.sessions.push(s);
      this.panePid.set(psid, Number(ppid) || 0);
    }
    // Claude status for panes that claim Claude (the server passes it on only for verified ones).
    await Promise.all([...tabs.values()].flatMap((t) => t.sessions).filter((s) => claimsClaude(s.job)).map(async (s) => {
      const st = await this.freshStatus(s.id).catch(() => null);
      s.claude = st ? { status: st } : null;
    }));
    this.setTree({ groups: [...groups.values()], tabs: [...tabs.values()] });
  }

  private setTree(t: Tree): void {
    const j = JSON.stringify(t);
    this.tree = t;
    if (j !== this.treeJson) {
      this.treeJson = j;
      this.emit("tree", t);
    }
  }

  findTab(tabId: string): TreeTab | undefined { return this.tree.tabs.find((t) => t.id === tabId); }
  findGroup(groupId: string): TreeGroup | undefined { return this.tree.groups.find((g) => g.id === groupId); }
  findSession(sessionId: string): TreeSession | undefined {
    for (const t of this.tree.tabs) for (const s of t.sessions) if (s.id === sessionId) return s;
    return undefined;
  }

  /**
   * jobName = the pane's foreground command, jobPid = the tty's foreground process group (kernel),
   * pid = the tmux server (the parent of every pane shell, like iTerm2's login), path = /proc cwd.
   */
  async sessionVars(sessionId: string, names: SessionVar[], timeoutMs?: number): Promise<unknown[]> {
    const pane = fromId(sessionId, "p");
    const { fs: F } = separators();
    const out = await this.run(["display", "-p", "-t", pane, `#{pane_current_command}${F}#{pane_pid}${F}#{pane_current_path}${F}#{pid}${F}#{pane_tty}`], timeoutMs);
    const parts = out.replace(/\n$/, "").split(F);
    if (parts.length !== 5) throw new Error("unexpected tmux output");
    const [cmd, panePid, cwd, server, tty] = parts;
    let jobPid: number | null = null;
    if (names.includes("jobPid")) jobPid = await foregroundPid(Number(panePid));
    return names.map((n) => {
      if (n === "jobName") return cmd || null;
      if (n === "jobPid") return jobPid;
      if (n === "pid") return Number(server) || null;
      if (n === "tty") return /^\/dev\/(pts\/\d+|ttys?\d+)$/.test(tty) ? tty : null;
      return cwd || null;
    });
  }

  async freshStatus(sessionId: string): Promise<string | null> {
    const [job] = await this.sessionVars(sessionId, ["jobName"]);
    if (!claimsClaude(typeof job === "string" ? job : null)) return null;
    return statusFromScreen(await this.freshScreenText(sessionId), this.showsDialog);
  }

  async freshScreenText(sessionId: string): Promise<string> {
    return (await this.run(["capture-pane", "-p", "-t", fromId(sessionId, "p")])).replace(/\n$/, "");
  }

  async screenFrame(sessionId: string): Promise<ScreenFrame> {
    const pane = fromId(sessionId, "p");
    const out = await this.run(["capture-pane", "-p", "-e", "-t", pane, ";", "display", "-p", "-t", pane, "#{cursor_x}\t#{cursor_y}\t#{pane_width}\t#{pane_height}"]);
    const lines = out.replace(OSC, "").replace(/\n$/, "").split("\n");
    const [cx, cy, w, h] = (lines.pop() ?? "").split("\t").map(Number);
    const rows = h || lines.length;
    const body = lines.slice(0, rows).map((l) => `${ESC}[0m${l}`).join("\r\n");
    const x = cx || 0, y = Math.max(0, Math.min(rows - 1, cy || 0));
    return { cols: w || 80, rows, cursor: { x, y }, ansi: `${ESC}[H${ESC}[2J${body}${ESC}[0m${ESC}[${y + 1};${x + 1}H` };
  }

  async trailingLines(sessionId: string, count: number): Promise<{ text: string; ansi: string }[]> {
    const n = Math.max(1, Math.min(20_000, Math.floor(count)));
    const out = await this.run(["capture-pane", "-p", "-e", "-S", `-${n}`, "-t", fromId(sessionId, "p")], 10_000);
    const lines = out.replace(OSC, "").replace(/\n$/, "").split("\n").slice(-n);
    return lines.map((l) => ({ text: l.replace(SGR, ""), ansi: `${ESC}[0m${l}` }));
  }

  async subscribeScreen(sessionId: string): Promise<void> {
    fromId(sessionId, "p");
    if (!this.screenSubs.has(sessionId)) this.screenSubs.set(sessionId, "");
    if (!this.screenTimer) {
      this.screenTimer = setInterval(() => { void this.pollScreens(); }, this.screenPollMs);
      this.screenTimer.unref();
    }
  }

  async unsubscribeScreen(sessionId: string): Promise<void> {
    this.screenSubs.delete(sessionId);
    if (!this.screenSubs.size && this.screenTimer) {
      clearInterval(this.screenTimer);
      this.screenTimer = null;
    }
  }

  private polling = false;
  /** No push API without a control client (which would resize windows): poll and diff. */
  private async pollScreens(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      await Promise.all([...this.screenSubs.keys()].map(async (sid) => {
        try {
          const f = await this.screenFrame(sid);
          const h = createHash("sha1").update(f.ansi).digest("hex");
          if (this.screenSubs.has(sid) && this.screenSubs.get(sid) !== h) {
            this.screenSubs.set(sid, h);
            this.emit("screen", sid);
          }
        } catch { /* pane closed: the tree drops it */ }
      }));
    } finally {
      this.polling = false;
    }
  }

  /** Exact bytes, as hex, so tmux parses no key names and adds no paste markers. */
  async sendText(sessionId: string, text: string): Promise<void> {
    const pane = fromId(sessionId, "p");
    const bytes = Buffer.from(text, "utf8");
    for (let i = 0; i < bytes.length; i += SEND_CHUNK) {
      const hex = [...bytes.subarray(i, i + SEND_CHUNK)].map((b) => b.toString(16).padStart(2, "0"));
      await this.run(["send-keys", "-t", pane, "-H", ...hex]);
    }
  }

  /**
   * Every new-session would start a server if none runs. Inside pajama-bridge.service that server
   * (and every pane shell) would live in the bridge's cgroup and die on the next bridge restart, so
   * without autostart a missing server is an error, never a new one.
   */
  private async requireServer(): Promise<void> {
    if (this.autostart) return;
    try { await this.run(["list-sessions"]); } catch { throw new Error(`tmux server "${this.socket}" is not running`); }
  }

  private async ensureMain(): Promise<string> {
    await this.requireServer();
    // A server with no sessions at all (exit-empty off) prints nothing and exits 0 here.
    const found = (await this.run(["display", "-p", "-t", `=${MAIN_SESSION}:`, "#{session_id}"]).catch(() => "")).trim();
    if (/^\$\d+$/.test(found)) return found;
    return (await this.run(["new-session", "-d", "-P", "-F", "#{session_id}", "-s", MAIN_SESSION, "-c", os.homedir(), "-x", "120", "-y", "40"])).trim();
  }

  async createTab(o: CreateTabOpts): Promise<{ tabId: string; sessionId: string; windowId: string }> {
    const target = o.groupId ? fromId(o.groupId, "s") : await this.ensureMain();
    const args = ["new-window", "-d", "-P", "-F", "#{window_id}\t#{pane_id}", "-t", `${target}:`];
    // tmux expands formats in -c too: a folder named "x#(cmd)" would run cmd.
    if (o.cwd) args.push("-c", literal(o.cwd));
    const [wid, pid] = (await this.run(args)).trim().split("\t");
    const tabId = toId(wid), sessionId = toId(pid);
    if (o.command) await this.sendText(sessionId, o.command + "\r");
    await this.relist();
    return { tabId, sessionId, windowId: TMUX_WINDOW };
  }

  async closeTab(tabId: string): Promise<void> {
    await this.run(["kill-window", "-t", fromId(tabId, "w")]);
    await this.relist();
  }

  async moveTab(tabId: string, groupId: string | null | undefined, index?: number): Promise<void> {
    const tab = this.findTab(tabId);
    if (!tab) throw new Error("unknown tab");
    const w = fromId(tabId, "w");
    const dest = groupId === undefined ? fromId(tab.groupId!, "s") : groupId === null ? await this.ensureMain() : fromId(groupId, "s");
    const destGid = toId(dest);
    const others = this.tree.tabs.filter((t) => t.groupId === destGid && t.id !== tabId).sort((a, b) => a.index - b.index);
    const before = index !== undefined && index >= 0 && index < others.length ? others[index] : undefined;
    if (before) await this.run(["move-window", "-b", "-s", w, "-t", fromId(before.id, "w")]);
    else if (tab.groupId !== destGid || index !== undefined) await this.run(["move-window", "-a", "-s", w, "-t", others.length ? fromId(others[others.length - 1].id, "w") : `${dest}:`]);
    await this.relist();
  }

  async renameTab(tabId: string, title: string): Promise<void> {
    await this.run(["rename-window", "-t", fromId(tabId, "w"), "--", literal(cleanLabel(title, 200))]);
    await this.relist();
  }

  async focusTab(tabId: string): Promise<void> {
    await this.run(["select-window", "-t", fromId(tabId, "w")]);
  }

  /** tmux sessions do not nest. */
  readonly nestedGroups = false;

  async setGroupParent(): Promise<void> { throw new Error("tmux groups cannot nest"); }

  async createGroup(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }> {
    if (parentId) throw new Error("tmux groups cannot nest");
    await this.requireServer();
    const [sid, first] = (await this.run(["new-session", "-d", "-P", "-F", "#{session_id}\t#{window_id}", "-s", literal(sessionName(name)), "-x", "120", "-y", "40"])).trim().split("\t");
    await this.run(["set-option", "-t", sid, "@pajama_color", color.toLowerCase()]);
    const groupId = toId(sid);
    if (!tabIds?.length) {
      await this.relist();
      return { groupId, tabIds: [toId(first)] };
    }
    for (const t of tabIds) await this.run(["move-window", "-a", "-s", fromId(t, "w"), "-t", `${sid}:`]);
    await this.run(["kill-window", "-t", first]); // tmux sessions need a window: the placeholder goes now
    await this.relist();
    return { groupId, tabIds };
  }

  async renameGroup(groupId: string, name: string): Promise<void> {
    await this.run(["rename-session", "-t", fromId(groupId, "s"), "--", literal(sessionName(name))]);
    await this.relist();
  }

  async colorGroup(groupId: string, color: string): Promise<void> {
    await this.run(["set-option", "-t", fromId(groupId, "s"), "@pajama_color", color.toLowerCase()]);
    await this.relist();
  }

  /** Ungroups: the windows move to `main`, nothing is closed. */
  async deleteGroup(groupId: string): Promise<void> {
    const g = this.findGroup(groupId);
    if (!g) throw new Error("unknown group");
    if (g.name === MAIN_SESSION) throw new Error("the main group holds ungrouped tabs and cannot be deleted");
    const main = await this.ensureMain();
    for (const t of g.tabIds) await this.run(["move-window", "-a", "-s", fromId(t, "w"), "-t", `${main}:`]);
    await this.run(["kill-session", "-t", fromId(groupId, "s")]).catch(() => {}); // gone with its last window
    await this.relist();
  }

  async sessionPids(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    for (const [sid, pid] of this.panePid) if (pid > 0) out.set(pid, sid);
    return out;
  }

  /** Any program in a pane can rename tmux sessions (it has the socket), so every name counts. */
  async programNamedTabs(): Promise<Set<string> | null> {
    return new Set(this.tree.tabs.map((t) => t.id));
  }
}

/** Foreground process group of the tty a shell runs on (kernel), or null. */
async function foregroundPid(shellPid: number): Promise<number | null> {
  if (!Number.isInteger(shellPid) || shellPid <= 1) return null;
  const out = await new Promise<string>((resolve) => {
    execFile("/bin/ps", ["-o", "tpgid=", "-p", String(shellPid)], { timeout: 3000 }, (_e, so) => resolve(String(so ?? "")));
  });
  const n = Number(out.trim());
  return Number.isInteger(n) && n > 1 ? n : null;
}
