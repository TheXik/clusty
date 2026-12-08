import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { wantsHelp } from "../src/help.ts";

test("wantsHelp: --help and -h anywhere before --, but run and attach only right after the command", () => {
  assert.equal(wantsHelp("serve", ["--help"]), true);
  assert.equal(wantsHelp("pair", ["--direct", "-h"]), true);
  assert.equal(wantsHelp("kill", ["--help"]), true);
  assert.equal(wantsHelp("help", []), true);
  assert.equal(wantsHelp("--help", []), true);
  assert.equal(wantsHelp("-h", []), true);
  assert.equal(wantsHelp("run", ["--help"]), true);
  assert.equal(wantsHelp("run", ["--", "claude", "--help"]), false);
  assert.equal(wantsHelp("run", ["claude", "-h"]), false);
  assert.equal(wantsHelp("devices", ["--", "--help"]), false);
  assert.equal(wantsHelp("serve", []), false);
  assert.equal(wantsHelp(undefined, []), false);
});

// A real process per command: the old CLI started a bridge for `serve --help`, opened a pairing
// room for `pair --help` and revoked every device for `kill --help`.
const cli = path.join(import.meta.dirname, "..", "src", "cli.ts");
const light = path.join(import.meta.dirname, "..", "src", "pty", "main.ts");
function runCli(file: string, args: string[]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "clusty-help-"));
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", file, ...args], {
    env: { ...process.env, HOME: home, PAJAMA_HOME: path.join(home, ".pajama"), PAJAMA_PORT: "1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  return { ...r, home };
}

for (const args of [["serve", "--help"], ["pair", "--help"], ["kill", "-h"], ["devices", "rm", "x", "--help"], ["--help"]]) {
  test(`clusty ${args.join(" ")} prints usage and exits 0 without doing anything`, () => {
    const r = runCli(cli, args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /usage:/);
    assert.match(r.stdout, /clusty serve/);
    assert.doesNotMatch(r.stdout + r.stderr, /Revoked|pairing room|Clusty is running/i);
    assert.equal(fs.existsSync(path.join(r.home, ".pajama", "devices.json")), false);
  });
}

for (const args of [["run", "--help"], ["shims", "-h"], ["doctor", "--help"]]) {
  test(`clusty ${args.join(" ")} (light entry) prints usage and exits 0`, () => {
    const r = runCli(light, args);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /clusty run \[--\] <agent>/);
    assert.match(r.stdout, /All commands: clusty --help/);
  });
}
