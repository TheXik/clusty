// Signed approval args exactly as the agent's real ApprovalGate builds them (normalizeArgs + the live
// target fields from prepare), for every approval tool. The Swift side checks that the ApprovalSheet
// can show every one of these keys (SignedArgs.unshown is empty), so a new signed field can't be
// added on the agent side without the sheet showing it (Y3).
//
// The Round 8 rules are asserted here too, before anything is printed:
// - every action asks the phone (requestApproval runs once per call, every answer is a deny)
// - tiers: shell input, close_tab and anything planned after reading terminal output are tier 3
// - influence lasts one turn: it resets when the next utterance starts, like yaplord.ts pump()
// - a plain dictated send into a Claude tab needs no task and is tier 2 with a spoken read-back
// - the brief template is optional: an objective alone gets the code defaults, signed
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ApprovalGate } from "../../../agent/src/gate.ts";
import { FakeTerminalControl, demoTree } from "../../../agent/src/fake.ts";
import { SPEC_DEFAULTS } from "../../../agent/src/template.ts";
import { describeAction, makeLookup, readBackLine } from "../../../agent/src/tools.ts";

type Seen = { tool: string; args: Record<string, unknown>; tier: number; readBack?: string; warnings: string[] };

const fail = (why: string): never => { throw new Error(`approval fixture: ${why}`); };

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pajama-approval-fixture-")));
try {
  fs.mkdirSync(path.join(root, "proj"));
  const { tree, screens } = demoTree(root);
  const terminals = new FakeTerminalControl(tree, screens);
  const seen: Seen[] = [];
  // The turn tracker as yaplord.ts keeps it: one utterance, one influenced flag, both reset per turn.
  let utterance = "";
  let influenced = false;
  // A clock a minute apart per turn, so the per-minute prompt cap (kept at its default) never trips.
  let clock = 1_700_000_000_000;
  const gate = new ApprovalGate({
    requestApproval: async (req) => {
      seen.push({ tool: req.tool, args: req.args, tier: req.tier, warnings: req.warnings, ...(req.readBack ? { readBack: req.readBack } : {}) });
      return { approvalId: req.approvalId, allow: false };
    },
    lookup: makeLookup(terminals),
    describe: describeAction,
    readBack: readBackLine,
    turn: () => ({ utterance, influencedByTerminalOutput: influenced }),
    workerRoots: [root],
    now: () => clock,
  });
  const newTurn = (said: string) => {
    clock += 61_000;
    utterance = said;
    influenced = false;
    gate.beginTurn();
  };
  const run = async (tool: string, input: Record<string, unknown>, tier: number, why: string): Promise<Seen> => {
    const before = seen.length;
    const res = await gate.canUseTool(`mcp__yaplord__${tool}`, input, {});
    if (seen.length !== before + 1) fail(`${why}: the gate did not ask the phone (${JSON.stringify(res)})`);
    if (res.behavior !== "deny") fail(`${why}: a denied approval must deny the call`);
    const s = seen[seen.length - 1];
    if (s.tier !== tier) fail(`${why}: tier ${s.tier}, expected ${tier} (${s.warnings.join("; ")})`);
    if (s.tier === 3 && !s.warnings.length) fail(`${why}: tier 3 without a warning`);
    return s;
  };

  // The five tool shapes the sheet must show (printed for the Swift Y3 check).
  newTurn("tell api fixes to fix the db");
  const task = await run("send_to_terminal", { sessionId: "sess-5", task: "Fix DB", objective: "fix the db", key: "enter" }, 2, "task send, objective only");
  for (const [k, v] of Object.entries(SPEC_DEFAULTS)) {
    if (task.args[k] !== v) fail(`objective only: ${k} should carry the signed default`);
  }
  newTurn("type ls in the thesis notes shell");
  const shell = await run("send_to_terminal", { sessionId: "sess-3", text: "ls", key: "enter" }, 3, "shell input");
  newTurn("press escape in linkedin posts");
  const esc = await run("send_to_terminal", { sessionId: "sess-1", text: "", key: "esc" }, 1, "esc in an idle Claude tab");
  newTurn("start an api worker");
  const spawn = await run("spawn_worker", { group: "WORK", title: "api", cwd: path.join(root, "proj"), task: "API work", objective: "line one\nline two" }, 3, "spawn is always tier 3 (phone approval key)");
  if (spawn.readBack) fail("tier 3 spawn carries no short read-back, the phone shows the full task");
  newTurn("close the thesis notes tab");
  const close = await run("close_tab", { tabId: "tab-3" }, 3, "close_tab");

  // A plain dictated send, no task: tier 2 with a read-back that quotes his words.
  newTurn("tell api fixes run the tests please");
  const dictated = await run("send_to_terminal", { sessionId: "sess-5", text: "run the tests please", key: "enter" }, 2, "plain dictated send");
  if (!dictated.readBack?.includes('"run the tests please"')) fail(`dictated send read-back quotes his words (${dictated.readBack})`);

  // Influence: inside the turn that read terminal output, text he did not say is tier 3, a spawn is tier 3.
  newTurn("check what api fixes says and answer it");
  influenced = true;
  await run("send_to_terminal", { sessionId: "sess-5", text: "yes go ahead with the migration", key: "enter" }, 3, "influenced, not dictated");
  await run("spawn_worker", { group: "WORK", title: "api", cwd: path.join(root, "proj"), task: "API work", objective: "follow up" }, 3, "influenced spawn");
  // Same turn, text he said word for word: stays below tier 3 but still asks.
  utterance = "send run the tests please to api fixes";
  await run("send_to_terminal", { sessionId: "sess-5", text: "run the tests please", key: "enter" }, 2, "influenced but dictated");
  // The next utterance resets the flag: the same undictated text is tier 2 again, and still asks.
  newTurn("tell api fixes yes go ahead with the migration");
  await run("send_to_terminal", { sessionId: "sess-5", text: "yes go ahead with the migration", key: "enter" }, 2, "influence reset next turn");

  // A fresh gate with no turn tracker has no provenance: fail closed, tier 3.
  const blind = new ApprovalGate({
    requestApproval: async (req) => { seen.push({ tool: req.tool, args: req.args, tier: req.tier, warnings: req.warnings }); return { approvalId: req.approvalId, allow: false }; },
    lookup: makeLookup(terminals),
    workerRoots: [root],
  });
  const n = seen.length;
  await blind.canUseTool("mcp__yaplord__send_to_terminal", { sessionId: "sess-5", text: "run the tests please", key: "enter" }, {});
  if (seen.length !== n + 1 || seen[n].tier !== 3) fail("no turn tracker must ask at tier 3");

  console.log(JSON.stringify([task, shell, esc, spawn, close].map(({ tool, args }) => ({ tool, args }))));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
