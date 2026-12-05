import assert from "node:assert/strict";
import test from "node:test";
import { shellJoin } from "../../agent/src/sanitize.ts";
import { createTerminalControl } from "../src/agent/adapter.ts";
import type { ITerm, Tree, TreeGroup, TreeTab } from "../src/iterm2/client.ts";

type Call = [string, ...unknown[]];

/** Hand-written stand-in for the ITerm client. Records every call, never touches iTerm2. */
function fakeITerm(tree: Tree) {
  const calls: Call[] = [];
  let next = 100;
  const fake = {
    tree,
    calls,
    buffer: [] as string[],
    failNext: null as string | null,
    findTab(id: string) { return fake.tree.tabs.find((t) => t.id === id); },
    findGroup(id: string) { return fake.tree.groups.find((g) => g.id === id); },
    findSession(id: string) {
      for (const t of fake.tree.tabs) for (const s of t.sessions) if (s.id === id) return s;
      return undefined;
    },
    maybeFail() {
      if (fake.failNext) { const m = fake.failNext; fake.failNext = null; throw new Error(m); }
    },
    async trailingLines(sid: string, lines: number) {
      calls.push(["trailingLines", sid, lines]);
      fake.maybeFail();
      return fake.buffer.map((text) => ({ text: text.replace(/\u0000/g, " "), ansi: "" }));
    },
    async sendText(sid: string, text: string) { calls.push(["sendText", sid, text]); fake.maybeFail(); },
    async createTab(o: { groupId?: string; cwd?: string; command?: string }) {
      calls.push(["createTab", o]);
      fake.maybeFail();
      const id = String(next++);
      const tab: TreeTab = { id: `tab${id}`, title: "", groupId: o.groupId ?? null, windowId: "w1", index: fake.tree.tabs.length, sessions: [session(`s${id}`)] };
      fake.tree.tabs.push(tab);
      if (o.groupId) fake.findGroup(o.groupId)!.tabIds.push(tab.id);
      return { tabId: tab.id, sessionId: tab.sessions[0]!.id, windowId: "w1" };
    },
    async renameTab(tabId: string, title: string) { calls.push(["renameTab", tabId, title]); },
    async closeTab(tabId: string) {
      calls.push(["closeTab", tabId]);
      fake.tree.tabs = fake.tree.tabs.filter((t) => t.id !== tabId);
    },
    async createGroup(name: string, color: string, tabIds?: string[]) {
      calls.push(["createGroup", name, color, tabIds]);
      if (!tabIds || tabIds.length === 0) throw new Error("adapter must never open a tab for a group");
      const g: TreeGroup = { id: `g${next++}`, name, color, collapsed: false, windowId: "w1", tabIds, parentId: null };
      fake.tree.groups.push(g);
      for (const id of tabIds) fake.findTab(id)!.groupId = g.id;
      return { groupId: g.id, tabIds };
    },
    async moveTab(tabId: string, groupId: string | null | undefined, index?: number) {
      calls.push(["moveTab", tabId, groupId, index]);
      const t = fake.findTab(tabId)!;
      if (groupId !== undefined) t.groupId = groupId;
    },
  };
  return fake;
}

function session(id: string, extra: Partial<TreeTab["sessions"][number]> = {}) {
  return { id, title: `title ${id}`, cwd: null, job: null, cols: 80, rows: 3, claude: null, ...extra };
}

function sampleTree(): Tree {
  return {
    groups: [
      { id: "gA", name: "e2e", color: "#30a46c", collapsed: false, windowId: "w1", tabIds: ["t1"], parentId: null },
      { id: "gB", name: "mine", color: null, collapsed: true, windowId: "w1", tabIds: ["t2"], parentId: null },
    ],
    tabs: [
      { id: "t1", title: "one", groupId: "gA", windowId: "w1", index: 0, sessions: [session("s1", { cwd: "/tmp", job: "zsh", claude: { status: "working", detail: "x" } })] },
      { id: "t2", title: "two", groupId: "gB", windowId: "w1", index: 1, sessions: [session("s2", { claude: { status: "weird-status" } })] },
      { id: "t3", title: "three", groupId: null, windowId: "w1", index: 2, sessions: [session("s3")] },
    ],
  };
}

function setup(opts?: { onlyGroups?: string[] }) {
  const fake = fakeITerm(sampleTree());
  const logs: string[] = [];
  const fresh = new Map<string, boolean>();
  const provenance = {
    isClaude: async (_sid: string, job: string | null | undefined) => job === "2.1.327",
    isClaudeFresh: async (sid: string) => fresh.get(sid) ?? false,
    tmuxTabs: async () => new Set(["t2"]),
  };
  const tc = createTerminalControl(fake as unknown as ITerm, { provenance, ...opts, log: (m) => logs.push(m) });
  return { fake, tc, logs, fresh };
}

test("listTree maps the cached tree", async () => {
  const { tc } = setup();
  const t = await tc.listTree();
  assert.deepEqual(t.groups, [
    { id: "gA", name: "e2e", color: "#30a46c", collapsed: false, tabIds: ["t1"], tmux: false },
    { id: "gB", name: "mine", color: undefined, collapsed: true, tabIds: ["t2"], tmux: true },
  ]);
  assert.equal(t.tabs.length, 3);
  assert.deepEqual(t.tabs[0], {
    id: "t1", title: "one", groupId: "gA", windowId: "w1", index: 0,
    sessions: [{ id: "s1", title: "title s1", cwd: "/tmp", job: "zsh", claude: { status: "working", detail: "x" }, claudeVerified: false }],
  });
  const s3 = t.tabs[2]!.sessions[0]!;
  assert.equal(s3.cwd, undefined);
  assert.equal(s3.job, undefined);
  assert.equal(s3.claude, null);
  assert.deepEqual(t.tabs[1]!.sessions[0]!.claude, { status: "weird-status" });
});

test("listTree re-reads a job the last relist lost, and a failed re-read stays unknown", async () => {
  const { tc, fake } = setup();
  const reads: string[] = [];
  const jobs: Record<string, string> = { s2: '"zsh"' };
  (fake as any).sessionVars = async (sid: string, names: string[], timeoutMs?: number) => {
    assert.deepEqual(names, ["jobName"]);
    assert.equal(timeoutMs, 5000);
    reads.push(sid);
    if (!(sid in jobs)) throw new Error("timeout");
    return [JSON.parse(jobs[sid])];
  };
  const t = await tc.listTree();
  assert.deepEqual(reads.sort(), ["s2", "s3"], "s1 already has a job and is not re-read");
  assert.equal(t.tabs[0]!.sessions[0]!.job, "zsh");
  assert.equal(t.tabs[1]!.sessions[0]!.job, "zsh", "recovered from a fresh read");
  assert.equal(t.tabs[2]!.sessions[0]!.job, undefined, "fails closed: still unknown");
  assert.equal(fake.tree.tabs[1]!.sessions[0]!.job, null, "the cached tree is left to the relist");
});

test("readScreenText trims trailing blank rows and returns the last N lines", async () => {
  const { tc, fake } = setup();
  fake.buffer = ["a", "b", "c", "d\u0000e", "   ", "", "\u0000\u0000"];
  assert.equal(await tc.readScreenText("s1", 2), "c\nd e");
  assert.deepEqual(fake.calls.at(-1), ["trailingLines", "s1", 2 + 3]);
  await tc.readScreenText("s1", 9999);
  assert.deepEqual(fake.calls.at(-1), ["trailingLines", "s1", 500 + 3]);
  await tc.readScreenText("s1", 0);
  assert.deepEqual(fake.calls.at(-1), ["trailingLines", "s1", 1 + 3]);
  assert.equal(await tc.readScreenText("s1", 100), "a\nb\nc\nd e");
  await assert.rejects(tc.readScreenText("nope", 5), { message: "unknown session" });
});

test("sendText rejects control characters and long text, never adds a newline", async () => {
  const { tc, fake } = setup();
  await tc.sendText("s1", "hello world");
  assert.deepEqual(fake.calls.at(-1), ["sendText", "s1", "hello world"]);
  for (const bad of ["a\n", "a\r", "a\tb", "\x1b[31m", "\x00", "\x7f", "\x9b", "a\u2028b", "a\u2029b", "\x03"]) {
    await assert.rejects(tc.sendText("s1", bad), { message: "text has control characters" }, JSON.stringify(bad));
  }
  await assert.rejects(tc.sendText("s1", "x".repeat(4001)), { message: "text too long" });
  await tc.sendText("s1", "x".repeat(4000));
  await assert.rejects(tc.sendText("s9", "hi"), { message: "unknown session" });
  assert.equal(fake.calls.filter((c) => c[0] === "sendText").length, 2);
});

test("iTerm2 errors are logged, never shown", async () => {
  const { tc, fake, logs } = setup();
  fake.failNext = "secret terminal content";
  await assert.rejects(tc.sendText("s1", "hi"), (e: Error) => e.message === "send failed" && !e.message.includes("secret"));
  assert.ok(logs.some((l) => l.includes("secret terminal content")));
});

test("sendKey maps names to bytes and rejects unknown keys", async () => {
  const { tc, fake } = setup();
  await tc.sendKey("s1", "enter");
  assert.deepEqual(fake.calls.at(-1), ["sendText", "s1", "\r"]);
  await tc.sendKey("s1", "ctrl-c");
  assert.deepEqual(fake.calls.at(-1), ["sendText", "s1", "\x03"]);
  await tc.sendKey("s1", "shift-tab");
  assert.deepEqual(fake.calls.at(-1), ["sendText", "s1", "\x1b[Z"]);
  for (const k of ["f13", "constructor", "", "enter\n"]) {
    await assert.rejects(tc.sendKey("s1", k as never), { message: "unknown key" });
  }
});

test("createTab quotes argv with shellJoin and nothing is interpolated", async () => {
  const { tc, fake } = setup();
  const prompt = `fix $(rm -rf ~) and \`whoami\` "quoted" 'single' $HOME; ls | cat & echo`;
  const argv = ["claude", "--model", "opus", prompt];
  const r = await tc.createTab({ cwd: "/Users/x/project dir", command: argv, title: "worker 1" });
  const create = fake.calls.find((c) => c[0] === "createTab")!;
  const sent = (create[1] as { command: string }).command;
  assert.equal(sent, shellJoin(argv));
  assert.equal(sent, `claude --model opus 'fix $(rm -rf ~) and \`whoami\` "quoted" '\\''single'\\'' $HOME; ls | cat & echo'`);
  assert.ok(!sent.endsWith("\n") && !sent.endsWith("\r"));
  assert.equal((create[1] as { cwd: string }).cwd, "/Users/x/project dir");
  assert.deepEqual(fake.calls.at(-1), ["renameTab", r.tabId, "worker 1"]);
  assert.equal(r.sessionId, fake.findTab(r.tabId)!.sessions[0]!.id);
});

test("createTab rejects invalid argv, cwd and group", async () => {
  const { tc, fake } = setup();
  const bad: unknown[] = [
    [], "claude --x", ["claude", "a\nb"], ["claude", "a\u2028"], ["claude", "\x1b"], ["$(evil)"],
    ["rm -rf"], ["claude", 5], ["claude", "x".repeat(9000)], [""],
  ];
  for (const command of bad) {
    await assert.rejects(tc.createTab({ command: command as string[] }), { message: "invalid command" }, JSON.stringify(command));
  }
  for (const cwd of ["relative/path", "~/x", "/tmp\n", ""]) {
    await assert.rejects(tc.createTab({ cwd }), { message: "invalid cwd" });
  }
  await assert.rejects(tc.createTab({ groupId: "nope" }), { message: "unknown group" });
  assert.equal(fake.calls.filter((c) => c[0] === "createTab").length, 0);
  await tc.createTab({ command: ["/usr/bin/env", ""] });
  assert.equal((fake.calls.at(-1)![1] as { command: string }).command, "/usr/bin/env ''");
});

test("createGroup needs non-empty known tabIds and maps colors", async () => {
  const { tc, fake } = setup();
  await assert.rejects(tc.createGroup({ name: "x", tabIds: [] }), { message: "tabIds must not be empty" });
  await assert.rejects(tc.createGroup({ name: "x", tabIds: ["zzz"] }), { message: "unknown tab" });
  await assert.rejects(tc.createGroup({ name: "  ", tabIds: ["t3"] }), { message: "invalid group name" });
  await assert.rejects(tc.createGroup({ name: "x", color: "teal", tabIds: ["t3"] }), { message: "invalid color" });
  assert.equal(fake.calls.filter((c) => c[0] === "createGroup").length, 0);

  const cases: [string | undefined, string][] = [
    [undefined, "#8b8d98"], ["red", "#e5484d"], ["Orange", "#f76b15"], ["yellow", "#ffc53d"], ["green", "#30a46c"],
    ["blue", "#0090ff"], ["purple", "#8e4ec6"], ["pink", "#d6409f"], ["gray", "#8b8d98"], ["#A1B2C3", "#a1b2c3"],
  ];
  for (const [color, hex] of cases) {
    const r = await tc.createGroup({ name: "work", color, tabIds: ["t3"] });
    assert.deepEqual(fake.calls.at(-1), ["createGroup", "work", hex, ["t3"]]);
    assert.ok(r.groupId);
  }
});

test("closeTab and moveTab check the tab", async () => {
  const { tc, fake } = setup();
  await assert.rejects(tc.closeTab("nope"), { message: "unknown tab" });
  await tc.moveTab({ tabId: "t3", groupId: "gA", index: 0 });
  assert.deepEqual(fake.calls.at(-1), ["moveTab", "t3", "gA", 0]);
  await tc.moveTab({ tabId: "t3", groupId: null });
  assert.deepEqual(fake.calls.at(-1), ["moveTab", "t3", null, undefined]);
  await assert.rejects(tc.moveTab({ tabId: "t3", groupId: "nope" }), { message: "unknown group" });
  await tc.closeTab("t3");
  assert.deepEqual(fake.calls.at(-1), ["closeTab", "t3"]);
});

test("scope mode hides and refuses out-of-scope tabs and admits created tabs", async () => {
  const { tc, fake } = setup({ onlyGroups: ["e2e"] });
  let t = await tc.listTree();
  assert.deepEqual(t.groups.map((g) => g.id), ["gA"]);
  assert.deepEqual(t.tabs.map((x) => x.id), ["t1"]);

  await assert.rejects(tc.sendText("s2", "hi"), { message: "out of scope" });
  await assert.rejects(tc.sendKey("s3", "enter"), { message: "out of scope" });
  await assert.rejects(tc.readScreenText("s2", 5), { message: "out of scope" });
  await assert.rejects(tc.closeTab("t2"), { message: "out of scope" });
  await assert.rejects(tc.moveTab({ tabId: "t3", groupId: "gA" }), { message: "out of scope" });
  await assert.rejects(tc.moveTab({ tabId: "t1", groupId: "gB" }), { message: "out of scope" });
  await assert.rejects(tc.createTab({ groupId: "gB" }), { message: "out of scope" });
  await assert.rejects(tc.createGroup({ name: "e2e", tabIds: ["t2"] }), { message: "out of scope" });
  await assert.rejects(tc.createGroup({ name: "other", tabIds: ["t1"] }), { message: "out of scope" });
  assert.equal(fake.calls.length, 0);

  const loose = await tc.createTab({});
  const grouped = await tc.createTab({ groupId: "gA" });
  t = await tc.listTree();
  assert.deepEqual(t.tabs.map((x) => x.id).sort(), ["t1", loose.tabId, grouped.tabId].sort());
  await tc.sendText(loose.sessionId, "ok");
  await tc.createGroup({ name: "e2e", color: "blue", tabIds: [loose.tabId] });
  assert.deepEqual(fake.calls.at(-1), ["createGroup", "e2e", "#0090ff", [loose.tabId]]);
  await tc.moveTab({ tabId: "t1", groupId: null });
  assert.ok((await tc.listTree()).tabs.some((x) => x.id === "t1"));
  await tc.closeTab(loose.tabId);
});

test("K1: requireClaude re-verifies uncached right before sending and refuses with E_TARGET_CHANGED", async () => {
  const { tc, fake, fresh } = setup();
  const sent = () => fake.calls.filter((c: unknown[]) => c[0] === "sendText").length;
  const before = sent();
  await assert.rejects(tc.sendText("s1", "add tests", { requireClaude: true }), (e: { code?: string }) => e.code === "E_TARGET_CHANGED");
  await assert.rejects(tc.sendKey("s1", "enter", { requireClaude: true }), (e: { code?: string }) => e.code === "E_TARGET_CHANGED");
  assert.equal(sent(), before, "nothing reached iTerm2");
  fresh.set("s1", true);
  await tc.sendText("s1", "add tests", { requireClaude: true });
  assert.equal(sent(), before + 1);
  fresh.set("s1", false);
  await tc.sendText("s1", "ls"); // no requireClaude: no extra check (shell sends are tier 3 already)
  assert.equal(sent(), before + 2);
});

test("H3: paneGeneration is the session pid as a string, null when unreadable, refused for unknown sessions", async () => {
  const { tc, fake } = setup();
  const pids: Record<string, unknown> = { s1: 4242, s2: "not a pid" };
  (fake as any).sessionVars = async (sid: string, names: string[]) => {
    assert.deepEqual(names, ["pid"]);
    if (!(sid in pids)) throw new Error("timeout");
    return [pids[sid]];
  };
  assert.equal(await tc.paneGeneration!("s1"), "4242");
  assert.equal(await tc.paneGeneration!("s2"), null);
  assert.equal(await tc.paneGeneration!("s3"), null, "a failed read is unknown, not an error");
  await assert.rejects(tc.paneGeneration!("nope"), /unknown session/);
});
