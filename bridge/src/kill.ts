// `pajama kill`: revoke every device, cancel any pairing, stop the running bridge.
// Every step runs even if an earlier one fails (a kill switch must not fail open).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths, writeSecretFile } from "./config.ts";
import { audit } from "./log.ts";
import { DeviceRegistry } from "./server/devices.ts";
import { clearPending, consumePairing } from "./server/pairing.ts";

export const LABEL = "com.lukashellesch.pajama";

export interface KillResult { revoked: number; stoppedPid: number | null; launchAgentRemoved: boolean; errors: string[] }

function startTime(pid: number): string {
  try { return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim(); } catch { return ""; }
}

/** `pajama serve` records its pid AND start time, so pid reuse can never point `kill` at another process. */
export function writePidFile(): void {
  writeSecretFile(paths.pid, JSON.stringify({ pid: process.pid, start: startTime(process.pid) }));
}

export function removePidFile(): void {
  try {
    if (JSON.parse(fs.readFileSync(paths.pid, "utf8")).pid === process.pid) fs.rmSync(paths.pid, { force: true });
  } catch { /* gone */ }
}

/** The pid from the pid file if that exact process (same pid, same start time) is still running. */
export function runningBridge(): number | null {
  try {
    const j = JSON.parse(fs.readFileSync(paths.pid, "utf8"));
    const pid = Number(j.pid);
    if (!(pid > 1) || pid === process.pid || typeof j.start !== "string" || !j.start) return null;
    return startTime(pid) === j.start ? pid : null;
  } catch {
    return null;
  }
}

export function killSwitch(opts: { stopProcess?: boolean; stopLaunchAgent?: boolean } = {}): KillResult {
  const errors: string[] = [];
  const step = (name: string, fn: () => void) => {
    try { fn(); } catch (e) { errors.push(`${name}: ${String((e as Error)?.message ?? e).slice(0, 200)}`); }
  };

  // 1. Revoke first: a running bridge then drops every socket within 500 ms even if stopping fails.
  let revoked = 0;
  step("revoke devices", () => { revoked = new DeviceRegistry().removeAll(); });
  step("cancel pairing", () => { consumePairing(); clearPending(); fs.rmSync(paths.pairPng, { force: true }); });
  step("forget lastSeen", () => fs.rmSync(paths.devicesSeen, { force: true }));

  // 2. Unload AND disable the LaunchAgent, else KeepAlive or the next login starts it again.
  let launchAgentRemoved = false;
  if (opts.stopLaunchAgent !== false) {
    const target = `gui/${process.getuid?.() ?? 501}/${LABEL}`;
    const plist = path.join(os.homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
    if (fs.existsSync(plist)) step("disable LaunchAgent", () => execFileSync("/bin/launchctl", ["disable", target], { stdio: "ignore" }));
    step("unload LaunchAgent", () => {
      try { execFileSync("/bin/launchctl", ["print", target], { stdio: "ignore" }); } catch { return; } // not loaded
      execFileSync("/bin/launchctl", ["bootout", target], { stdio: "ignore" });
      launchAgentRemoved = true;
    });
  }

  // 3. Stop a bridge started by hand.
  let stoppedPid: number | null = null;
  if (opts.stopProcess !== false) {
    step("stop bridge", () => {
      const pid = runningBridge();
      if (pid) { process.kill(pid, "SIGTERM"); stoppedPid = pid; }
    });
  }
  audit("kill", { revoked, stoppedPid, launchAgentRemoved, errors: errors.length });
  return { revoked, stoppedPid, launchAgentRemoved, errors };
}
