// Facts the agent's tiers depend on, checked here instead of trusted from labels:
// - Is the foreground job of a session really Claude Code? iTerm2's jobName is a process title,
//   which any program can set (Claude Code sets it to its version, e.g. "2.1.327"). We resolve the
//   job's pid to its executable with lsof and accept only the Claude install.
// - Is a tab a tmux integration tab? Their group names come from the tmux @tab_groups option,
//   which any process in that tmux session (or a remote host) can write.
import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TerminalBackend } from "../backend.ts";
import { claimedProvider, inRoots, isNodeExe, providerRoots, type ProviderId, type ProviderRoots } from "../providers/registry.ts";

export type ExecFn = (file: string, args: string[]) => Promise<string>;

const run: ExecFn = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 3000, maxBuffer: 256 * 1024 }, (err, stdout) => (err && !stdout ? reject(err) : resolve(String(stdout))));
  });

/** Job names that claim to be Claude Code: "claude" or a bare x.y.z version. */
export function claimsClaude(job: string | null | undefined): boolean {
  return !!job && (job === "claude" || /^\d+\.\d+\.\d+$/.test(job));
}

function real(p: string): string | null {
  try { return realpathSync(p); } catch { return null; }
}

/** Real paths a Claude Code executable may live at: the versions folder and wherever `claude` on PATH resolves. */
export function claudeInstallRoots(home = os.homedir(), pathEnv = process.env.PATH ?? ""): { dirs: string[]; files: string[] } {
  const dirs = [path.join(home, ".local", "share", "claude", "versions")].map(real).filter((x): x is string => !!x);
  const files = [path.join(home, ".local", "bin", "claude"), ...pathEnv.split(":").filter((d) => path.isAbsolute(d)).map((d) => path.join(d, "claude"))]
    .map(real).filter((x): x is string => !!x);
  return { dirs, files: [...new Set(files)] };
}

export interface ProvenanceOptions {
  exec?: ExecFn;
  roots?: { dirs: string[]; files: string[] };
  now?: () => number;
  log?: (msg: string) => void;
  /** Tests: pretend another OS. */
  platform?: NodeJS.Platform;
  /** Install roots of the other agent CLIs (ROUND8 B). Default: providerRoots(), re-read every 60 s. */
  providerRoots?: (p: Exclude<ProviderId, "claude">) => ProviderRoots;
  /** Linux: the command line of a pid (tests). Default /proc/<pid>/cmdline. */
  readCmdline?: (pid: number) => Promise<string[] | null>;
}

export class Provenance {
  private readonly iterm: TerminalBackend;
  private readonly linux: boolean;
  private readonly exec: ExecFn;
  private readonly roots: { dirs: string[]; files: string[] };
  private readonly now: () => number;
  private readonly log?: (msg: string) => void;
  /** pid -> verified, for the life of the pid (rechecked after 5 min against pid reuse). */
  private readonly byPid = new Map<number, { ok: boolean; at: number }>();
  /** sessionId -> jobPid, refreshed after 3 s. */
  private readonly pidOf = new Map<string, { pid: number; job: string; at: number }>();
  private tmux: { tabs: Set<string>; at: number } | null = null;
  /** "<pid>:<provider>" -> verified, like byPid, for Codex, agy and the Gemini CLI. */
  private readonly agentByPid = new Map<string, { ok: boolean; at: number }>();
  /** sessionId -> the job pid and the provider its job name claims (refreshed after 3 s). */
  private readonly agentPidOf = new Map<string, { pid: number; job: string; provider: ProviderId; at: number }>();
  private readonly rootsOf: (p: Exclude<ProviderId, "claude">) => ProviderRoots;
  private readonly readCmdline: (pid: number) => Promise<string[] | null>;

  constructor(iterm: TerminalBackend, opts: ProvenanceOptions = {}) {
    this.iterm = iterm;
    this.linux = opts.platform ? opts.platform === "linux" : process.platform === "linux";
    this.exec = opts.exec ?? run;
    this.roots = opts.roots ?? claudeInstallRoots();
    this.now = opts.now ?? Date.now;
    this.log = opts.log;
    const cache = new Map<string, { roots: ProviderRoots; at: number }>();
    this.rootsOf = opts.providerRoots ?? ((p) => {
      // Re-read every 60 s: a CLI installed or updated after the bridge started is still found.
      const hit = cache.get(p);
      if (hit && this.now() - hit.at < 60_000) return hit.roots;
      const roots = providerRoots(p);
      cache.set(p, { roots, at: this.now() });
      return roots;
    });
    this.readCmdline = opts.readCmdline ?? (async (pid) => {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
      return raw ? raw.split("\0").filter(Boolean) : null;
    });
  }

  /** True only when the session's foreground process is the Claude Code binary. Fails closed. */
  async isClaude(sessionId: string, job: string | null | undefined): Promise<boolean> {
    if (!claimsClaude(job)) return false;
    try {
      const t = this.now();
      let entry = this.pidOf.get(sessionId);
      if (!entry || entry.job !== job || t - entry.at > 3000) {
        const [p] = await this.iterm.sessionVars(sessionId, ["jobPid"]);
        const pid = Number(p);
        if (!Number.isInteger(pid) || pid <= 1) return false;
        entry = { pid, job: String(job), at: t };
        this.pidOf.set(sessionId, entry);
      }
      const cached = this.byPid.get(entry.pid);
      if (cached && t - cached.at < 5 * 60_000) return cached.ok;
      const ok = await this.exeIsClaude(entry.pid);
      this.byPid.set(entry.pid, { ok, at: t });
      return ok;
    } catch (e) {
      this.log?.(`claude check failed: ${(e as Error).message}`);
      return false;
    }
  }

  /** The pid of the session's last verified Claude Code process (from isClaude), or null. No I/O. */
  verifiedPid(sessionId: string): number | null {
    const e = this.pidOf.get(sessionId);
    return e && this.byPid.get(e.pid)?.ok ? e.pid : null;
  }

  /**
   * Same check with every cache bypassed: reads jobName and jobPid from iTerm2 now and runs lsof
   * now. Used right before sending to a tab that was approved as Claude. Fails closed.
   */
  async isClaudeFresh(sessionId: string): Promise<boolean> {
    try {
      const [job, p] = await this.iterm.sessionVars(sessionId, ["jobName", "jobPid"]);
      const pid = Number(p);
      if (typeof job !== "string" || !claimsClaude(job) || !Number.isInteger(pid) || pid <= 1) return false;
      const ok = await this.exeIsClaude(pid);
      this.byPid.set(pid, { ok, at: this.now() });
      this.pidOf.set(sessionId, { pid, job, at: this.now() });
      return ok;
    } catch (e) {
      this.log?.(`fresh claude check failed: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * The real path of a process's running executable, or null. Linux: a binary that was replaced on
   * self-update shows as "<path> (deleted)": its folder is resolved instead.
   */
  private async exeOf(pid: number): Promise<string | null> {
    let exe: string | undefined;
    if (this.linux) {
      // The kernel's link to the running executable.
      exe = await readlink(`/proc/${pid}/exe`).catch(() => undefined);
    } else {
      // The first txt entry of a process is its executable (proc_pidpath equivalent).
      const out = await this.exec("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-Fn"]);
      exe = out.split("\n").find((l) => l.startsWith("n"))?.slice(1);
    }
    if (!exe || !path.isAbsolute(exe)) return null;
    let deleted = false;
    if (this.linux && exe.endsWith(" (deleted)")) { exe = exe.slice(0, -" (deleted)".length); deleted = true; }
    let r = real(exe);
    if (!r && deleted) { const d = real(path.dirname(exe)); r = d ? path.join(d, path.basename(exe)) : null; }
    return r;
  }

  private async exeIsClaude(pid: number): Promise<boolean> {
    // Linux: a Claude that updated itself runs a removed binary ("<path> (deleted)"). The running
    // inode is still the original, so its folder is checked against the install roots (exeOf).
    const r = await this.exeOf(pid);
    if (!r) return false;
    return this.roots.files.includes(r) || this.roots.dirs.some((d) => r.startsWith(d + path.sep));
  }

  // ---------- other agent CLIs (ROUND8 B) ----------

  /**
   * The agent CLI really running in front of a session, or null. Same rule as isClaude: the job
   * name only claims a provider, the job pid's real executable must be that provider's install
   * (the Gemini CLI: a node binary whose argv[1] is inside the gemini-cli package). Fails closed.
   */
  async agentOf(sessionId: string, job: string | null | undefined): Promise<ProviderId | null> {
    const claim = claimedProvider(job);
    if (!claim) return null;
    if (claim === "claude") return (await this.isClaude(sessionId, job)) ? "claude" : null;
    try {
      const t = this.now();
      let entry = this.agentPidOf.get(sessionId);
      if (!entry || entry.job !== job || t - entry.at > 3000) {
        const [p] = await this.iterm.sessionVars(sessionId, ["jobPid"]);
        const pid = Number(p);
        if (!Number.isInteger(pid) || pid <= 1) return null;
        entry = { pid, job: String(job), provider: claim, at: t };
        this.agentPidOf.set(sessionId, entry);
      }
      return (await this.pidIsProvider(entry.pid, claim)) ? claim : null;
    } catch (e) {
      this.log?.(`agent check failed: ${(e as Error).message}`);
      return null;
    }
  }

  /** The last verified agent of a session (from agentOf or isClaude), or null. No I/O. */
  verifiedAgent(sessionId: string): { provider: ProviderId; pid: number } | null {
    const c = this.verifiedPid(sessionId);
    if (c !== null) return { provider: "claude", pid: c };
    const e = this.agentPidOf.get(sessionId);
    return e && this.agentByPid.get(`${e.pid}:${e.provider}`)?.ok ? { provider: e.provider, pid: e.pid } : null;
  }

  /** The verified pid of `provider` in a session, or null. No I/O. */
  verifiedAgentPid(sessionId: string, provider: ProviderId): number | null {
    const v = this.verifiedAgent(sessionId);
    return v && v.provider === provider ? v.pid : null;
  }

  /** agentOf with every cache bypassed (right before sending or starting). */
  async agentFresh(sessionId: string): Promise<ProviderId | null> {
    try {
      const [job, p] = await this.iterm.sessionVars(sessionId, ["jobName", "jobPid"]);
      const pid = Number(p);
      const claim = typeof job === "string" ? claimedProvider(job) : null;
      if (!claim || !Number.isInteger(pid) || pid <= 1) return null;
      if (claim === "claude") return (await this.isClaudeFresh(sessionId)) ? "claude" : null;
      this.agentByPid.delete(`${pid}:${claim}`);
      this.agentPidOf.set(sessionId, { pid, job: String(job), provider: claim, at: this.now() });
      return (await this.pidIsProvider(pid, claim)) ? claim : null;
    } catch (e) {
      this.log?.(`fresh agent check failed: ${(e as Error).message}`);
      return null;
    }
  }

  private async pidIsProvider(pid: number, provider: Exclude<ProviderId, "claude">): Promise<boolean> {
    const key = `${pid}:${provider}`;
    const t = this.now();
    const cached = this.agentByPid.get(key);
    if (cached && t - cached.at < 5 * 60_000) return cached.ok;
    let ok = false;
    try {
      const exe = await this.exeOf(pid);
      const roots = this.rootsOf(provider);
      if (exe && provider !== "gemini") ok = inRoots(exe, roots);
      else if (exe && isNodeExe(exe)) {
        // The Gemini CLI: node running a script from the gemini-cli package, argv[1] exactly.
        const argv = this.linux ? await this.readCmdline(pid)
          : (await this.exec("/bin/ps", ["-o", "args=", "-p", String(pid)])).trim().split(" ");
        const script = argv?.[1] && path.isAbsolute(argv[1]) ? real(argv[1]) : null;
        ok = !!script && roots.dirs.some((d) => script.startsWith(d + path.sep));
      }
    } catch { ok = false; }
    this.agentByPid.set(key, { ok, at: t });
    if (this.agentByPid.size > 500) this.agentByPid.delete(this.agentByPid.keys().next().value as string);
    return ok;
  }

  /** Tab ids of tmux integration tabs (cached 5 s). Unknown = treated as tmux by callers. */
  async tmuxTabs(): Promise<Set<string> | null> {
    const t = this.now();
    if (this.tmux && t - this.tmux.at < 5000) return this.tmux.tabs;
    try {
      const tabs = await this.iterm.programNamedTabs();
      if (!tabs) return null;
      this.tmux = { tabs, at: t };
      return tabs;
    } catch (e) {
      this.log?.(`tmux check failed: ${(e as Error).message}`);
      return null;
    }
  }
}
