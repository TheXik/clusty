import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { awayHealth, detectPlatform, keepLoop, linuxInhibitRefusal, macAdminAppleScript, macLidScript, parseDuration, wslPowerShell, type AwayState } from "../src/away.ts";

test("parseDuration takes minutes, hours, days and combos", () => {
  assert.equal(parseDuration("45"), 45 * 60_000);
  assert.equal(parseDuration("90m"), 90 * 60_000);
  assert.equal(parseDuration("2h"), 2 * 3600_000);
  assert.equal(parseDuration("1h30m"), 90 * 60_000);
  assert.equal(parseDuration("1d"), 24 * 3600_000);
  assert.throws(() => parseDuration(""), /duration/);
  assert.throws(() => parseDuration("2x"), /duration/);
  assert.throws(() => parseDuration("0m"), /longer than 0/);
  assert.throws(() => parseDuration("8d"), /7 days/);
});

test("detectPlatform tells WSL from Linux", () => {
  assert.equal(detectPlatform("darwin"), "mac");
  assert.equal(detectPlatform("linux", "Linux version 6.6 (gcc) #1 SMP"), "linux");
  assert.equal(detectPlatform("linux", "Linux version 5.15.153.1-microsoft-standard-WSL2"), "wsl");
  assert.equal(detectPlatform("win32"), "other");
});

test("keepLoop ends when the state file goes away", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "away-"));
  const file = path.join(dir, "it's away.json");
  fs.writeFileSync(file, "{}");
  const c = spawn("/bin/sh", ["-c", keepLoop(file, null)], { stdio: "ignore" });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(c.exitCode, null, "still running while the file exists");
  fs.rmSync(file);
  const code = await new Promise<number | null>((r) => c.on("exit", r));
  assert.equal(code, 0);
});

test("keepLoop ends at the deadline", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "away-"));
  const file = path.join(dir, "away.json");
  fs.writeFileSync(file, "{}");
  const c = spawn("/bin/sh", ["-c", keepLoop(file, Date.now() - 1000)], { stdio: "ignore" });
  const code = await new Promise<number | null>((r) => c.on("exit", r));
  assert.equal(code, 0);
});

test("the macOS lid watchdog restores on every exit path", () => {
  const s = macLidScript("/Users/x/.pajama/away.json", null);
  assert.match(s, /trap 'restore; exit 0' TERM HUP INT/);
  assert.match(s, /pmset -a disablesleep 1 \|\| exit 1/);
  assert.match(s, /; restore$/);
});

test("the admin AppleScript escapes quotes and backslashes", () => {
  const a = macAdminAppleScript(`echo "a\\b"`, true);
  assert.match(a, /quoted form of "echo \\"a\\\\b\\""/);
  assert.match(a, /nohup/);
  assert.doesNotMatch(macAdminAppleScript("x", false), /nohup/);
});

test("the WSL keeper restores the lid action in finally", () => {
  const p = wslPowerShell("\\\\wsl.localhost\\Ubuntu\\home\\o'brien\\.pajama\\away.json", null, true);
  assert.match(p, /\$keep = '\\\\wsl\.localhost\\Ubuntu\\home\\o''brien/);
  assert.match(p, /\} finally \{[\s\S]*LIDACTION \$old\[0\]/);
  assert.match(p, /\$lid = \$true/);
  assert.match(wslPowerShell("C:\\x", Date.parse("2030-01-01T00:00:00Z"), false), /\$until = 1893456000/);
});

test("awayHealth", () => {
  const base: AwayState = { v: 1, platform: "mac", since: 0, until: null, lid: false, changedLid: false, pids: [process.pid] };
  assert.equal(awayHealth(null), "off");
  assert.equal(awayHealth(base), "on");
  assert.equal(awayHealth({ ...base, pids: [999_999_99] }), "stale");
  assert.equal(awayHealth({ ...base, until: 10 }, 20), "ended");
});

// The two refusals seen on real Linux: over ssh (polkit) and in a container (no logind).
const POLKIT = "Failed to inhibit: Access denied as the requested operation requires interactive authentication. However, interactive authentication has not been enabled by the calling program.";
const NO_BUS = "Failed to connect to system scope bus via local transport: No such file or directory";

test("linuxInhibitRefusal turns systemd-inhibit refusals into sentences", () => {
  assert.match(linuxInhibitRefusal(POLKIT)!, /^Linux wants an admin password .* own desktop instead\.$/);
  assert.match(linuxInhibitRefusal(NO_BUS)!, /^systemd's login manager is not reachable here .* awake\.$/);
  assert.equal(linuxInhibitRefusal("something else"), null);
});

test("clusty away on Linux: a refused systemd-inhibit gives the sentence and leaves nothing behind", { skip: process.platform !== "linux" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "away-cli-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const home = path.join(dir, ".pajama");
  try {
    for (const [why, want] of [[POLKIT, /Linux wants an admin password/], [NO_BUS, /login manager is not reachable/]] as const) {
      fs.writeFileSync(path.join(bin, "systemd-inhibit"), `#!/bin/sh\necho '${why}' >&2\nexit 1\n`, { mode: 0o755 });
      const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "src", "cli.ts"), "away", "--for", "1m"], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PAJAMA_HOME: home }, encoding: "utf8", timeout: 30_000,
      });
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, want);
      assert.doesNotMatch(r.stderr, /Failed to|keeper stopped/);
      assert.equal(fs.existsSync(path.join(home, "away.json")), false, "no state file left behind");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
