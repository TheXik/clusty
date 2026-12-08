// `clusty away [--lid] [--for 2h]`, `clusty away off`, `clusty away status`: keeps the computer
// awake while you are away, so the phone can still reach your agents.
//
// Every platform uses the same shape: a keeper process that runs only while ~/.pajama/away.json
// exists (and until the deadline, if any). `away off` deletes the file and every keeper ends within
// 5 s, restoring whatever it changed. Nothing is left on if clusty crashes, except the macOS lid
// setting after a reboot, which `away off` and `clusty doctor` catch.
//
//   macOS   caffeinate -i -s around the keeper. --lid: `pmset -a disablesleep 1` in a root
//           watchdog (sudo, or the admin dialog when there is no terminal) that sets it back to 0
//           when the keeper ends. Left alone when SleepDisabled is already 1.
//   Linux   systemd-inhibit --mode=block on idle:sleep, plus handle-lid-switch with --lid.
//   WSL2    powershell.exe on the Windows side: SetThreadExecutionState, and with --lid the lid
//           action of the current power plan set to "do nothing", restored in a finally block.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pajamaHome } from "./config.ts";
import { sq } from "./pty/shims.ts";

export type AwayPlatform = "mac" | "linux" | "wsl" | "other";

export interface AwayState {
  v: 1;
  platform: AwayPlatform;
  since: number;
  /** ms epoch, null = until `away off`. */
  until: number | null;
  lid: boolean;
  /** macOS only: this run set SleepDisabled to 1 and must set it back. */
  changedLid: boolean;
  /** Keepers clusty can see (caffeinate, systemd-inhibit, the powershell.exe proxy). */
  pids: number[];
}

const MAX_MS = 7 * 24 * 3600_000;

export function statePath(home = pajamaHome()): string { return path.join(home, "away.json"); }
function errPath(home = pajamaHome()): string { return path.join(home, "away.err"); }

/** "90m", "2h", "1h30m", "1d" or bare minutes ("45"). Throws on anything else or over 7 days. */
export function parseDuration(s: string): number {
  const t = s.trim().toLowerCase();
  let ms = 0;
  if (/^\d+$/.test(t)) ms = Number(t) * 60_000;
  else {
    const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/.exec(t);
    if (!m || !t) throw new Error(`--for takes a duration like 90m, 2h or 1h30m, not "${s}"`);
    ms = (Number(m[1] ?? 0) * 24 * 60 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 60_000;
  }
  if (!(ms > 0)) throw new Error("--for must be longer than 0");
  if (ms > MAX_MS) throw new Error("--for is at most 7 days");
  return ms;
}

export function detectPlatform(platform = process.platform, procVersion?: string): AwayPlatform {
  if (platform === "darwin") return "mac";
  if (platform !== "linux") return "other";
  let v = procVersion;
  if (v === undefined) { try { v = fs.readFileSync("/proc/version", "utf8"); } catch { v = ""; } }
  return /microsoft/i.test(v) ? "wsl" : "linux";
}

/** POSIX loop: runs while the state file exists and the deadline (if any) has not passed. */
export function keepLoop(file: string, until: number | null): string {
  const deadline = until ? ` && [ "$(date +%s)" -lt ${Math.floor(until / 1000)} ]` : "";
  return `while [ -e ${sq(file)} ]${deadline}; do sleep 5; done`;
}

/** The root watchdog for macOS --lid: sets SleepDisabled, keeps it while the loop runs, then restores it. */
export function macLidScript(file: string, until: number | null): string {
  return [
    "restore() { /usr/bin/pmset -a disablesleep 0; }",
    "trap 'restore; exit 0' TERM HUP INT",
    "/usr/bin/pmset -a disablesleep 1 || exit 1",
    keepLoop(file, until),
    "restore",
  ].join("; ");
}

/** AppleScript that runs `script` as root in the background through the admin password dialog. */
export function macAdminAppleScript(script: string, background: boolean): string {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const run = background ? `"/usr/bin/nohup /bin/sh -c " & quoted form of "${esc(script)}" & " >/dev/null 2>&1 &"` : `"/bin/sh -c " & quoted form of "${esc(script)}"`;
  return `do shell script ${run} with administrator privileges with prompt "Clusty away mode keeps your Mac awake with the lid closed."`;
}

/** The Windows side for WSL2: stays up while the keep file is reachable, restores the lid action in finally. */
export function wslPowerShell(winKeep: string, until: number | null, lid: boolean): string {
  const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -Name P -Namespace ClustyAway -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'`,
    `$keep = ${lit(winKeep)}`,
    `$until = ${until ? Math.floor(until / 1000) : 0}`,
    `$lid = $${lid ? "true" : "false"}`,
    "$old = $null",
    "try {",
    "  if ($lid) {",
    // The two current indexes are the last two 0x........ values, whatever the Windows language.
    "    $q = (powercfg /q SCHEME_CURRENT SUB_BUTTONS LIDACTION) -join ' '",
    "    $hex = [regex]::Matches($q, '0x[0-9a-fA-F]{8}') | ForEach-Object { $_.Value }",
    "    if ($hex.Count -lt 2) { throw 'cannot read the lid action of the current power plan' }",
    "    $old = @([Convert]::ToInt32($hex[-2], 16), [Convert]::ToInt32($hex[-1], 16))",
    "    powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0; if ($LASTEXITCODE) { throw 'powercfg refused the lid action' }",
    "    powercfg /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0",
    "    powercfg /setactive SCHEME_CURRENT",
    "  }",
    "  while ((Test-Path -LiteralPath $keep) -and ($until -eq 0 -or [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() -lt $until)) {",
    "    [ClustyAway.P]::SetThreadExecutionState([uint32]2147483649) | Out-Null",
    "    Start-Sleep -Seconds 5",
    "  }",
    "} finally {",
    "  if ($old) {",
    "    powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION $old[0]",
    "    powercfg /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION $old[1]",
    "    powercfg /setactive SCHEME_CURRENT",
    "  }",
    "}",
  ].join("\n");
}

export function readState(home = pajamaHome()): AwayState | null {
  try {
    const s = JSON.parse(fs.readFileSync(statePath(home), "utf8")) as AwayState;
    return s && s.v === 1 ? s : null;
  } catch { return null; }
}

function writeState(s: AwayState, home = pajamaHome()): void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${statePath(home)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, statePath(home));
}

function pidAlive(pid: number): boolean {
  if (!(pid > 1)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export function macSleepDisabled(): boolean | null {
  const r = spawnSync("/usr/bin/pmset", ["-g"], { encoding: "utf8", timeout: 5000 });
  if (r.status !== 0) return null;
  const m = /SleepDisabled\s+(\d)/.exec(r.stdout);
  return m ? m[1] === "1" : false;
}

export type AwayHealth = "off" | "on" | "ended" | "stale";

/** on: a keeper runs. ended: the deadline passed. stale: the state is there but nothing keeps it. */
export function awayHealth(s: AwayState | null, now = Date.now()): AwayHealth {
  if (!s) return "off";
  if (s.until && now >= s.until) return "ended";
  return s.pids.some(pidAlive) ? "on" : "stale";
}

function spawnKeeper(file: string, args: string[], home: string): number {
  const err = fs.openSync(errPath(home), "w", 0o600);
  const c = spawn(file, args, { detached: true, stdio: ["ignore", "ignore", err] });
  fs.closeSync(err);
  c.on("error", () => {});
  c.unref();
  if (!c.pid) throw new Error(`could not start ${path.basename(file)}`);
  return c.pid;
}

/**
 * systemd-inhibit's usual refusals as sentences for people, null for anything else (shown as is).
 * Over ssh logind asks polkit, which wants an admin password nobody can type into a background
 * keeper. In a container, or a WSL without systemd, there is no system bus at all.
 */
export function linuxInhibitRefusal(why: string): string | null {
  if (/interactive authentication|access denied|not authorized|permission denied/i.test(why)) {
    return "Linux wants an admin password before this login may keep the computer awake, which is usual over ssh. Run `clusty away` in a terminal on the computer's own desktop instead.";
  }
  if (/\bbus\b/i.test(why)) {
    return "systemd's login manager is not reachable here (no system bus, as in a container or a WSL without systemd), so nothing can keep this computer awake.";
  }
  return null;
}

async function settle(pid: number, ms = 1500, explain: (why: string) => string | null = () => null): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
  if (!pidAlive(pid)) {
    let why = "";
    try { why = fs.readFileSync(errPath(), "utf8").trim().slice(-400); } catch { /* none */ }
    throw new Error(explain(why) ?? `the keeper stopped right away${why ? `: ${why}` : ""}`);
  }
}

function onPath(cmd: string): boolean {
  return spawnSync("/bin/sh", ["-c", `command -v ${sq(cmd)}`], { stdio: "ignore" }).status === 0;
}

function fmtTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** Asks for the admin password (terminal: sudo, else the macOS dialog) and runs `script` as root in the background. */
function macRunAsRoot(script: string, background: boolean): void {
  // nohup: a backgrounded watchdog must outlive the terminal (a HUP ignored on entry cannot be trapped).
  const cmd = background ? ["-b", "/usr/bin/nohup", "/bin/sh", "-c", script] : ["/bin/sh", "-c", script];
  const r = process.stdin.isTTY
    ? spawnSync("/usr/bin/sudo", ["-p", "Password for away mode (pmset disablesleep, set back when away ends): ", ...cmd], { stdio: ["inherit", "ignore", "inherit"] })
    : spawnSync("/usr/bin/osascript", ["-e", macAdminAppleScript(script, background)], { stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" });
  if (r.status !== 0) throw new Error("admin rights were not given, nothing changed");
}

async function start(lid: boolean, forMs: number | null): Promise<number> {
  const platform = detectPlatform();
  const home = pajamaHome();
  if (platform === "other") throw new Error("away mode runs on macOS, Linux and WSL2");
  if (readState()) await stop(true);
  const now = Date.now();
  const until = forMs ? now + forMs : null;
  const file = statePath(home);
  const state: AwayState = { v: 1, platform, since: now, until, lid, changedLid: false, pids: [] };
  // The keepers run while this file exists, so it is written first.
  writeState(state, home);
  try {
    if (platform === "mac") {
      if (lid) {
        const before = macSleepDisabled();
        if (before === false) {
          macRunAsRoot(macLidScript(file, until), true);
          state.changedLid = true;
          writeState(state, home);
          let ok = false;
          for (let i = 0; i < 20 && !ok; i++) { await new Promise((r) => setTimeout(r, 250)); ok = macSleepDisabled() === true; }
          if (!ok) throw new Error("pmset did not turn off sleep");
        }
      }
      state.pids.push(spawnKeeper("/usr/bin/caffeinate", ["-i", "-s", "/bin/sh", "-c", keepLoop(file, until)], home));
      writeState(state, home);
      await settle(state.pids[0], 500);
    } else if (platform === "linux") {
      if (!onPath("systemd-inhibit")) throw new Error("systemd-inhibit is missing (it comes with systemd)");
      const what = lid ? "idle:sleep:handle-lid-switch" : "idle:sleep";
      state.pids.push(spawnKeeper("systemd-inhibit", [`--what=${what}`, "--who=Clusty", "--why=Away mode: keeps this computer reachable from the phone", "--mode=block", "/bin/sh", "-c", keepLoop(file, until)], home));
      writeState(state, home);
      await settle(state.pids[0], 1500, linuxInhibitRefusal);
    } else {
      if (!onPath("powershell.exe") || !onPath("wslpath")) throw new Error("powershell.exe or wslpath is not reachable from WSL (Windows interop is off)");
      const win = spawnSync("wslpath", ["-w", file], { encoding: "utf8" }).stdout.trim();
      if (!win) throw new Error("wslpath could not map the state file to a Windows path");
      const encoded = Buffer.from(wslPowerShell(win, until, lid), "utf16le").toString("base64");
      state.pids.push(spawnKeeper("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], home));
      writeState(state, home);
      await settle(state.pids[0], 3000);
    }
  } catch (e) {
    await stop(true);
    throw e;
  }
  const end = until ? `until ${fmtTime(until)}` : "until `clusty away off`";
  console.log(`Away mode on ${end}. The computer stays awake${lid ? " with the lid closed" : ""}, the screen may turn off.`);
  if (!lid) console.log("Closing the lid still sleeps it. Use `clusty away --lid` to keep it awake with the lid closed.");
  if (lid) console.log("Lid closed and awake means heat and battery drain: keep it plugged in and out of a bag.");
  if (lid && platform === "mac" && !state.changedLid) console.log("SleepDisabled was already 1 on this Mac, away mode leaves it as it is.");
  if (platform === "mac" && !lid) console.log("On battery macOS may still sleep after a while, plug in for long runs.");
  return 0;
}

async function stop(quiet = false): Promise<number> {
  const s = readState();
  if (!s) { if (!quiet) console.log("Away mode is off."); return 0; }
  fs.rmSync(statePath(), { force: true });
  // The caffeinate and systemd-inhibit keepers can go right away. The Windows keeper restores the
  // lid action in its finally block, so it ends on its own when it sees the file is gone.
  if (s.platform !== "wsl") for (const pid of s.pids) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
  if (s.platform === "mac" && s.changedLid) {
    let restored = false;
    for (let i = 0; i < 32 && !restored; i++) { restored = macSleepDisabled() === false; if (!restored) await new Promise((r) => setTimeout(r, 250)); }
    if (!restored) {
      // The root watchdog is gone (a restart, a kill): set it back by hand.
      try { macRunAsRoot("/usr/bin/pmset -a disablesleep 0", false); } catch { /* reported below */ }
      await new Promise((r) => setTimeout(r, 500));
      if (macSleepDisabled() !== false) {
        console.error("Sleep is still disabled. Run: sudo pmset -a disablesleep 0");
        return 1;
      }
    }
  }
  if (!quiet) console.log(s.platform === "wsl" ? "Away mode off. Windows gets its sleep and lid settings back within 5 seconds." : "Away mode off. The computer sleeps normally again.");
  return 0;
}

function status(): number {
  const s = readState();
  const h = awayHealth(s);
  if (!s || h === "off") { console.log("Away mode is off."); return 0; }
  const parts = [`since ${fmtTime(s.since)}`, s.until ? `until ${fmtTime(s.until)}` : "until `clusty away off`", s.lid ? "lid closed ok" : "lid closed sleeps"];
  if (h === "on") console.log(`Away mode is on (${parts.join(", ")}).`);
  else if (h === "ended") console.log(`Away mode ended at ${fmtTime(s.until!)}. \`clusty away off\` clears it.`);
  else console.log("Away mode is stale: nothing keeps the computer awake any more (a restart?). Run `clusty away off`.");
  if (s.platform === "mac" && s.changedLid && h !== "on" && macSleepDisabled()) console.log("Sleep is still disabled from that run, `clusty away off` sets it back.");
  return 0;
}

export async function awayCmd(args: string[]): Promise<number> {
  const sub = args[0];
  if (sub === "off" || sub === "stop") return stop();
  if (sub === "status") return status();
  let lid = false;
  let forMs: number | null = null;
  for (let i = sub === "on" ? 1 : 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--lid") lid = true;
    else if (a === "--for") forMs = parseDuration(String(args[++i] ?? ""));
    else if (a.startsWith("--for=")) forMs = parseDuration(a.slice(6));
    else throw new Error(`unknown argument ${a}. usage: clusty away [--lid] [--for 2h] | off | status`);
  }
  return start(lid, forMs);
}
