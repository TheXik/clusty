import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clipboardGet, clipboardSet, MAX_CLIPBOARD, openUrl, safeOpenUrl, Screenshots } from "../src/server/mac.ts";

// Fake binaries, so the tests never touch the real clipboard, browser or screen.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-mac-"));
const clip = path.join(dir, "clip");
const argsLog = path.join(dir, "args");
const fake = (name: string, body: string) => { const p = path.join(dir, name); fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 }); return p; };
const pbcopy = fake("pbcopy", `cat > "${clip}"`);
const pbpaste = fake("pbpaste", `cat "${clip}"`);
const open = fake("open", `printf '%s\\n' "$@" > "${argsLog}"`);
const shot = fake("screencapture", `for a; do last="$a"; done; printf '\\211PNG' > "$last"`);
const noshot = fake("screencapture-denied", "exit 0");

test("clipboard round trip and size cap", async () => {
  await clipboardSet("héllo $(whoami) `id`", pbcopy);
  assert.equal(fs.readFileSync(clip, "utf8"), "héllo $(whoami) `id`", "text goes in via stdin, never a shell");
  assert.deepEqual(await clipboardGet(pbpaste), { text: "héllo $(whoami) `id`", truncated: false });
  await assert.rejects(clipboardSet("x".repeat(MAX_CLIPBOARD + 1), pbcopy));
  fs.writeFileSync(clip, "y".repeat(MAX_CLIPBOARD + 10));
  const big = await clipboardGet(pbpaste);
  assert.equal(big.truncated, true);
  assert.equal(Buffer.byteLength(big.text), MAX_CLIPBOARD);
});

test("open accepts only plain http(s) urls", async () => {
  assert.equal(await openUrl("https://example.com/a?b=1", open), "https://example.com/a?b=1");
  assert.equal(fs.readFileSync(argsLog, "utf8"), "https://example.com/a?b=1\n");
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "ssh://host", "-a Calculator", "https://u:p@example.com",
    "https://exa mple.com", "https://example.com/\nx", "x-apple.systempreferences:", "vnc://host", "", 42, null]) {
    assert.throws(() => safeOpenUrl(bad), String(bad));
  }
});

test("screenshots: owner-only, 5 min TTL, rate limited, swept on revoke and start", async () => {
  const sdir = path.join(dir, "screens");
  fs.mkdirSync(sdir, { recursive: true });
  fs.writeFileSync(path.join(sdir, "leftover.png"), "old");
  const s = new Screenshots(sdir, shot);
  assert.deepEqual(fs.readdirSync(sdir), [], "leftovers from a previous run are deleted");
  const { id, expiresAt } = await s.capture("devA");
  assert.ok(expiresAt - Date.now() <= 5 * 60_000);
  const file = s.get(id, "devA")!;
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(s.get(id, "devB"), null, "another device cannot fetch it");
  assert.equal(s.get("../../etc/passwd", "devA"), null);
  await assert.rejects(s.capture("devA"), /5 s/);
  s.revokeDevice("devA");
  assert.equal(s.get(id, "devA"), null);
  assert.equal(fs.existsSync(file), false);
  s.stop();
  await assert.rejects(new Screenshots(sdir, noshot).capture("devC"), /Screen Recording/);
});
