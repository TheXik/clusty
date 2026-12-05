// Kernel facts about one process, for "Start Claude": parent pid, uid and cwd. iTerm2's `path`
// variable is not used for trust, since any program in the tab can set it with an escape code.
import { execFile } from "node:child_process";
import { readlink } from "node:fs/promises";

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 3000, maxBuffer: 64 * 1024 }, (_err, stdout) => resolve(String(stdout ?? "")));
  });
}

export interface ProcInfo {
  ppid: number;
  uid: number;
  cwd: string | null;
  /** Kernel truth for "this process is the idle one in front": it leads the tty's foreground process group. */
  foreground: boolean;
  /** Linux: the running executable (/proc/<pid>/exe), which argv[0] tricks (`exec -a zsh`) cannot change. */
  exe?: string | null;
}

export async function procInfo(pid: number): Promise<ProcInfo | null> {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const linux = process.platform === "linux";
  const [ps, lsof] = await Promise.all([
    run("/bin/ps", ["-o", "ppid=,uid=,pgid=,tpgid=", "-p", String(pid)]),
    // Linux: /proc is the kernel's own answer, and lsof is often not installed.
    linux ? readlink(`/proc/${pid}/cwd`).then((p) => `n${p}`, () => "") : run("/usr/sbin/lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]),
  ]);
  const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s*$/.exec(ps.trim());
  if (!m) return null;
  const line = lsof.split("\n").find((l) => l.startsWith("n/"));
  const pgid = Number(m[3]);
  const exe = linux ? await readlink(`/proc/${pid}/exe`).catch(() => null) : undefined;
  return { ppid: Number(m[1]), uid: Number(m[2]), cwd: line ? line.slice(1) : null, foreground: pgid === pid && Number(m[4]) === pgid, ...(linux ? { exe } : {}) };
}
