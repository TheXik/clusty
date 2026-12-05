import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

test("pajama kill revokes every device, cancels pairing and audits it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-kill-"));
  process.env.PAJAMA_HOME = home;
  const { DeviceRegistry } = await import("../src/server/devices.ts");
  const { createPairing, activePairing } = await import("../src/server/pairing.ts");
  const { killSwitch } = await import("../src/kill.ts");
  const { SoftDevice } = await import("./softdevice.ts");
  const reg = new DeviceRegistry();
  reg.add({ name: "a", ...new SoftDevice().keys, node: "n", nodeId: "n1" });
  reg.add({ name: "b", ...new SoftDevice().keys, node: "n", nodeId: "n2" });
  createPairing({ host: "h", ip: "100.64.0.1", port: 1, fp: "ab".repeat(32) });
  fs.writeFileSync(path.join(home, "bridge.pid"), JSON.stringify({ pid: process.pid, start: "x" })); // never itself
  const r = killSwitch({ stopLaunchAgent: false });
  assert.equal(r.revoked, 2);
  assert.equal(r.stoppedPid, null);
  assert.deepEqual(r.errors, []);
  assert.equal(new DeviceRegistry().devices.length, 0);
  assert.equal(activePairing(), null);
  const audit = fs.readFileSync(path.join(home, "logs", "audit.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(audit.at(-1).event, "kill");
  assert.equal(fs.statSync(path.join(home, "logs", "audit.log")).mode & 0o777, 0o600);
});

test("kill never signals a reused pid and keeps going when a step fails", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-kill-"));
  process.env.PAJAMA_HOME = home;
  const { spawn } = await import("node:child_process");
  const { killSwitch } = await import("../src/kill.ts");
  // A live process whose pid is in the file, but with another start time (pid reuse): untouched.
  const other = spawn("/bin/sleep", ["30"]);
  t_after(() => other.kill());
  fs.writeFileSync(path.join(home, "bridge.pid"), JSON.stringify({ pid: other.pid, start: "Thu Jan  1 00:00:00 1970" }));
  // devices.json is a directory, so revoking fails, yet the other steps still run and report it.
  fs.mkdirSync(path.join(home, "devices.json"));
  fs.writeFileSync(path.join(home, "devices.json.lock"), ""); // and the lock is held (fresh)
  const r = killSwitch({ stopLaunchAgent: false });
  assert.equal(r.stoppedPid, null);
  assert.equal(other.exitCode, null, "the unrelated process is still alive");
  assert.ok(r.errors.some((e) => e.startsWith("revoke devices")));
});
const cleanups: (() => void)[] = [];
function t_after(fn: () => void): void { cleanups.push(fn); }
test.after(() => { for (const f of cleanups) f(); });
