// Lists TCP LISTEN sockets on loopback/wildcard via lsof.
import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";

/** `terminal`: the listener runs inside an iTerm2 session's process tree. Only those open without `force`. */
export interface PortInfo {
  port: number; pid: number; process: string; cwd: string | null; title?: string; terminal: boolean;
  /** Loopback address the preview proxy dials: "127.0.0.1" if an IPv4 or wildcard listener exists, else "::1". */
  dialHost: string;
  /** Every (address, pid) listening on this port. `terminal` is true only if ALL of them are terminal processes. */
  listeners: { host: string; pid: number }[];
}

interface RawPort { port: number; pid: number; process: string; listeners: { host: string; pid: number }[] }

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (_err, stdout) => resolve(String(stdout ?? "")));
  });
}

const LINUX = process.platform === "linux";
const isLocal = (host: string) => host === "*" || host === "127.0.0.1" || host === "[::1]" || host === "localhost" || host === "[::]" || host === "0.0.0.0";

/**
 * Parses `ss -ltnpH` (Linux). Same shape as parseLsof: loopback and wildcard binds only, one entry
 * per port with every (host, pid). ss shows pids only for our own processes, which is all we need.
 */
export function parseSs(out: string): RawPort[] {
  const res = new Map<number, RawPort>();
  for (const line of out.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5 || f[0] !== "LISTEN") continue;
    const m = f[3].match(/^(.*):(\d+)$/);
    if (!m) continue;
    const host = m[1].replace(/%\w+$/, "");
    const port = Number(m[2]);
    if (!isLocal(host) || !port) continue;
    for (const u of line.matchAll(/\("([^"]*)",pid=(\d+),fd=\d+\)/g)) {
      const pid = Number(u[2]);
      const e = res.get(port) ?? { port, pid, process: u[1], listeners: [] };
      if (!e.listeners.some((l) => l.host === host && l.pid === pid)) e.listeners.push({ host, pid });
      res.set(port, e);
    }
  }
  return [...res.values()].sort((a, b) => a.port - b.port);
}

async function listening(port?: number): Promise<RawPort[]> {
  if (LINUX) return parseSs(await run("/usr/bin/ss", ["-ltnpH", ...(port ? ["sport", "=", `:${port}`] : [])]));
  return parseLsof(await run("/usr/sbin/lsof", ["-nP", port ? `-iTCP:${port}` : "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]));
}

/** Parses `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output. Only loopback and wildcard binds are kept. */
export function parseLsof(out: string): RawPort[] {
  const res = new Map<number, RawPort>();
  let pid = 0;
  let cmd = "";
  for (const line of out.split("\n")) {
    const tag = line[0];
    const v = line.slice(1);
    if (tag === "p") pid = Number(v);
    else if (tag === "c") cmd = v;
    else if (tag === "n") {
      const m = v.match(/^(.*):(\d+)$/);
      if (!m) continue;
      const host = m[1];
      const port = Number(m[2]);
      const local = host === "*" || host === "127.0.0.1" || host === "[::1]" || host === "localhost" || host === "[::]" || host === "0.0.0.0";
      if (!local || !port) continue;
      const e = res.get(port) ?? { port, pid, process: cmd, listeners: [] };
      if (!e.listeners.some((l) => l.host === host && l.pid === pid)) e.listeners.push({ host, pid });
      res.set(port, e);
    }
  }
  return [...res.values()].sort((a, b) => a.port - b.port);
}

async function cwdOf(pid: number): Promise<string | null> {
  if (LINUX) return readlink(`/proc/${pid}/cwd`).catch(() => null);
  const out = await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  const line = out.split("\n").find((l) => l.startsWith("n"));
  return line ? line.slice(1) : null;
}

export async function parentMap(): Promise<Map<number, number>> {
  const out = await run("/bin/ps", ["-axo", "pid=,ppid="]);
  const m = new Map<number, number>();
  for (const l of out.split("\n")) {
    const [a, b] = l.trim().split(/\s+/).map(Number);
    if (a) m.set(a, b);
  }
  return m;
}

/**
 * @param exclude ports owned by the bridge itself
 * @param sessionPids root pid of each iTerm2 session -> session title, to label ports with a tab
 */
export async function listPorts(exclude: Set<number>, sessionPids?: Map<number, string>): Promise<PortInfo[]> {
  const raw = await listening();
  const items = raw.filter((p) => !exclude.has(p.port) && p.pid !== process.pid);
  const parents = sessionPids?.size ? await parentMap() : null;
  return Promise.all(items.map(async (p) => {
    const v4 = p.listeners.some((l) => l.host !== "[::1]");
    const info: PortInfo = { ...p, cwd: await cwdOf(p.pid), terminal: false, dialHost: v4 ? "127.0.0.1" : "::1" };
    if (parents && sessionPids) {
      const titles = p.listeners.map((l) => sessionAncestor(l.pid, parents, sessionPids));
      if (titles.every((t) => t !== undefined)) { info.terminal = true; if (titles[0]) info.title = titles[0]; }
    }
    return info;
  }));
}

/** Walks up the parent chain (max 30 hops) to an iTerm2 session root pid. Returns its title, or undefined. */
export function sessionAncestor(pid: number, parents: Map<number, number>, sessionPids: Map<number, string>): string | undefined {
  let cur: number | undefined = pid;
  for (let i = 0; cur && cur > 1 && i < 30; i++) {
    if (sessionPids.has(cur)) return sessionPids.get(cur);
    cur = parents.get(cur);
  }
  return undefined;
}

/** Pids of every loopback/wildcard listener on one port, sorted (one cheap lsof call). */
export async function listenerPids(port: number): Promise<number[]> {
  const raw = await listening(port);
  const hit = raw.find((p) => p.port === port);
  return hit ? [...new Set(hit.listeners.map((l) => l.pid))].sort((a, b) => a - b) : [];
}
