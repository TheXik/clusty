// The Clusty PTY source ("Any terminal"): every live `clusty run` holder is one tab with one
// session. The bridge connects to each holder's endpoint as a client (protocol.ts), feeds the byte
// stream into a headless emulator (screen.ts) and answers the TerminalSource calls from it. The
// bridge never owns the agents: a restart reconnects and rebuilds the screens from the holders'
// replay buffers.
//
// Facts the tiers depend on come from the kernel, not from the holder: the foreground process of
// the pty (ps tpgid of the holder's child), its name and cwd, and that the child's parent really is
// the holder process (ps ppid), the same rules as tmux (PLAN.md, tmux mapping).
//
// Tab groups, moves, nesting and phone-set titles live in the bridge's own store (groups.ts), since
// the outer terminals have no groups the bridge could read. "Show on computer" raises the outer
// terminal app on macOS (and the exact Terminal.app or iTerm2 tab, found by its tty).
import { execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { readlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { CreateTabOpts, SessionVar, TerminalSource } from "../backend.ts";
import { pajamaHome } from "../config.ts";
import { selfArgv } from "../runtime.ts";
import { statusFromScreen } from "../tmux/backend.ts";
import { cleanLabel, TerminalError, type ScreenFrame, type Tree, type TreeGroup, type TreeSession, type TreeTab } from "../terminal/types.ts";
import { PtyGroupStore, ptyGroupsFile } from "./groups.ts";
import { encode, encodeChunks, endpointFor, FrameDecoder, type HolderInfo, isHolderId, parseJson, PROTOCOL_VERSION, ptyDir, T, TTY_RE, cleanSize } from "./protocol.ts";
import { newHolderId } from "./holder.ts";
import { Screen } from "./screen.ts";

export type ExecFn = (file: string, args: string[]) => Promise<string>;

const run: ExecFn = (file, args) => new Promise((resolve) => {
  execFile(file, args, { timeout: 3000, maxBuffer: 1024 * 1024 }, (_e, out) => resolve(String(out ?? "")));
});

/** The single "window" all PTY tabs live in. */
export const PTY_WINDOW = "pty";

/** A detached holder for a phone tab, started outside the bridge (survives its restart). */
export type DetachedSpawner = (id: string, cwd: string, argv: string[], home: string) => void;

/**
 * Default: node <bridge>/src/pty/main.ts run --detached (the compiled binary: clusty run
 * --detached), in its own session (setsid through detached:true), so launchd's process group
 * cleanup never reaches it. Under systemd (Linux, the bridge unit) a child would live in the
 * bridge's cgroup and die with it, so it gets its own transient scope with systemd-run --user --scope.
 */
export const spawnDetachedHolder: DetachedSpawner = (id, cwd, argv, home) => {
  const [node, ...self] = selfArgv("pty");
  const args = [...self, "run", "--detached", "--id", id, "--cwd", cwd, "--", ...argv];
  const env = { ...process.env, PAJAMA_HOME: home };
  const scoped = process.platform === "linux" && !!process.env.INVOCATION_ID && fs.existsSync("/usr/bin/systemd-run");
  const [file, fargs] = scoped ? ["/usr/bin/systemd-run", ["--user", "--scope", "--quiet", "--collect", node, ...args]] : [node, args];
  // The holder's stderr goes to <id>.err next to its socket, so a holder that dies on start can say why.
  let err: number | "ignore" = "ignore";
  try { err = fs.openSync(holderErrPath(home, id), "a", 0o600); } catch { /* no log then */ }
  const c = spawn(file, fargs, { cwd, detached: true, stdio: ["ignore", "ignore", err], env });
  if (typeof err === "number") fs.closeSync(err);
  c.on("error", () => {});
  c.unref();
};

/** Bundle ids are put into AppleScript and argv: plain characters only. */
const BUNDLE_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;

const APP_BY_BUNDLE: Record<string, string> = {
  "com.apple.Terminal": "Terminal",
  "com.googlecode.iterm2": "iTerm2",
  "com.mitchellh.ghostty": "Ghostty",
  "dev.warp.Warp-Stable": "Warp",
  "dev.warp.Warp-Preview": "Warp",
  "com.microsoft.VSCode": "VS Code",
  "com.microsoft.VSCodeInsiders": "VS Code",
  "com.todesktop.230313mzl4w4u92": "Cursor",
  "net.kovidgoyal.kitty": "kitty",
  "com.github.wez.wezterm": "WezTerm",
  "org.alacritty": "Alacritty",
};
const APP_BY_TERM_PROGRAM: Record<string, string> = {
  Apple_Terminal: "Terminal", "iTerm.app": "iTerm2", ghostty: "Ghostty", WarpTerminal: "Warp", vscode: "VS Code",
  WezTerm: "WezTerm", tmux: "tmux", kitty: "kitty", Alacritty: "Alacritty",
  "gnome-terminal": "GNOME Terminal", konsole: "Konsole", "windows-terminal": "Windows Terminal",
};
const APP_BY_TERM: Record<string, string> = { "xterm-ghostty": "Ghostty", "xterm-kitty": "kitty", alacritty: "Alacritty", "wezterm": "WezTerm" };

/** A person's name for the terminal a holder runs in ("Ghostty", "Terminal"), or null. */
export function outerTerminalName(i: Pick<HolderInfo, "termProgram" | "bundleId" | "term" | "detached">): string | null {
  if (i.detached) return null;
  return (i.bundleId && APP_BY_BUNDLE[i.bundleId]) || APP_BY_TERM_PROGRAM[i.termProgram] || (i.term && APP_BY_TERM[i.term]) || null;
}

/** AppleScript lines that select the tab (or iTerm2 session) on `tty` and bring it to the front, printing "ok". */
export function selectTabScript(bundleId: string, tty: string): string[] | null {
  if (!TTY_RE.test(tty) || !BUNDLE_RE.test(bundleId)) return null;
  if (bundleId === "com.apple.Terminal") {
    return [
      `tell application id "${bundleId}"`,
      "repeat with w in windows", "repeat with t in tabs of w",
      `if tty of t is "${tty}" then`, "set selected of t to true", "set index of w to 1", "activate", "return \"ok\"", "end if",
      "end repeat", "end repeat", "end tell", "return \"none\"",
    ];
  }
  if (bundleId === "com.googlecode.iterm2") {
    return [
      `tell application id "${bundleId}"`,
      "repeat with w in windows", "repeat with t in tabs of w", "repeat with s in sessions of t",
      `if tty of s is "${tty}" then`, "select w", "select t", "select s", "activate", "return \"ok\"", "end if",
      "end repeat", "end repeat", "end repeat", "end tell", "return \"none\"",
    ];
  }
  return null;
}

/** Where a detached holder's stderr goes until its session is up. */
export function holderErrPath(home: string, id: string): string { return path.join(ptyDir(home), `${id}.err`); }

interface PtySession {
  id: string;
  sock: net.Socket;
  info: HolderInfo | null;
  screen: Screen | null;
  /** Kernel facts, refreshed on every relist. */
  fgPid: number | null;
  job: string | null;
  cwd: string | null;
  /** The child's parent is the holder pid it reported (ps). False until checked. */
  parentOk: boolean;
  outAt: number;
  inAt: number;
  ready: Promise<void>;
  setReady: () => void;
  exited: boolean;
  /** Claude status from the screen, Amp status from its bell, else null. */
  claudeStatus?: string | null;
}

export interface PtyBackendOptions {
  /** PAJAMA_HOME. Default the bridge's. */
  home?: string;
  relistMs?: number;
  /** Claude permission-dialog detector (the agent's screenShowsDialog). */
  showsDialog?: (screen: string) => boolean;
  exec?: ExecFn;
  spawnDetached?: DetachedSpawner;
  platform?: NodeJS.Platform;
  /** The shell a phone tab starts. Default $SHELL, else zsh on macOS and bash on Linux. */
  shell?: string;
  now?: () => number;
  /** The group store file. Default <home>/pty-groups.json. */
  groupsFile?: string;
}

/** `claude` or a bare version number (Claude Code's binary is named by its version). */
const claimsClaude = (job: string | null) => !!job && (job === "claude" || /^\d+\.\d+\.\d+$/.test(job));

/**
 * Amp has no hooks: with AMP_FORCE_BEL (pty/run.ts) it rings the bell when it completes a task or
 * is blocked waiting for input (https://ampcode.com/docs/cli/settings). A bell after the user's
 * last input = "idle" (your turn), output after the last input in the last 3 s = "working".
 */
export function ampStatus(s: { bellAt: number; inAt: number; outAt: number }, now: number): "working" | "idle" {
  if (s.bellAt > s.inAt) return "idle";
  if (s.outAt > s.inAt && now - s.outAt < 3000) return "working";
  return "idle";
}

export class PtyBackend extends EventEmitter implements TerminalSource {
  tree: Tree = { groups: [], tabs: [] };
  connected = false;
  permissionProblem: string | null = null;
  private readonly home: string;
  private readonly relistMs: number;
  private readonly showsDialog: (s: string) => boolean;
  private readonly exec: ExecFn;
  private readonly spawnDetached: DetachedSpawner;
  private readonly linux: boolean;
  private readonly mac: boolean;
  readonly groups: PtyGroupStore;
  /** Groups nest one level deep, like iTerm2. */
  readonly nestedGroups = true;
  private readonly shell: string;
  private readonly now: () => number;
  private sessions = new Map<string, PtySession>();
  private subs = new Set<string>();
  private screenTimers = new Map<string, NodeJS.Timeout>();
  private relistTimer: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private treeJson = "";
  private relisting: Promise<void> | null = null;
  private stopped = false;

  constructor(o: PtyBackendOptions = {}) {
    super();
    this.home = o.home ?? pajamaHome();
    this.relistMs = o.relistMs ?? 2000;
    this.showsDialog = o.showsDialog ?? (() => false);
    this.exec = o.exec ?? run;
    this.spawnDetached = o.spawnDetached ?? spawnDetachedHolder;
    this.linux = (o.platform ?? process.platform) === "linux";
    this.mac = (o.platform ?? process.platform) === "darwin";
    this.groups = new PtyGroupStore(o.groupsFile ?? ptyGroupsFile(this.home));
    this.shell = o.shell ?? (process.env.SHELL && path.isAbsolute(process.env.SHELL) ? process.env.SHELL : process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
    this.now = o.now ?? Date.now;
  }

  get dir(): string { return ptyDir(this.home); }

  async start(): Promise<void> {
    this.stopped = false;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(this.dir);
    if (!st.isDirectory() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) {
      this.permissionProblem = `${this.dir} is not a plain folder of this user`;
      throw new Error(this.permissionProblem);
    }
    fs.chmodSync(this.dir, 0o700);
    this.connected = true;
    this.scan();
    try {
      this.watcher = fs.watch(this.dir, () => this.scan());
      this.watcher.on("error", () => {});
    } catch { /* the periodic relist scans too */ }
    await this.relist();
    this.relistTimer = setInterval(() => { this.scan(); void this.relist().catch(() => {}); }, this.relistMs);
    this.relistTimer.unref();
    this.emit("connected");
  }

  stop(): void {
    this.stopped = true;
    if (this.relistTimer) clearInterval(this.relistTimer);
    this.relistTimer = null;
    this.watcher?.close();
    this.watcher = null;
    for (const t of this.screenTimers.values()) clearTimeout(t);
    this.screenTimers.clear();
    for (const s of this.sessions.values()) { s.sock.destroy(); s.screen?.dispose(); }
    this.sessions.clear();
    this.connected = false;
  }

  // ---------- holders ----------

  /** Connects to every holder endpoint in the folder not connected yet. */
  scan(): void {
    if (this.stopped) return;
    let names: string[] = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    const alive = new Set<string>();
    for (const n of names) {
      const m = /^([0-9a-f]{16})\.sock$/.exec(n);
      if (!m) continue;
      alive.add(m[1]);
      if (!this.sessions.has(m[1])) this.connect(m[1]);
    }
    // Group members whose holder is gone (its endpoint removed) leave the store. No endpoint at all prunes nothing.
    try { if (this.groups.prune(alive)) this.publish(); } catch { /* store not writable: try again next scan */ }
  }

  private connect(id: string): void {
    let setReady!: () => void;
    const ready = new Promise<void>((r) => { setReady = r; });
    const sock = net.createConnection(endpointFor(id, this.home));
    const s: PtySession = { id, sock, info: null, screen: null, fgPid: null, job: null, cwd: null, parentOk: false, outAt: 0, inAt: 0, ready, setReady, exited: false };
    this.sessions.set(id, s);
    const dec = new FrameDecoder((type, payload) => this.onFrame(s, type, payload));
    sock.on("connect", () => sock.write(encode(T.HELLO, { v: PROTOCOL_VERSION, role: "bridge" })));
    sock.on("data", (d: Buffer) => { try { dec.push(d); } catch { sock.destroy(); } });
    sock.on("error", (e) => {
      // Nobody listens: a holder that died without cleaning up. Its files go, only when the holder is gone.
      if ((e as NodeJS.ErrnoException).code === "ECONNREFUSED") this.removeStale(id);
    });
    sock.on("close", () => {
      if (this.sessions.get(id) !== s) return;
      this.sessions.delete(id);
      s.screen?.dispose();
      s.setReady();
      this.unsubscribeScreen(id).catch(() => {});
      this.publish();
    });
  }

  private removeStale(id: string): void {
    const meta = path.join(this.dir, `${id}.json`);
    let pid = 0;
    try { pid = Number(JSON.parse(fs.readFileSync(meta, "utf8")).holderPid) || 0; } catch { /* none */ }
    let alive = false;
    if (pid > 1) { try { process.kill(pid, 0); alive = true; } catch (e) { alive = (e as NodeJS.ErrnoException).code === "EPERM"; } }
    if (alive) return;
    // A holder binds its socket before it listens and writes its metadata: on Linux a connect in that
    // gap is refused. Never delete a socket that young, or a starting session loses its endpoint.
    if (!pid) {
      try { if (this.now() - fs.statSync(path.join(this.dir, `${id}.sock`)).mtimeMs < 15_000) return; } catch { /* gone */ }
    }
    for (const f of [path.join(this.dir, `${id}.sock`), meta]) { try { fs.unlinkSync(f); } catch { /* gone */ } }
  }

  private onFrame(s: PtySession, type: T, payload: Buffer): void {
    if (type === T.INFO) {
      const i = parseJson<HolderInfo>(payload);
      const size = cleanSize(i);
      if (!i || i.id !== s.id || !size || !Number.isInteger(i.holderPid) || !Number.isInteger(i.childPid)) { s.sock.destroy(); return; }
      const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : "");
      s.info = {
        ...i, agent: cleanLabel(String(i.agent ?? ""), 200), cwd: typeof i.cwd === "string" ? i.cwd : "", tty: str(i.tty, TTY_RE),
        termProgram: cleanLabel(String(i.termProgram ?? ""), 64), bundleId: str(i.bundleId, BUNDLE_RE), term: str(i.term, /^[A-Za-z0-9._+-]{1,64}$/),
        outerTty: str(i.outerTty, TTY_RE), group: typeof i.group === "string" ? cleanLabel(i.group, 100) : "",
        caps: Array.isArray(i.caps) ? i.caps.filter((c): c is string => typeof c === "string").slice(0, 16) : [],
      };
      s.screen = new Screen(size.cols, size.rows);
      s.cwd = s.info.cwd || null;
      // First sight of this holder: into the group it asked for, else the ungrouped tabs.
      try { this.groups.place(s.id, s.info.group); } catch { /* store not writable: it shows ungrouped */ }
      s.setReady();
      void this.relist().catch(() => {});
      return;
    }
    if (!s.screen) return;
    if (type === T.OUTPUT) {
      s.screen.write(payload);
      s.outAt = this.now();
      this.screenChanged(s.id);
    } else if (type === T.SIZE) {
      const size = cleanSize(parseJson(payload));
      if (size) { s.screen.resize(size.cols, size.rows); this.screenChanged(s.id); this.publish(); }
    } else if (type === T.EXIT) {
      s.exited = true;
    }
  }

  /** "screen" for subscribed sessions, at most every 30 ms. */
  private screenChanged(id: string): void {
    if (!this.subs.has(id) || this.screenTimers.has(id)) return;
    this.screenTimers.set(id, setTimeout(() => {
      this.screenTimers.delete(id);
      if (this.subs.has(id)) this.emit("screen", id);
    }, 30));
  }

  // ---------- tree ----------

  /** Kernel facts per session, then the tree. One at a time. */
  relist(): Promise<void> {
    if (this.relisting) return this.relisting;
    this.relisting = (async () => {
      try {
        const live = [...this.sessions.values()].filter((s) => s.info);
        await this.refreshFacts(live);
        await Promise.all(live.map(async (s) => {
          if (!s.screen) return;
          const job = this.agentName(s);
          if (claimsClaude(job)) s.claudeStatus = statusFromScreen(await s.screen.text(), this.showsDialog);
          else if (job === "amp") s.claudeStatus = ampStatus({ bellAt: s.screen.bellAt, inAt: s.inAt, outAt: s.outAt }, this.now());
          else s.claudeStatus = null;
        }));
        this.publish();
      } finally {
        this.relisting = null;
      }
    })();
    return this.relisting;
  }

  /** The name to judge a session by: the foreground job, or what was started while that runs. */
  private agentName(s: PtySession): string | null {
    if (s.job && s.fgPid && s.fgPid !== s.info?.childPid) return s.job;
    return s.job ?? (s.info ? path.basename(s.info.agent) : null);
  }

  /** ps for ppid and tty foreground group of every holder child, then the foreground jobs' names and cwds. */
  private async refreshFacts(list: PtySession[]): Promise<void> {
    if (!list.length) return;
    const out = await this.exec("/bin/ps", ["-o", "pid=,ppid=,tpgid=", "-p", list.map((s) => s.info!.childPid).join(",")]);
    const rows = new Map<number, { ppid: number; tpgid: number }>();
    for (const line of out.split("\n")) {
      const f = line.trim().split(/\s+/).map(Number);
      if (f.length === 3 && f.every(Number.isInteger)) rows.set(f[0], { ppid: f[1], tpgid: f[2] });
    }
    for (const s of list) {
      const r = rows.get(s.info!.childPid);
      s.parentOk = !!r && r.ppid === s.info!.holderPid;
      s.fgPid = r && r.tpgid > 1 ? r.tpgid : null;
    }
    const fg = [...new Set(list.map((s) => s.fgPid).filter((p): p is number => !!p))];
    if (!fg.length) { for (const s of list) s.job = null; return; }
    const names = new Map<number, string>();
    const comm = await this.exec("/bin/ps", ["-o", "pid=,comm=", "-p", fg.join(",")]);
    for (const line of comm.split("\n")) {
      const m = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (m) names.set(Number(m[1]), path.basename(m[2].trim()));
    }
    // On Linux `comm` is the main thread's name, which Node and Bun set to "MainThread". The
    // executable from the kernel matches what macOS `ps` reports (node, claude, 2.1.327).
    if (this.linux) {
      await Promise.all(fg.map(async (pid) => {
        const exe = await readlink(`/proc/${pid}/exe`).catch(() => null);
        if (exe) names.set(pid, path.basename(exe.replace(/ \(deleted\)$/, "")));
      }));
    }
    await Promise.all(list.map(async (s) => {
      s.job = s.fgPid && names.has(s.fgPid) ? cleanLabel(names.get(s.fgPid)!, 60) : null;
      if (s.fgPid) s.cwd = (await this.cwdOf(s.fgPid)) ?? s.cwd;
    }));
  }

  /** Kernel cwd of a pid: /proc on Linux, lsof on macOS. Null when unreadable. */
  private async cwdOf(pid: number): Promise<string | null> {
    if (this.linux) return readlink(`/proc/${pid}/cwd`).catch(() => null);
    const out = await this.exec("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
    const m = /^n(\/.*)$/m.exec(out);
    return m ? m[1] : null;
  }

  /**
   * The tree: tabs in the store's order (each top-level group's tabs, its sub-groups' tabs, then
   * the ungrouped ones), groups that have a live tab (or a sub-group with one).
   */
  private publish(): void {
    const live = [...this.sessions.values()].filter((s) => s.info && s.screen).sort((a, b) => a.info!.startedAt - b.info!.startedAt);
    const byId = new Map(live.map((s) => [s.id, s]));
    const order = this.groups.order().filter((id) => byId.has(id));
    const placed = new Set(order);
    for (const s of live) if (!placed.has(s.id)) order.push(s.id);
    const tabs: TreeTab[] = order.map((id, index) => {
      const s = byId.get(id)!;
      const agent = path.basename(s.info!.agent);
      const title = cleanLabel(s.screen!.title || agent);
      const sess: TreeSession = {
        id: s.id, title, cwd: s.cwd, job: s.job, cols: s.screen!.cols, rows: s.screen!.rows,
        claude: s.claudeStatus ? { status: s.claudeStatus } : null,
      };
      const g = this.groups.groupOf(s.id);
      return { id: `t${s.id}`, title: this.groups.title(s.id) ?? title, groupId: g ? g.id : null, windowId: PTY_WINDOW, index, sessions: [sess], canFocus: !this.cannotFocus(s.info!) };
    });
    const tabsOf = (gid: string) => tabs.filter((t) => t.groupId === gid).map((t) => t.id);
    const all = this.groups.list();
    const shown = new Set(all.filter((g) => tabsOf(g.id).length).map((g) => g.id));
    for (const g of all) if (g.parentId && shown.has(g.id)) shown.add(g.parentId);
    const groups: TreeGroup[] = all.filter((g) => shown.has(g.id)).map((g) => ({
      id: g.id, name: g.name, color: g.color, collapsed: g.collapsed, windowId: PTY_WINDOW, tabIds: tabsOf(g.id), parentId: g.parentId,
    }));
    const t: Tree = { groups, tabs };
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

  private live(sessionId: string): PtySession & { info: HolderInfo; screen: Screen } {
    const s = isHolderId(sessionId) ? this.sessions.get(sessionId) : undefined;
    if (!s || !s.info || !s.screen) throw new Error("unknown session");
    return s as PtySession & { info: HolderInfo; screen: Screen };
  }

  /**
   * For the hook server: the session of a CLUSTY_SESSION_ID and the pids a hook's parent may be.
   * Fresh from the kernel: the holder's child (only when its parent really is the holder), the
   * pty's foreground process, and that process's direct children (a CLI whose launcher spawns the
   * real binary). Null when no verified holder has the id.
   */
  async hookPids(clustyId: string): Promise<{ sessionId: string; pids: number[] } | null> {
    const s = isHolderId(clustyId) ? this.sessions.get(clustyId) : undefined;
    if (!s?.info) return null;
    await this.refreshFacts([s]);
    if (!s.parentOk) return null;
    const pids = new Set<number>([s.info.childPid]);
    if (s.fgPid) {
      pids.add(s.fgPid);
      const all = await this.exec("/bin/ps", ["-A", "-o", "pid=,ppid="]);
      for (const line of all.split("\n")) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (ppid === s.fgPid && pid > 1) pids.add(pid);
      }
    }
    return { sessionId: s.id, pids: [...pids] };
  }

  // ---------- sessions ----------

  /**
   * jobName = the pty's foreground process name, jobPid = its pid (kernel tpgid), pid = the holder
   * (the parent of what it spawned, like iTerm2's login process), path = the kernel cwd, tty = the pty.
   */
  async sessionVars(sessionId: string, names: SessionVar[]): Promise<unknown[]> {
    const s = this.live(sessionId);
    await this.refreshFacts([s]);
    return names.map((n) => {
      if (n === "jobName") return s.job;
      if (n === "jobPid") return s.fgPid;
      if (n === "pid") return s.parentOk ? s.info.holderPid : null;
      if (n === "tty") return s.info.tty || null;
      return s.cwd;
    });
  }

  async freshStatus(sessionId: string): Promise<string | null> {
    const s = this.live(sessionId);
    await this.refreshFacts([s]);
    const job = this.agentName(s);
    if (claimsClaude(job)) return statusFromScreen(await s.screen.text(), this.showsDialog);
    if (job === "amp") return ampStatus({ bellAt: s.screen.bellAt, inAt: s.inAt, outAt: s.outAt }, this.now());
    return null;
  }

  freshScreenText(sessionId: string): Promise<string> { return this.live(sessionId).screen.text(); }
  screenFrame(sessionId: string): Promise<ScreenFrame> { return this.live(sessionId).screen.frame(); }
  trailingLines(sessionId: string, count: number): Promise<{ text: string; ansi: string }[]> {
    return this.live(sessionId).screen.trailing(count);
  }

  async subscribeScreen(sessionId: string): Promise<void> {
    this.live(sessionId);
    this.subs.add(sessionId);
  }

  async unsubscribeScreen(sessionId: string): Promise<void> {
    this.subs.delete(sessionId);
    const t = this.screenTimers.get(sessionId);
    if (t) { clearTimeout(t); this.screenTimers.delete(sessionId); }
  }

  async sendText(sessionId: string, text: string): Promise<void> {
    const s = this.live(sessionId);
    if (s.sock.destroyed || s.exited) throw new Error("session ended");
    s.inAt = this.now();
    for (const f of encodeChunks(T.INPUT, Buffer.from(text, "utf8"))) s.sock.write(f);
  }

  // ---------- tabs ----------

  /**
   * A phone tab: a detached holder running the login shell in `cwd` (default the home folder),
   * in `groupId` when given. Resolves once the bridge is connected to it.
   */
  async createTab(o: CreateTabOpts): Promise<{ tabId: string; sessionId: string; windowId: string }> {
    if (o.groupId && !this.groups.get(o.groupId)) throw new TerminalError("E_NOT_FOUND", "That group no longer exists.");
    let cwd = os.homedir();
    if (o.cwd) {
      if (!path.isAbsolute(o.cwd)) throw new Error("cwd must be absolute");
      try { if (fs.statSync(o.cwd).isDirectory()) cwd = o.cwd; } catch { throw new Error("cwd is not a folder"); }
    }
    const id = newHolderId();
    this.spawnDetached(id, cwd, [this.shell, "-l"], this.home);
    const end = this.now() + 10_000;
    for (;;) {
      this.scan();
      const s = this.sessions.get(id);
      if (s?.info && s.screen) break;
      if (this.now() > end) {
        let why = "";
        try { why = fs.readFileSync(holderErrPath(this.home, id), "utf8").trim().slice(-400); } catch { /* none */ }
        throw new Error(`the new session did not start${why ? `: ${why}` : ""}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    fs.rmSync(holderErrPath(this.home, id), { force: true });
    if (o.groupId && this.groups.get(o.groupId)) {
      this.groups.place(id);
      this.groups.move(id, o.groupId);
    }
    await this.relist();
    if (o.command) await this.sendText(id, o.command + "\r");
    return { tabId: `t${id}`, sessionId: id, windowId: PTY_WINDOW };
  }

  /** Ends the agent like closing a tab (the holder sends SIGHUP, SIGKILL after 3 s). */
  async closeTab(tabId: string): Promise<void> {
    const s = this.tab(tabId);
    s.sock.write(encode(T.KILL, {}));
    await new Promise<void>((resolve) => {
      if (s.sock.destroyed) return resolve();
      const t = setTimeout(resolve, 4000);
      s.sock.once("close", () => { clearTimeout(t); resolve(); });
    });
    this.publish();
  }

  /**
   * The title is kept on the bridge (and survives its restart). The outer terminal shows it too:
   * the holder writes an OSC 2 title sequence to it, never to the agent.
   */
  async renameTab(tabId: string, title: string): Promise<void> {
    const s = this.tab(tabId);
    this.groups.setTitle(s.id, title);
    this.outerTitle(s, this.groups.title(s.id) ?? "");
    this.publish();
  }

  /** A pane name from the phone goes to the outer terminal's title (one pane per tab here). */
  async renameSession(sessionId: string, name: string): Promise<void> {
    this.outerTitle(this.live(sessionId), cleanLabel(name, 200));
  }

  private outerTitle(s: PtySession & { info: HolderInfo }, title: string): void {
    if (!title || s.info.detached || !s.info.caps?.includes("title") || s.sock.destroyed) return;
    s.sock.write(encode(T.TITLE, { title }));
  }

  /** Why this holder's tab cannot be raised on the computer, or null when it can. */
  private cannotFocus(i: HolderInfo): string | null {
    const name = outerTerminalName(i);
    if (i.detached) return "This tab runs in the background on the computer, it has no window to show.";
    if (!this.mac) return `${name ?? "This terminal"} can't be brought to the front from the phone on this computer.`;
    if (!i.bundleId || !BUNDLE_RE.test(i.bundleId)) return `Clusty doesn't know which app ${name ? `(${name}) ` : ""}this tab runs in, so it can't show it. Starting the session again fixes that.`;
    return null;
  }

  /**
   * macOS: brings the outer terminal app to the front, never starting one that is not running.
   * Terminal.app and iTerm2 also select the exact tab (found by its tty). Anything else only
   * activates the app (its own tabs cannot be told apart from here).
   */
  async focusTab(tabId: string): Promise<void> {
    const s = this.tab(tabId);
    const why = this.cannotFocus(s.info);
    if (why) throw new TerminalError("E_UNSUPPORTED", why);
    const bid = s.info.bundleId!;
    const name = outerTerminalName(s.info) ?? "The terminal app";
    const running = await this.exec("/usr/bin/osascript", ["-e", `application id "${bid}" is running`]);
    if (running.trim() !== "true") throw new TerminalError("E_UNSUPPORTED", `${name} isn't open on the computer anymore, so the tab can't be shown.`);
    const script = s.info.outerTty ? selectTabScript(bid, s.info.outerTty) : null;
    if (script) {
      const r = await this.exec("/usr/bin/osascript", script.flatMap((l) => ["-e", l]));
      if (r.trim() === "ok") return;
    }
    // No tab match or no automation permission: raising the (running) app still helps.
    await this.exec("/usr/bin/open", ["-b", bid]);
  }

  /** The person's name for where a tab lives ("Ghostty"), for error sentences. */
  terminalLabel(tabId: string): string | null {
    const s = this.sessions.get(tabId.replace(/^t/, ""));
    if (!s?.info) return null;
    return s.info.detached ? "a background session" : outerTerminalName(s.info);
  }

  /** A live tab's holder, by tab id ("t" + holder id). */
  private tab(tabId: string): PtySession & { info: HolderInfo; screen: Screen } {
    if (!/^t[0-9a-f]{16}$/.test(tabId) || !this.sessions.get(tabId.slice(1))?.info) throw new TerminalError("E_NOT_FOUND", "That tab is gone.");
    return this.live(tabId.slice(1));
  }

  // ---------- groups ----------

  /** Moves a tab into a group (null = ungrouped, undefined = its own group) at `index` among that group's tabs. */
  async moveTab(tabId: string, groupId: string | null | undefined, index?: number): Promise<void> {
    const s = this.tab(tabId);
    this.groups.move(s.id, groupId, index);
    this.publish();
  }

  /** A group of these tabs. Like iTerm2, a group needs a tab: without tabIds a new phone tab starts in it. */
  async createGroup(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }> {
    if (parentId && !this.groups.get(parentId)) throw new TerminalError("E_NOT_FOUND", "That group no longer exists.");
    let ids = tabIds ?? [];
    for (const t of ids) this.tab(t);
    if (!ids.length) ids = [(await this.createTab({})).tabId];
    const g = this.groups.create(name, color, ids.map((t) => t.slice(1)), parentId ?? null);
    this.publish();
    return { groupId: g.id, tabIds: ids };
  }

  async renameGroup(groupId: string, name: string): Promise<void> { this.groups.rename(groupId, name); this.publish(); }
  async colorGroup(groupId: string, color: string): Promise<void> { this.groups.color(groupId, color); this.publish(); }
  /** Ungroups its tabs (never closes one), sub-groups become top-level. */
  async deleteGroup(groupId: string): Promise<void> { this.groups.delete(groupId); this.publish(); }
  async setGroupParent(groupId: string, parentId: string | null): Promise<void> { this.groups.setParent(groupId, parentId); this.publish(); }

  /** Tabs in a group whose name a program chose (`clusty run --group`, CLUSTY_GROUP). Phone-named groups are not. */
  async programNamedTabs(): Promise<Set<string>> {
    return new Set([...this.groups.programNamed()].map((id) => `t${id}`));
  }

  async sessionPids(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    for (const s of this.sessions.values()) if (s.info && s.parentOk) out.set(s.info.childPid, s.id);
    return out;
  }
}
