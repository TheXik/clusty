// iTerm2 source: group errors reach the phone as sentences with a code (like the PTY store), and
// "show on computer" activates iTerm2 itself, not only its window order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ITerm, itermSelectScript } from "../src/iterm2/client.ts";
import { TerminalError, type Tree } from "../src/terminal/types.ts";

function twoWindows(): ITerm {
  const it = new ITerm("/nonexistent/iterm2.sock");
  const sess = (id: string) => [{ id, title: "", cwd: null, job: "zsh", cols: 80, rows: 24, claude: null }];
  const tree: Tree = {
    groups: [
      { id: "gA", name: "A", color: null, collapsed: false, windowId: "pty-W1", tabIds: ["t1"], parentId: null },
      { id: "gB", name: "B", color: null, collapsed: false, windowId: "pty-W2", tabIds: ["t2"], parentId: null },
    ],
    tabs: [
      { id: "t1", title: "a", groupId: "gA", windowId: "pty-W1", index: 0, sessions: sess("s1") },
      { id: "t2", title: "b", groupId: "gB", windowId: "pty-W2", index: 0, sessions: sess("s2") },
      { id: "t3", title: "c", groupId: null, windowId: "pty-W2", index: 1, sessions: sess("s3") },
    ],
  };
  it.tree = tree;
  return it;
}

test("iTerm2: window and nesting limits are sentences with E_UNSUPPORTED, never terse text", async () => {
  const it = twoWindows();
  Object.defineProperty(it, "nestedGroups", { get: () => true });
  const move = await it.moveTab("t1", "gB").catch((e) => e);
  assert.ok(move instanceof TerminalError);
  assert.equal(move.code, "E_UNSUPPORTED");
  assert.equal(move.message, "That group is in another iTerm2 window. iTerm2 keeps a group inside one window, so move the tab into that window first.");
  await assert.rejects(it.setGroupParent("gA", "gB"), { code: "E_UNSUPPORTED", message: "That group is in another iTerm2 window. iTerm2 keeps groups inside one window, so one can't go inside the other." });
  await assert.rejects(it.setGroupParent("gA", "gA"), { code: "E_UNSUPPORTED", message: "A group can't hold itself." });
  await assert.rejects(it.createGroup("N", "#000000", ["t1", "t3"]), { code: "E_UNSUPPORTED", message: "These tabs are in different iTerm2 windows. iTerm2 keeps a group inside one window." });
  await assert.rejects(it.createGroup("N", "#000000", ["t3"], "gA"), { code: "E_UNSUPPORTED" });
});

test("iTerm2: focus selects the tab, activates iTerm2 and makes the window key (AppleScript by tty)", async () => {
  const it = twoWindows();
  const calls: unknown[] = [];
  (it as unknown as { call: (f: string, b: unknown) => Promise<unknown> }).call = async (f, b) => {
    calls.push([f, b]);
    return f === "variable_request" ? { status: "OK", values: ['"/dev/ttys042"'] } : { status: "OK" };
  };
  const scripts: string[][] = [];
  it.osascript = async (lines) => { scripts.push(lines); return "ok"; };
  await it.focusTab("t3");
  assert.deepEqual(calls[0], ["activate_request", { tab_id: "t3", select_tab: true, order_window_front: true, activate_app: { ignoring_other_apps: true } }]);
  assert.deepEqual(calls[1], ["variable_request", { session_id: "s3", get: ["tty"] }]);
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].includes('if tty of s is "/dev/ttys042" then') && scripts[0].includes("select w") && scripts[0].includes("activate"));
  // A tty that is not a plain /dev/ttysN never reaches AppleScript.
  assert.equal(itermSelectScript('/dev/ttys1" then do shell script "x'), null);
  (it as unknown as { call: (f: string, b: unknown) => Promise<unknown> }).call = async (f) => (f === "variable_request" ? { status: "OK", values: ["null"] } : { status: "OK" });
  await it.focusTab("t3");
  assert.equal(scripts.length, 1);
});
