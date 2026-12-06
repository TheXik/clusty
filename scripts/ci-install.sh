#!/bin/sh
# Installs agent/ and bridge/ for the release build and the compiled-binary CI gate without running
# any package's install scripts (npm ci --ignore-scripts), then does by hand the only parts of those
# scripts the build needs:
#   1. bridge's own postinstall: link the relay client's @noble dependencies
#      (bridge/scripts/link-relay-deps.mjs, repo code).
#   2. node-pty: its install script only checks that prebuilds/<os>-<arch> exists and otherwise
#      compiles with node-gyp. The prebuilds (darwin-arm64, darwin-x64, linux-x64, linux-arm64) ship
#      inside the npm tarball, which bridge/package-lock.json pins by sha512. This checks that pin,
#      then loads the prebuilt addon and runs a child in a PTY with it. The compiled binary does not
#      contain node-pty (a stub replaces it), the node test harness of the gate uses it.
# protobufjs's postinstall only prints a version-scheme warning, nothing to replace. agent/ has no
# install scripts.
#
#   sh scripts/ci-install.sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PTY_VERSION="1.2.0-beta.19"
PTY_INTEGRITY="sha512-0+5A9oLX4GYEaPTNAxhVKe8AF4yCnJWdR7V5l4LO9crYafPtJyU73pLDxNxpYvXVuT+4JxxRXZmq4fPTI6630A=="

npm ci --ignore-scripts --no-audit --no-fund --prefix "$ROOT/agent"
npm ci --ignore-scripts --no-audit --no-fund --prefix "$ROOT/bridge"
node "$ROOT/bridge/scripts/link-relay-deps.mjs"

cd "$ROOT/bridge"
# shellcheck disable=SC2016 # JavaScript, not shell
PTY_VERSION="$PTY_VERSION" PTY_INTEGRITY="$PTY_INTEGRITY" node --input-type=module -e '
import fs from "node:fs";
import { createRequire } from "node:module";
const fail = (m) => { console.error(`ci-install: ${m}`); process.exit(1); };
const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")).packages["node_modules/node-pty"];
if (!lock || lock.version !== process.env.PTY_VERSION || lock.integrity !== process.env.PTY_INTEGRITY) {
  fail(`package-lock.json pins node-pty ${lock?.version} ${lock?.integrity}, expected ${process.env.PTY_VERSION} ${process.env.PTY_INTEGRITY}. Update scripts/ci-install.sh on purpose after checking the new tarball.`);
}
const installed = JSON.parse(fs.readFileSync("node_modules/node-pty/package.json", "utf8")).version;
if (installed !== process.env.PTY_VERSION) fail(`installed node-pty is ${installed}`);
const dir = `node_modules/node-pty/prebuilds/${process.platform}-${process.arch}`;
if (!fs.existsSync(`${dir}/pty.node`)) fail(`node-pty ships no prebuild for ${process.platform}-${process.arch}`);
if (fs.existsSync("node_modules/node-pty/build")) fail("node-pty has a build/ folder, nothing should have compiled it");
const pty = createRequire(import.meta.url)("node-pty");
const term = pty.spawn("/bin/sh", ["-c", "printf pty-ok; exit 7"], { name: "xterm", cols: 80, rows: 24 });
let out = "";
term.onData((d) => { out += d; });
const timer = setTimeout(() => fail("node-pty child did not exit"), 10000);
term.onExit(({ exitCode }) => {
  clearTimeout(timer);
  if (exitCode !== 7 || !out.includes("pty-ok")) fail(`node-pty child: exit ${exitCode}, output ${JSON.stringify(out)}`);
  console.log(`node-pty ${installed} prebuild ${dir} works (lock integrity pinned)`);
});
'
