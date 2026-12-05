// ROUND2 item 7: Mac tabs whose foreground job is ssh to a known machine (config.json `remoteHosts`,
// none by default) get a `remoteMachine` label for the phone and a "<LABEL> · …" iTerm2 tab title. Only titles are set,
// nothing is ever typed, and only those tabs are touched. The previous title override is saved
// (memory plus ~/.pajama/ssh-labels.json, 0600) and restored when the ssh ends, but only while the
// title is still ours.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_REMOTE_HOSTS, paths, writeSecretFile } from "../config.ts";
import { cleanLabel, istr, type ITerm, type Tree } from "../iterm2/client.ts";
import { log } from "../log.ts";

/** OpenSSH options that take a value (attached `-p22` or the next word). */
const ARG_OPTS = new Set("BbcDEeFIiJLlmOopQRSWw".split(""));

/**
 * Destination host from ssh argv (argv[0] = ssh), or null. Skips options and their values (-p 22,
 * -i key, -o X=Y, -J jump: the jump host is not where the shell runs). Everything after the
 * destination is the remote command and never counts.
 */
export function sshDestination(argv: string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") return hostOf(argv[i + 1] ?? "");
    if (a.startsWith("-") && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        if (ARG_OPTS.has(a[j])) {
          const attached = a.slice(j + 1);
          const value = attached || argv[i + 1] || "";
          if (!attached) i++; // value is the next word
          // ps joins argv with spaces: a quoted `-o "ProxyJump host"` would shift every later word.
          // An -o value is always key=value, so one without "=" means the words cannot be trusted.
          if (a[j] === "o" && !value.includes("=")) return null;
          break;
        }
      }
      continue;
    }
    return hostOf(a);
  }
  return null;
}

/** iTerm2 titles are templates (`\(expr)` is evaluated): a backslash from program text must stay literal. */
export function literalTitle(text: string): string {
  return text.replace(/\\/g, "\\\\");
}

/** [user@]host[:port], ssh://[user@]host[:port], user@[v6]:port -> host, lowercased. */
function hostOf(dest: string): string | null {
  let d = dest.replace(/^ssh:\/\//i, "");
  d = d.slice(d.lastIndexOf("@") + 1);
  const v6 = /^\[([^\]]+)\]/.exec(d);
  if (v6) d = v6[1];
  else if ((d.match(/:/g) ?? []).length === 1) d = d.split(":")[0];
  d = d.replace(/\/.*$/, "").toLowerCase();
  return d || null;
}

/** Label for a destination host, matching the configured hosts case-insensitively (also host.tailnet.ts.net). */
export function remoteLabel(host: string | null, hosts: Record<string, string>): string | null {
  if (!host) return null;
  for (const [k, v] of Object.entries(hosts)) {
    const key = k.toLowerCase();
    if (host === key || (host.startsWith(`${key}.`) && /^[a-z0-9-]+\.ts\.net$/.test(host.slice(key.length + 1)))) return v;
  }
  return null;
}

/** Formats (raw templates), so a template title of Lukáš's comes back exactly. */
interface Saved { label: string; ours: string; prev: string }

function argvOf(pid: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    execFile("/bin/ps", ["-ww", "-o", "args=", "-p", String(pid)], { timeout: 3000 }, (_e, out) => {
      const s = String(out ?? "").trim();
      resolve(s ? s.split(/\s+/) : null);
    });
  });
}

export class SshLabels {
  private iterm: ITerm;
  private hosts: Record<string, string>;
  private setTitles: boolean;
  private file: string;
  /** sessionId -> label, from the last update. */
  private remote = new Map<string, string>();
  /** jobPid -> label|null: an ssh process keeps its argv. */
  private byPid = new Map<number, string | null>();
  private saved = new Map<string, Saved>(); // tabId -> what we replaced
  private running = false;
  private again = false;

  private argvOf: (pid: number) => Promise<string[] | null>;

  constructor(iterm: ITerm, o: { hosts?: Record<string, string>; setTitles?: boolean; file?: string; argv?: (pid: number) => Promise<string[] | null> } = {}) {
    this.iterm = iterm;
    this.argvOf = o.argv ?? argvOf;
    this.hosts = o.hosts ?? DEFAULT_REMOTE_HOSTS;
    this.setTitles = o.setTitles ?? true;
    this.file = o.file ?? path.join(paths.home, "ssh-labels.json");
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, Saved>;
      for (const [tab, v] of Object.entries(j)) if (v && typeof v.ours === "string" && typeof v.prev === "string") this.saved.set(tab, v);
    } catch { /* none yet */ }
  }

  label(sessionId: string): string | null { return this.remote.get(sessionId) ?? null; }

  /**
   * On every tree change. Serialized: a second call while one runs is folded into one more run.
   * Resolves true when the session labels changed (the caller pushes the tree again).
   */
  async update(tree: Tree): Promise<boolean> {
    if (this.running) { this.again = true; return false; }
    this.running = true;
    const before = JSON.stringify([...this.remote]);
    try {
      do {
        this.again = false;
        await this.run(tree);
        tree = this.iterm.tree;
      } while (this.again);
    } finally {
      this.running = false;
    }
    return JSON.stringify([...this.remote]) !== before;
  }

  private async run(tree: Tree): Promise<void> {
    const remote = new Map<string, string>();
    const tabLabel = new Map<string, string>();
    const livePids = new Set<number>();
    for (const tab of tree.tabs) for (const s of tab.sessions) {
      if (s.job !== "ssh") continue;
      let pid: number;
      try { pid = Number((await this.iterm.sessionVars(s.id, ["jobPid"]))[0]); } catch {
        // One failed read is no reason to drop a label (that would flicker the title).
        const keep = this.remote.get(s.id);
        if (keep) { remote.set(s.id, keep); if (!tabLabel.has(tab.id)) tabLabel.set(tab.id, keep); }
        continue;
      }
      if (!Number.isInteger(pid) || pid <= 1) continue;
      livePids.add(pid);
      if (!this.byPid.has(pid)) {
        const argv = await this.argvOf(pid);
        this.byPid.set(pid, argv && /(^|\/)ssh$/.test(argv[0]) ? remoteLabel(sshDestination(argv), this.hosts) : null);
      }
      const l = this.byPid.get(pid);
      if (l) { remote.set(s.id, l); if (!tabLabel.has(tab.id)) tabLabel.set(tab.id, l); }
    }
    for (const pid of this.byPid.keys()) if (!livePids.has(pid)) this.byPid.delete(pid);
    this.remote = remote;
    // Labels off: set nothing new, but still restore every title labeled earlier.
    if (!this.setTitles) tabLabel.clear();
    // iTerm2 not connected yet (empty tree): no tab counts as gone.
    const treeKnown = tree.tabs.length > 0;

    // Label new remote tabs. The entry is saved before the title is set, so a crash in between
    // still restores it next time.
    for (const [tabId, label] of tabLabel) {
      if (this.saved.has(tabId)) continue;
      const tab = tree.tabs.find((t) => t.id === tabId);
      const prev = await this.tabVar(tabId, "titleOverrideFormat");
      if (prev === null) continue;
      const prefix = `${label.toUpperCase()} · `;
      if (prev.startsWith(prefix)) continue;
      const ours = prefix + literalTitle(cleanLabel(tab?.title ?? "", 100));
      this.saved.set(tabId, { label, ours, prev });
      this.persist();
      try {
        await this.iterm.invoke(`iterm2.set_title(title: ${istr(ours)})`, { method: { receiver: tabId } });
      } catch (e) {
        this.saved.delete(tabId);
        this.persist();
        log.warn("ssh label: set title failed", { tabId, err: String((e as Error).message).slice(0, 120) });
      }
    }
    // Restore tabs that are no longer remote (or gone). One attempt each, never a retry loop.
    for (const [tabId, sv] of [...this.saved]) {
      if (tabLabel.has(tabId)) continue;
      const exists = tree.tabs.some((t) => t.id === tabId);
      if (!exists && !treeKnown) continue;
      this.saved.delete(tabId);
      this.persist();
      if (!exists) continue;
      const cur = await this.tabVar(tabId, "titleOverrideFormat");
      if (cur !== sv.ours) continue; // Lukáš renamed it meanwhile: his title stays
      try {
        await this.iterm.invoke(`iterm2.set_title(title: ${istr(sv.prev)})`, { method: { receiver: tabId } });
      } catch (e) {
        log.warn("ssh label: restoring the title failed, left as is", { tabId, err: String((e as Error).message).slice(0, 120) });
      }
    }
  }

  private persist(): void {
    try { writeSecretFile(this.file, JSON.stringify(Object.fromEntries(this.saved))); } catch (e) {
      log.warn("ssh label: state not saved", { err: String((e as Error).message).slice(0, 120) });
    }
  }

  private async tabVar(tabId: string, name: string): Promise<string | null> {
    try {
      const r = await this.iterm.call("variable_request", { tab_id: tabId, get: [name] });
      const v = JSON.parse(String(r.values?.[0] ?? "null"));
      return typeof v === "string" ? v : "";
    } catch {
      return null;
    }
  }
}
