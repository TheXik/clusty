// Live check of who is on the other end of a hook socket connection (ROUND7 security review 3).
// The line a hook sends is a claim. The bridge believes nothing in it about processes: it asks the
// kernel (through lsof on macOS, /proc and ss on Linux) which process holds the peer end of THIS
// connection, then checks that this process runs the installed, hash-pinned claude-hook.mjs with
// exactly the installed socket argument, and reads its parent pid itself. The hook keeps the
// connection open until the bridge acks, so the peer is alive while it is checked.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { readdir, readlink } from "node:fs/promises";

export type Exec = (file: string, args: string[]) => Promise<string>;

const run: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: 600, maxBuffer: 256 * 1024 }, (_e, stdout) => resolve(String(stdout ?? "")));
  });

export interface PeerOptions {
  /** The installed hook copy settings.json points at. */
  script: string;
  /** The socket path the hook is given as its argument. */
  socket: string;
  /** sha256 hex the installed copy must have (the bridge's own bundled hook). */
  sha256: string;
  exec?: Exec;
  platform?: NodeJS.Platform;
  selfPid?: number;
}

export interface Peer { pid: number; ppid: number }

export function sha256File(file: string): string | null {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

/** macOS: the claimed pid holds a unix socket whose peer address is the device address of our fd. */
export async function darwinHoldsPeer(exec: Exec, selfPid: number, fd: number, pid: number): Promise<boolean> {
  const mine = await exec("/usr/sbin/lsof", ["-n", "-P", "-a", "-p", String(selfPid), "-d", String(fd), "-U", "-F", "dn"]);
  const dev = /^d(0x[0-9a-f]+)$/m.exec(mine)?.[1];
  if (!dev) return false;
  const theirs = await exec("/usr/sbin/lsof", ["-n", "-P", "-a", "-p", String(pid), "-U", "-F", "fn"]);
  return theirs.split("\n").some((l) => l === `n->${dev}`);
}

/** Linux: the peer inode of our socket (from ss) is one of the claimed pid's open fds. */
export async function linuxHoldsPeer(exec: Exec, fd: number, pid: number): Promise<boolean> {
  const link = await readlink(`/proc/self/fd/${fd}`).catch(() => "");
  const ino = /^socket:\[(\d+)\]$/.exec(link)?.[1];
  if (!ino) return false;
  const ss = await exec("ss", ["-x", "-n", "-H"]);
  let peer: string | null = null;
  for (const line of ss.split("\n")) {
    const f = line.trim().split(/\s+/);
    // u_str ESTAB 0 0 <path> <inode> * <peer inode>
    const i = f.indexOf(ino);
    if (i >= 4 && /^\d+$/.test(f[i + 2] ?? "")) { peer = f[i + 2]!; break; }
  }
  if (!peer) return false;
  const fds = await readdir(`/proc/${pid}/fd`).catch(() => [] as string[]);
  for (const f of fds) if ((await readlink(`/proc/${pid}/fd/${f}`).catch(() => "")) === `socket:[${peer}]`) return true;
  return false;
}

/** fd 0 of the process is a unix socket. */
export async function stdinIsUnixSocket(exec: Exec, pid: number, linux: boolean): Promise<boolean> {
  if (linux) return /^socket:\[\d+\]$/.test(await readlink(`/proc/${pid}/fd/0`).catch(() => ""));
  const out = await exec("/usr/sbin/lsof", ["-n", "-P", "-a", "-p", String(pid), "-d", "0", "-F", "t"]);
  return out.split("\n").includes("tunix");
}

/**
 * The verified peer of a connection, or null. Fails closed on any missing tool or odd output.
 * Checks: the claimed pid holds the peer end of this connection, its argv is exactly
 * [<abs node>, <installed script>, <socket>], the installed script's sha256 is the pinned one, and
 * it runs as this user. The parent pid comes from ps, never from the hook.
 */
export async function verifyPeer(fd: number, claimedPid: number, o: PeerOptions): Promise<Peer | null> {
  // Claude Code writes the hook JSON into a unix socketpair on stdin (verified with Claude Code
  // 2.1.329). A Bash tool child has /dev/null there, a shell pipe or file gives a pipe or a
  // regular file. A heuristic against `exec node <hook>` from a Bash tool in the same pane.
  return checkPeer(fd, claimedPid, o, [o.script, o.socket], (t) => t === "unix");
}

/**
 * The same check for the Codex and agy hook (agent-hook.mjs, ROUND8 B): argv exactly
 * [<abs node>, <installed agent hook>, <socket>, <provider>]. Both CLIs hand the hook JSON over a
 * kernel pipe (Codex tokio, agy Go exec) and close their end once written, so stdin must be a
 * pipe or a socket: /dev/null, a tty or a regular file (a redirect or a here-doc from a tool
 * shell) are refused. Still a heuristic, like Claude's: the parent check (the pane's verified CLI)
 * is what ties an event to a pane.
 */
export async function verifyAgentPeer(fd: number, claimedPid: number, provider: string, o: PeerOptions): Promise<Peer | null> {
  if (!/^(codex|agy|gemini|opencode|aider)$/.test(provider)) return null;
  // Aider runs its notification command with `</dev/null` (pty/run.ts writes it so), there is no
  // hook JSON: stdin must be that character device, never a pipe a tool shell could fill. The
  // Gemini CLI and the OpenCode plugin pipe the JSON in like Codex.
  const stdinOk = provider === "aider" ? (t: string) => t === "CHR" || t === "chr" : (t: string) => t === "unix" || t === "PIPE" || t === "pipe";
  return checkPeer(fd, claimedPid, o, [o.script, o.socket, provider], stdinOk);
}

async function checkPeer(fd: number, claimedPid: number, o: PeerOptions, rest: string[], stdinOk: (type: string) => boolean): Promise<Peer | null> {
  if (!Number.isInteger(fd) || fd < 0 || !Number.isInteger(claimedPid) || claimedPid <= 1) return null;
  const exec = o.exec ?? run;
  const linux = (o.platform ?? process.platform) === "linux";
  try {
    // Everything at once: the hook waits for the ack inside its 800 ms deadline, so the peer must
    // still be alive when it is checked. macOS: one lsof of our fd, one of the peer (holder and
    // stdin type together), one ps.
    const psP = exec("/bin/ps", ["-o", "uid=,ppid=,args=", "-p", String(claimedPid)]);
    let holds: boolean;
    let stdinType: string;
    if (linux) {
      const [h, link] = await Promise.all([linuxHoldsPeer(exec, fd, claimedPid), readlink(`/proc/${claimedPid}/fd/0`).catch(() => "")]);
      holds = h;
      stdinType = /^socket:\[\d+\]$/.test(link) ? "unix" : /^pipe:\[\d+\]$/.test(link) ? "pipe" : link === "/dev/null" ? "CHR" : "other";
    } else {
      const [mine, theirs] = await Promise.all([
        exec("/usr/sbin/lsof", ["-n", "-P", "-a", "-p", String(o.selfPid ?? process.pid), "-d", String(fd), "-U", "-F", "dn"]),
        exec("/usr/sbin/lsof", ["-n", "-P", "-a", "-p", String(claimedPid), "-d", "0-64", "-F", "ftn"]),
      ]);
      const dev = /^d(0x[0-9a-f]+)$/m.exec(mine)?.[1];
      const fds = lsofFds(theirs);
      holds = !!dev && fds.some((f) => f.n === `->${dev}`);
      stdinType = fds.find((f) => f.f === "0")?.t ?? "none";
    }
    if (!holds || !stdinOk(stdinType)) return null;
    const m = /^(\d+)\s+(\d+)\s+(.+)$/.exec((await psP).trim());
    if (!m) return null;
    if (process.getuid && Number(m[1]) !== process.getuid()) return null;
    const argv = m[3]!.split(" ");
    // argv[0] is node, or the compiled clusty binary (it runs the installed hook copy like node does).
    const runner = argv[0]!.startsWith("/") && (/\/(node[0-9.]*|clusty)$/.test(argv[0]!) || argv[0] === process.execPath);
    if (argv.length !== rest.length + 1 || !runner || rest.some((w, i) => argv[i + 1] !== w)) return null;
    if (sha256File(o.script) !== o.sha256) return null;
    const ppid = Number(m[2]);
    return Number.isInteger(ppid) && ppid > 1 ? { pid: claimedPid, ppid } : null;
  } catch {
    return null;
  }
}

/** lsof -F f, t and n fields, one record per fd. */
export function lsofFds(out: string): Array<{ f: string; t?: string; n?: string }> {
  const fds: Array<{ f: string; t?: string; n?: string }> = [];
  for (const line of out.split("\n")) {
    if (line.startsWith("f")) fds.push({ f: line.slice(1) });
    else if (line.startsWith("t") && fds.length) fds[fds.length - 1]!.t = line.slice(1);
    else if (line.startsWith("n") && fds.length) fds[fds.length - 1]!.n = line.slice(1);
  }
  return fds;
}
