import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PaneNames } from "../src/server/panenames.ts";

test("pane names: cleaned, persisted 0600, cleared by an empty name, closed panes dropped only when the tree is not empty", () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "panenames-")), "pane-names.json");
  const n = new PaneNames(file);
  assert.equal(n.set("s1", "  Meeting\u0007 summary  "), "Meeting  summary");
  n.set("s2", "Admin MCP", new Set());
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const again = new PaneNames(file);
  assert.equal(again.get("s1"), "Meeting  summary");
  assert.equal(again.get("s2"), "Admin MCP", "an empty live set (iTerm2 reconnecting) drops nothing");
  again.set("s1", "", new Set(["s1"]));
  assert.equal(again.get("s1"), undefined, "empty name clears");
  assert.equal(again.get("s2"), undefined, "a closed pane's name goes on the next write");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
});

test("pane names: closed panes pruned on every tree, tmux ids never reloaded after a restart", async () => {
  const { OSC } = await import("../src/tmux/backend.ts");
  assert.equal("\x1b]8;;https://evil.example/x\x1b\\https://github.com/ok\x1b]8;;\x1b\\ done\x1b]0;title\x07".replace(OSC, ""), "https://github.com/ok done");
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "panenames-")), "pane-names.json");
  const n = new PaneNames(file);
  n.set("p3", "prod db");
  n.set("abc-uuid", "Meeting");
  n.prune(new Set(["abc-uuid", "p3"]));
  assert.equal(n.get("p3"), "prod db");
  n.prune(new Set());
  assert.equal(n.get("p3"), "prod db", "an empty tree prunes nothing");
  const again = new PaneNames(file);
  assert.equal(again.get("p3"), undefined, "a tmux id is not trusted after a restart");
  assert.equal(again.get("abc-uuid"), "Meeting");
  again.prune(new Set(["other"]));
  assert.equal(again.get("abc-uuid"), undefined, "a closed pane loses its name");
});
