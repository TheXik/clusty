import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// Throwaway PAJAMA_HOME, never ~/.pajama.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-config-"));
process.env.PAJAMA_HOME = home;
delete process.env.PAJAMA_MONITOR_DIR;
const { loadConfig, parseAutoTrust, userName } = await import("../src/config.ts");
const cfgFile = path.join(home, "config.json");

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test("defaults are generic: no hosts, auto-trust off, no name, auto speech, system zone, no monitor", () => {
  fs.rmSync(cfgFile, { force: true });
  const c = loadConfig();
  assert.deepEqual(c.remoteHosts, {});
  assert.equal(c.autoTrust, null);
  assert.equal(c.workerRoots, null);
  assert.equal(c.userName, "");
  assert.deepEqual(c.speechLanguages, []);
  assert.equal(c.quietHoursTimeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(c.monitorDir, null);
  assert.deepEqual(c.relay, { url: "wss://relay.clusty.lukashellesch.com" }, "relay on by default, hosted relay");
});

test("relay: config.json opt-out turns it off, a custom url replaces the hosted one", () => {
  fs.writeFileSync(cfgFile, JSON.stringify({ relay: { enabled: false } }));
  assert.equal(loadConfig().relay, null);
  fs.writeFileSync(cfgFile, JSON.stringify({ relay: { url: "https://relay.example.org" } }));
  assert.deepEqual(loadConfig().relay, { url: "wss://relay.example.org" });
  fs.writeFileSync(cfgFile, JSON.stringify({ relay: { url: "http://relay.example.org" } }));
  assert.equal(loadConfig().relay, null, "an unusable url is off, never swapped for the hosted relay");
  fs.writeFileSync(cfgFile, "{ not json");
  assert.deepEqual(loadConfig().relay, { url: "wss://relay.clusty.lukashellesch.com" }, "an unreadable config.json keeps the defaults");
  fs.rmSync(cfgFile, { force: true });
});

test("a full config.json sets every key", () => {
  fs.writeFileSync(cfgFile, JSON.stringify({
    remoteHosts: { "devbox-linux": "Devbox", devbox: "Devbox", "devbox-ubuntu": "Devbox", "100.64.0.10": "Devbox" },
    autoTrust: { enabled: true, roots: ["~/code"], excludes: ["oss", "archive"], owners: ["octocat"] },
    workerRoots: ["~/code"],
    userName: "Zoë",
    speechLanguages: ["sk", "en"],
    quietHoursTimeZone: "Europe/Prague",
    monitorDir: "~/services/monitor",
  }));
  const c = loadConfig();
  const h = os.homedir();
  assert.deepEqual(c.remoteHosts, { "devbox-linux": "Devbox", devbox: "Devbox", "devbox-ubuntu": "Devbox", "100.64.0.10": "Devbox" });
  assert.deepEqual(c.autoTrust, { roots: [path.join(h, "code")], excludes: ["oss", "archive"], owners: ["octocat"] });
  assert.deepEqual(c.workerRoots, [path.join(h, "code")]);
  assert.equal(c.userName, "Zoë");
  assert.deepEqual(c.speechLanguages, ["sk", "en"]);
  assert.equal(c.quietHoursTimeZone, "Europe/Prague");
  assert.equal(c.monitorDir, path.join(h, "services", "monitor"));
  fs.rmSync(cfgFile, { force: true });
});

test("auto-trust needs a real enabled: true and a usable root, bad entries are dropped", () => {
  assert.equal(parseAutoTrust(undefined), null);
  assert.equal(parseAutoTrust({ roots: ["~/code"] }), null, "no enabled");
  assert.equal(parseAutoTrust({ enabled: "true", roots: ["~/code"] }), null, "a string is not true");
  assert.equal(parseAutoTrust({ enabled: true }), null, "no roots");
  assert.equal(parseAutoTrust({ enabled: true, roots: ["relative/dir", 7] }), null, "no absolute root");
  assert.deepEqual(parseAutoTrust({ enabled: true, roots: ["/srv/code"], excludes: ["oss", "a/b", ".."], owners: ["Good-Owner", "bad owner", "x/y"] }),
    { roots: ["/srv/code"], excludes: ["oss"], owners: ["Good-Owner"] });
});

test("bad values fall back to the defaults", () => {
  fs.writeFileSync(cfgFile, JSON.stringify({ remoteHosts: ["x"], quietHoursTimeZone: "Mars/Olympus", speechLanguages: ["sk", "english", 3, "SK"], workerRoots: ["rel"], userName: "<script>Ann</script>", monitorDir: "rel/dir" }));
  const c = loadConfig();
  assert.deepEqual(c.remoteHosts, {});
  assert.equal(c.quietHoursTimeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.deepEqual(c.speechLanguages, ["sk"]);
  assert.equal(c.workerRoots, null);
  assert.equal(c.userName, "scriptAnnscript");
  assert.equal(c.monitorDir, null);
  assert.equal(userName("  Mary   Ann  "), "Mary Ann");
  fs.rmSync(cfgFile, { force: true });
});

test("claude.permissionMode: default unless a listed mode is set, never bypassPermissions", () => {
  fs.rmSync(cfgFile, { force: true });
  assert.equal(loadConfig().claudePermissionMode, "default", "no config");
  for (const m of ["default", "acceptEdits", "auto", "plan"]) {
    fs.writeFileSync(cfgFile, JSON.stringify({ claude: { permissionMode: m } }));
    assert.equal(loadConfig().claudePermissionMode, m, m);
  }
  for (const bad of [{ permissionMode: "bypassPermissions" }, { permissionMode: "AUTO" }, { permissionMode: true }, "auto", null, []]) {
    fs.writeFileSync(cfgFile, JSON.stringify({ claude: bad }));
    assert.equal(loadConfig().claudePermissionMode, "default", JSON.stringify(bad));
  }
  fs.writeFileSync(cfgFile, JSON.stringify({ permissionMode: "auto" }));
  assert.equal(loadConfig().claudePermissionMode, "default", "only the nested claude.permissionMode counts");
  fs.rmSync(cfgFile, { force: true });
});
