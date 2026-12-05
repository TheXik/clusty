// Who is on the other end of takeover.sock (security review 2026-11-20, finding 1a). The bridge
// never trusts a peer's own claim to be the extension: it resolves the peer's pid from the kernel
// (lsof: the client socket names the server socket's address), then requires
// - the pinned node binary running the INSTALLED native-host.mjs whose sha256 matches install.json,
// - a parent process that is Google Chrome (path plus code signature by Google's team), or a test
//   build named in PAJAMA_TAKEOVER_TEST_CHROME (logged as a warning at start).
// Every call is a fixed binary with an argv array, no shell.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import type net from "node:net";

export const GOOGLE_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** Google LLC's Developer ID team and Chrome's bundle id. */
export const GOOGLE_CHROME_REQUIREMENT = 'anchor apple generic and identifier "com.google.Chrome" and certificate leaf[subject.OU] = "EQHXZ8M8AV"';

export interface ChromeIdentity { exe: string; requirement: string | null }
export interface HostPolicy {
  /** The installed native-host.mjs (absolute) and its pinned sha256 hex. */
  hostPath: string;
  hostSha256: string;
  /** The node binary the launcher pins. */
  node: string;
  /** PAJAMA_HOME as the launcher sets it, the only variable the host may have. */
  home: string;
  /** chrome-extension://<id>/, the one argument Chrome passes. */
  origin: string;
  /** The launcher and the Chrome host manifest, both pinned by sha256 at install. */
  launcherPath: string;
  launcherSha256: string;
  manifestPath: string;
  manifestSha256: string;
  chromes: ChromeIdentity[];
}

/** The exact argv the launcher execs (env -i, no inspector on SIGUSR1). */
export function hostArgv(p: Pick<HostPolicy, "node" | "hostPath" | "origin">): string[] {
  return [p.node, "--disable-sigusr1", "--disable-warning=ExperimentalWarning", p.hostPath, p.origin];
}

function run(bin: string, args: string[], timeout = 8000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? "") }));
  });
}

const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return p; } };

/**
 * The pid of the process holding the client end of an accepted unix socket, or null. Exactly one
 * process may hold it (a socket shared by a fork is refused).
 */
export async function peerPid(sock: net.Socket): Promise<number | null> {
  const fd = (sock as unknown as { _handle?: { fd?: number } })._handle?.fd;
  if (typeof fd !== "number" || fd < 0) return null;
  const mine = await run("/usr/sbin/lsof", ["-a", "-p", String(process.pid), "-d", String(fd), "-U", "-F", "d"]);
  const addr = mine.out.match(/^d(0x[0-9a-f]+)$/m)?.[1];
  if (!addr) return null;
  const all = await run("/usr/sbin/lsof", ["-U", "-F", "pn"]);
  const pids = new Set<number>();
  let pid = 0;
  for (const line of all.out.split("\n")) {
    if (line[0] === "p") pid = Number(line.slice(1));
    else if (line === `n->${addr}` && pid !== process.pid) pids.add(pid);
  }
  return pids.size === 1 ? [...pids][0] : null;
}

/** The executable of a pid: the first `txt` entry lsof reports (kernel side, not argv). */
export async function exePath(pid: number): Promise<string | null> {
  const r = await run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "txt", "-F", "n"]);
  const n = r.out.split("\n").find((l) => l.startsWith("n"));
  return n ? n.slice(1) : null;
}

async function psField(pid: number, field: "ppid" | "args"): Promise<string | null> {
  const r = await run("/bin/ps", ["-o", `${field}=`, "-p", String(pid)]);
  return r.ok ? r.out.trim() : null;
}

/** The command line followed by the environment (`ps eww`, own processes only). */
async function psEnv(pid: number): Promise<string | null> {
  const r = await run("/bin/ps", ["eww", "-o", "command=", "-p", String(pid)]);
  return r.ok ? r.out.replace(/\n$/, "") : null;
}

export function sha256File(file: string): string | null {
  try { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return null; }
}

/** The .app bundle around a Mach-O path (codesign checks the bundle). */
function bundleOf(exe: string): string {
  const i = exe.indexOf(".app/Contents/MacOS/");
  return i > 0 ? exe.slice(0, i + 4) : exe;
}

const signCache = new Map<string, boolean>();
async function signedBy(exe: string, requirement: string): Promise<boolean> {
  let key: string;
  try { const st = fs.statSync(exe); key = `${exe}|${st.ino}|${st.mtimeMs}|${requirement}`; } catch { return false; }
  const hit = signCache.get(key);
  if (hit !== undefined) return hit;
  const r = await run("/usr/bin/codesign", ["--verify", `-R=${requirement}`, bundleOf(exe)], 60_000);
  signCache.set(key, r.ok);
  return r.ok;
}

interface FdInfo { fd: string; type: string; addr: string; peer: string }

/** Open fds of a pid from lsof -F ftdn: fd, type, kernel address (d) and peer address (n->0x...). */
async function openFds(pid: number, which?: string): Promise<FdInfo[]> {
  const r = await run("/usr/sbin/lsof", ["-a", "-p", String(pid), ...(which ? ["-d", which] : []), "-F", "ftdn"]);
  const out: FdInfo[] = [];
  let cur: FdInfo | null = null;
  for (const line of r.out.split("\n")) {
    const v = line.slice(1);
    if (line[0] === "f") { cur = { fd: v, type: "", addr: "", peer: "" }; out.push(cur); }
    else if (!cur) continue;
    else if (line[0] === "t") cur.type = v;
    else if (line[0] === "d") cur.addr = v;
    else if (line[0] === "n") cur.peer = /^->0x[0-9a-f]+$/.test(v) ? v.slice(2) : "";
  }
  return out;
}

/**
 * The host's stdin and stdout must be anonymous pipes (or a socketpair) whose other ends the Chrome
 * parent itself holds: a fifo, a file or a tee in between means someone else reads or writes the
 * native messaging channel. Null when that holds, else the reason.
 */
export async function stdioFromParent(pid: number, ppid: number): Promise<string | null> {
  const [mine, parent] = await Promise.all([openFds(pid, "0,1"), openFds(ppid)]);
  const held = new Set(parent.map((f) => f.addr).filter(Boolean));
  for (const fd of ["0", "1"]) {
    const f = mine.find((x) => x.fd === fd);
    if (!f) return `peer fd ${fd} is closed`;
    if (f.type !== "PIPE" && f.type !== "unix") return `peer fd ${fd} is a ${f.type || "unknown"}, not a pipe from Chrome`;
    if (!f.peer || !held.has(f.peer)) return `peer fd ${fd} is not connected to the Chrome parent`;
  }
  return null;
}

/** Null when `pid` is the genuine native host started by Chrome, else the reason it is not. */
export async function checkHostProcess(pid: number, p: HostPolicy): Promise<string | null> {
  if (!p.hostSha256 || !p.hostPath || !p.launcherSha256 || !p.manifestSha256 || !p.origin || !p.home) return "takeover is not installed (pajama takeover install)";
  // ps joins argv with spaces: exact matching is only sound for paths without whitespace.
  if ([p.node, p.hostPath, p.home, p.origin].some((x) => /\s/.test(x))) return "installed paths contain whitespace, cannot check the argv exactly";
  const [args, envLine, exe, ppidText] = await Promise.all([psField(pid, "args"), psEnv(pid), exePath(pid), psField(pid, "ppid")]);
  if (!args || !envLine || !exe || !ppidText) return "peer process vanished";
  if (real(exe) !== real(p.node)) return "peer is not the pinned node";
  // Exactly the launcher's argv: no --require, --import, --inspect or any other flag.
  const argv = hostArgv(p).join(" ");
  if (args !== argv) return "peer argv is not exactly the launcher's";
  // Exactly the launcher's environment (env -i): no NODE_OPTIONS, no NODE_* or DYLD_* variable.
  if (!envLine.startsWith(`${argv} `) || envLine.slice(argv.length + 1).trim() !== `PAJAMA_HOME=${p.home}`) return "peer environment is not exactly PAJAMA_HOME";
  if (sha256File(p.hostPath) !== p.hostSha256) return "installed native host changed since install";
  if (sha256File(p.launcherPath) !== p.launcherSha256) return "launcher changed since install";
  if (sha256File(p.manifestPath) !== p.manifestSha256) return "Chrome host manifest changed since install";
  const ppid = Number(ppidText);
  if (!(ppid > 1)) return "peer has no parent";
  const parent = await exePath(ppid);
  if (!parent) return "parent process vanished";
  const want = p.chromes.find((c) => real(c.exe) === real(parent));
  if (!want) return "parent is not Chrome";
  const stdio = await stdioFromParent(pid, ppid);
  if (stdio) return `stdio check: ${stdio}`;
  if (want.requirement && !(await signedBy(parent, want.requirement))) return "parent Chrome fails its code signature check";
  return null;
}
