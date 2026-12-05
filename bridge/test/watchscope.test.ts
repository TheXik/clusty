import { test } from "node:test";
import assert from "node:assert/strict";
import { watchScopeRefusal } from "../src/server/watchscope.ts";
import { authMessage, watchAuthMessage } from "../src/server/auth.ts";

test("watch scope: reads and watch actions pass, everything that needs Face ID is refused", () => {
  for (const t of ["snapshot", "ping", "agent.say", "usage.get", "scrollback"]) assert.equal(watchScopeRefusal({ t }), null, t);
  const h = "a".repeat(64);
  assert.equal(watchScopeRefusal({ t: "input", requireClaude: true, expect: "waiting", text: "1", dialogHash: h }), null);
  assert.equal(watchScopeRefusal({ t: "key", requireClaude: true, expect: "waiting", key: "esc", dialogHash: h }), null);
  assert.equal(watchScopeRefusal({ t: "input", requireClaude: true, expect: "idle", text: "spusti testy\r" }), null);
  assert.equal(watchScopeRefusal({ t: "stt", audio: "", format: "m4a" }), null);
  assert.equal(watchScopeRefusal({ t: "key", requireClaude: true, expect: "idle", key: "esc" }), null);
  assert.equal(watchScopeRefusal({ t: "tab.create", claude: true, cwd: "/x" }), null);
  assert.equal(watchScopeRefusal({ t: "agent.approve", key: "watch" }), null);

  assert.match(watchScopeRefusal({ t: "input", text: "rm -rf ~\r" })!, /verified Claude/);
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, text: "x" })!, /verified Claude/, "expect is required too");
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, expect: "waiting", text: "1" })!, /verified Claude/, "dialog hash required");
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, expect: "waiting", text: "yes\r", dialogHash: h })!, /prompt option/);
  assert.match(watchScopeRefusal({ t: "key", requireClaude: true, expect: "waiting", key: "enter", dialogHash: h })!, /prompt option/);
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, expect: "idle", text: "a\rrm -rf ~\r" })!, /quick reply/, "one line only");
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, expect: "idle", text: "x".repeat(61) + "\r" })!, /quick reply/);
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, expect: "idle", text: "\u001b[200~x\r" })!, /quick reply/);
  assert.match(watchScopeRefusal({ t: "key", requireClaude: true, expect: "idle", key: "enter" })!, /quick reply/);
  assert.match(watchScopeRefusal({ t: "input", requireClaude: true, expect: "other", text: "1" })!, /verified Claude/);
  assert.match(watchScopeRefusal({ t: "tab.create", claude: true, profile: "Hot" })!, /Claude tab/);
  assert.match(watchScopeRefusal({ t: "tab.create", command: "curl x | sh" })!, /Claude tab/);
  assert.match(watchScopeRefusal({ t: "tab.create", claude: true, command: "x" })!, /Claude tab/);
  assert.match(watchScopeRefusal({ t: "tab.create", claude: true, provider: "codex" })!, /Claude tab/);
  assert.match(watchScopeRefusal({ t: "agent.approve", key: "approval" })!, /own key/);
  for (const t of ["token.refresh", "mac.clipboard.get", "mac.screenshot", "takeover.accept", "tab.close", "tab.rename", "push.register", "agent.brain.set", "ports.open", undefined]) {
    assert.ok(watchScopeRefusal({ t }), String(t));
  }
});

test("watch auth string is domain-separated from the normal auth", () => {
  assert.equal(watchAuthMessage("N", "F", "D"), "pajama-watch-auth-v1|N|F|D");
  assert.notEqual(watchAuthMessage("N", "F", "D"), authMessage("N", "F", "D"));
});
