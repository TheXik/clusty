// Golden JSON fixtures for the v1 wire protocol and the v2 relay vectors, shared by every client.
// Swift (ios/) and Kotlin (android/) decode the same files, so a shape change on the bridge shows up in
// both test suites. Run from the repo root with Node 24 (type stripping, no npm install needed):
//
//   node protocol-fixtures/generate.ts
//
// Frames come from the bridge's own renderer (bridge/src/iterm2/ansi.ts bufferToFrame) fed with the real
// Claude Code dialog captures in bridge/test/fixtures, and the dialog hash from bridge/src/server/dialog.ts.
// Approval bytes use the agent gate's stableStringify (copied below, agent/src/gate.ts imports the agent
// SDK at runtime). Everything else follows PLAN.md "Protocol v1" and the bridge's message builders.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bufferToFrame } from "../bridge/src/iterm2/ansi.ts";
import { parseDialog } from "../bridge/src/server/dialog.ts";

const root = path.dirname(new URL(import.meta.url).pathname);
const write = (rel: string, data: unknown) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
  console.log(`wrote ${rel}`);
};

/** agent/src/gate.ts stableStringify: sorted keys, no whitespace, undefined dropped. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).sort().filter((k) => obj[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
const actionBytes = (tool: string, args: Record<string, unknown>) => Buffer.from(`pajama-action-v1\n${tool}\n${stableStringify(args)}`, "utf8");
const sha256hex = (b: Buffer | string) => crypto.createHash("sha256").update(b).digest("hex");

// ---- server -> client messages ----------------------------------------------------------------

const machine = { id: "5318aec52581d563", name: "Mac" };
const session = (id: string, extra: Record<string, unknown>) => ({ id, title: "", cwd: "/Users/alex/code/acme", job: "zsh", cols: 120, rows: 40, claude: null, kind: "shell", remoteMachine: null, ...extra });
const tree = {
  t: "tree",
  machine,
  groups: [
    { id: "g1", name: "SERVER", color: "#32d74b", collapsed: false, tabIds: ["t1"], windowId: "w1", parentId: null },
    { id: "g2", name: "Billing", color: "#0a84ff", collapsed: false, tabIds: ["t2"], windowId: "w1", parentId: "g1" },
    { id: "g3", name: "tmux", color: null, collapsed: false, tabIds: [], windowId: "tmux" },
  ],
  tabs: [
    { id: "t1", title: "api tests", groupId: "g1", windowId: "w1", index: 0, sessions: [
      session("s1", { job: "2.1.330", kind: "claude", claude: { status: "working", detail: "Running npm test" }, provider: "claude", model: "claude-opus-5-5",
        account: { id: "main", label: "Personal", plan: "Max 5x", color: "#eb5963" } }),
      session("s1b", { title: "logs" }),
    ] },
    { id: "t2", title: "billing", groupId: "g2", windowId: "w1", index: 1, sessions: [
      session("s2", { job: "claude", kind: "claude", claude: { status: "waiting", detail: "Allow Bash?" }, provider: "claude", model: null, name: "My billing pane" }),
    ] },
    { id: "t3", title: "~", groupId: null, windowId: "w1", index: 2, sessions: [
      session("s3", { claude: { status: "some-future-status" }, provider: 42 }),
    ] },
  ],
};

const approvals = [
  ["send_to_terminal", { job: "claude", key: "enter", kind: "claude", sessionId: "s1", tabId: "t1", task: "Run the tests", text: "yes, run them", waiting: false, statusOk: true }, 2],
  ["spawn_worker", { group: "WORK", title: "api", cwd: "/Users/alex/code/acme/api", prompt: "line one\nline two", task: "API work", objective: "fix the db" }, 2],
  ["close_tab", { tabId: "t3", jobs: ["zsh"] }, 3],
  ["send_to_terminal", { sessionId: "s1", tabId: "t1", text: "ls‮", key: "enter", kind: "shell", job: "zsh", waiting: false, extra: { nested: true } }, 3],
] as const;

const approvalMessages = approvals.map(([tool, args, tier], i) => {
  const bytes = actionBytes(tool, args as Record<string, unknown>);
  const approvalId = `ap_fixture_${i + 1}`;
  return {
    name: `agent.approval ${tool} #${i + 1}`,
    message: { t: "agent.approval", approvalId, tool, summary: `Fixture ${i + 1}`, action: { tool, args }, actionBytesB64: bytes.toString("base64"),
      expiresAt: 1_800_000_060_000, tier, warnings: tier === 3 ? ["Text goes to a shell"] : [], utterance: "fixture", influencedByTerminalOutput: false },
    expect: {
      approvalId, tool, tier,
      actionSha256: sha256hex(bytes),
      approveMessageAllow: `pajama-approve-v1|${approvalId}|${sha256hex(bytes)}|true`,
      approveMessageDeny: `pajama-approve-v1|${approvalId}|${sha256hex(bytes)}|false`,
      // Keys the sheet can't show faithfully (Allow must be blocked when non-empty).
      unshown: i === 3 ? ["extra"] : [],
      hiddenChars: i === 3,
    },
  };
});

const server = [
  { name: "hello", message: { t: "hello", nonce: "bm9uY2Utb25l", serverVersion: "0.9.0", machine: { ...machine, os: "darwin", backend: "iterm2", features: ["resume", "groups.nest"], providers: [{ id: "claude", label: "Claude", accounts: true }] }, brain: { provider: "claude", model: "claude-haiku-5-5" } },
    expect: { nonce: "bm9uY2Utb25l", machineName: "Mac", features: ["resume", "groups.nest"] } },
  { name: "tree with nested groups and tolerant fields", message: tree,
    expect: { groups: 3, tabs: 3, subGroupOf: { g2: "g1" }, defaultColorFor: "g3", statuses: { t1: "working", t2: "waiting", t3: null }, sessionName: { s2: "My billing pane" } } },
  { name: "auth ok", message: { t: "ok", id: "auth", sessionToken: "tok_123", expiresAt: 1_800_000_600_000 }, expect: { id: "auth", sessionToken: "tok_123" } },
  { name: "snapshot ok", message: { t: "ok", id: "r1", groups: tree.groups, tabs: tree.tabs }, expect: { id: "r1", tabs: 3 } },
  { name: "pair ok", message: { t: "ok", id: "pair", deviceId: "dev_7f3a9c21" }, expect: { deviceId: "dev_7f3a9c21" } },
  { name: "err with code", message: { t: "err", id: "r7", error: "the tab changed", code: "E_TARGET_CHANGED" }, expect: { id: "r7", message: "the tab changed", code: "E_TARGET_CHANGED" } },
  { name: "notice", message: { t: "notice", level: "warn", text: "Screen Recording permission is off" }, expect: { text: "Screen Recording permission is off" } },
  { name: "agent.status", message: { t: "agent.status", state: "thinking", detail: "Reading", brain: { provider: "claude", model: "x" } }, expect: { state: "thinking" } },
  { name: "agent.msg", message: { t: "agent.msg", role: "agent", text: "Done.", speak: true, seq: 4 }, expect: { text: "Done." } },
  { name: "agent.approval.cancel", message: { t: "agent.approval.cancel", approvalId: "ap_fixture_1", reason: "timeout" }, expect: { approvalId: "ap_fixture_1" } },
  { name: "unknown type", message: { t: "usage", accounts: [] }, expect: { unknown: true } },
  ...approvalMessages,
];
write("v1/server-messages.json", server);

// ---- frames from the bridge renderer -----------------------------------------------------------

const fixtures = new URL("../bridge/test/fixtures/", import.meta.url);
const frames = [];
for (const name of ["claude-bash-dialog.real.txt", "claude-edit-dialog.real.txt", "claude-spoof-output.real.txt"]) {
  let text = fs.readFileSync(new URL(name, fixtures), "utf8");
  if (text.endsWith("\n")) text = text.slice(0, -1);
  const rows = text.split("\n");
  const contents = rows.map((t, i) => ({ text: t, style: i % 2 ? [{ fgStandard: 2, bold: true, repeats: 4 }, { repeats: 4000 }] : [] }));
  const buf = { contents, cursor: { x: 0, y: rows.length - 1 } };
  const screen = contents.map((l) => l.text.replace(/\u0000/g, " ")).join("\n");
  frames.push({ name, message: { t: "frame", sessionId: "s", ...bufferToFrame(buf, 400) }, expect: { plainRows: screen.split("\n"), dialogHash: parseDialog(screen)?.hash ?? null } });
}
write("v1/frames.json", frames);

// ---- client -> server requests (exact objects the bridge expects) ------------------------------

write("v1/client-requests.json", [
  { name: "snapshot", json: { t: "snapshot" } },
  { name: "subscribe", json: { t: "subscribe", sessionId: "s1" } },
  { name: "input", json: { t: "input", sessionId: "s1", text: "npm test" } },
  { name: "key", json: { t: "key", sessionId: "s1", key: "shift-tab" } },
  { name: "tab.create claude", json: { t: "tab.create", id: "r2", claude: true, groupId: "g1" } },
  { name: "tab.close", json: { t: "tab.close", id: "r3", tabId: "t3" } },
  { name: "claude.start", json: { t: "claude.start", id: "r4", sessionId: "s3" } },
  { name: "agent.approve", json: { t: "agent.approve", id: "r5", approvalId: "ap_fixture_1", allow: true, sig: "MEUCIQ", key: "approval" } },
  { name: "auth", json: { t: "auth", id: "auth", deviceId: "dev_7f3a9c21", sig: "MEUCIQ" } },
]);

// ---- pairing and relay vectors -----------------------------------------------------------------

write("v1/pairing.json", {
  source: "PLAN.md Clarifications, pinned in bridge/test/auth.test.ts",
  fp: "ab".repeat(32),
  pubkey: "04" + "01".repeat(64), approvalPubkey: "04" + "02".repeat(64), watchApprovalPubkey: "04" + "04".repeat(64),
  secretHex: "03".repeat(32), s: "AwMD".repeat(10) + "AwM",
  mac: "UPzOrsMfWUb5+3hs03yuOhIEGk+0rFxZaUu84JWz6P4=", sas: "778606",
  authMessage: { nonce: "n0", deviceId: "dev1", expect: `pajama-auth-v1|n0|${"ab".repeat(32)}|dev1` },
});

write("relay/vectors.json", {
  source: "docs/relay-protocol.md section 12, pinned in relay/client/test/keys.test.ts",
  inputs: { bridgeStaticSecret: "11".repeat(32), phoneStaticSecret: "22".repeat(32), pid: "33".repeat(16), s: "44".repeat(32), roomSecret: "55".repeat(32), admissionNonce: "66".repeat(32) },
  expect: {
    rs: "7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13",
    phoneStatic: "0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20",
    roomId: "c8e4afa0c918d56531344ae6ea1a7779d33380c839003811a559b3aa980b3566",
    bridgeVerifier: "4cfc93c46ddcd414aee58ac612bd1dda73fcb7fe994bb44354ce4c068560b425",
    pairVerifier: "6b156e643a9853398b76fa839e476c05bd06776cedaac0878133e4cd2a4830e4",
    phoneVerifier: "0b6fb49df1715544714279dd1437a08bebc98fc3143f966e306e57bac542a045",
    pushEncKey: "1184af6bead076d89bebe5ced27e547176be5e69386e7c9eee9d7c51643ea08a",
    collapseKey: "37f2b0363e4fd5e375032c4007dc62b9a27f7e9dd4cf6a4f55e15eb71e5fa3ff",
    admitMessagePhone: "000f636c757374792f76322061646d6974000570686f6e650020" + "66".repeat(32) + "0020c8e4afa0c918d56531344ae6ea1a7779d33380c839003811a559b3aa980b3566",
    admitSignaturePhone: "00dfffb1ca72d94f5a4cfbfd7e241cc9c5f89af4fd98a2394223ca180b4cfa63e5db48c2cb49e57e4730a551c31be456456bd9799a1ba82ae8b0b1bf7f0f4f09",
    pairMac: { name: "Test iPhone", pubkey: "04" + "01".repeat(64), approvalPubkey: "04" + "02".repeat(64), watchApprovalPubkey: "04" + "04".repeat(64), mac: "FOkmVcECbDu0zZoM0a6jUdPR7k7wMpSz4NfyNrstkgg=" },
    sas: { h: "77".repeat(32), code: "715799" },
    push: { plaintext: "{\"title\":\"A terminal needs you\",\"body\":\"Tab 2\"}", nonce: "88".repeat(12), ct: "AoiIiIiIiIiIiIiIiD8NgynK6AtcDZjhHtIxCh9oscpUKmEOJ7n1hiJDxvjfMuFy5JS-Br2JQEdAXSIFx8u8fbR1_e-vDU0V3xvlrQ" },
    collapseId: { key: "done:session-1", id: "BwnpkIjTECj8yAnui3szoA" },
  },
  cacophonyXK: {
    source: "haskell-cryptography/cacophony vectors/cacophony.txt, Noise_XK_25519_ChaChaPoly_SHA256",
    prologue: "4a6f686e2047616c74",
    initStatic: "e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1",
    initEphemeral: "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a",
    respStatic: "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893",
    respEphemeral: "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b",
    initRemoteStatic: "31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62",
    handshakeHash: "cefffc5d1074126cc980ebfe902587ff36ba61dc77d4447ebe0f96dc22ae59d7",
    messages: [
      ["4c756477696720766f6e204d69736573", "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c7944a3785af283c991bab613473804356ef6931f83acf64f99c274b93570857cfc5e"],
      ["4d757272617920526f746862617264", "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088433a4534805fa9fe4eb8343ace6609160c767ad9b832e8eea1d9b7a2111818dd"],
      ["462e20412e20486179656b", "5d8e67b9c1b8e36f5dc674bc5cd2ce243fb5d1710fa57de0370da7cc979015398eaad94603b05498ba9a613d2fd923dcaa6fd4288dfd8d70f419bf737efb4cd37f5da37ebb728849318c82"],
      ["4361726c204d656e676572", "3205e1265f809505e6edc092839d3156745d2abafbfd946b261e41"],
      ["4a65616e2d426170746973746520536179", "470bcb1ae099555ff0d729500df550418d6ee5149d9e40bd2f4c6b3d263cc818d5"],
      ["457567656e2042f6686d20766f6e2042617765726b", "d7187ed9d217ba6e91cf596e4871012ccedf7b5bed0d4cb8f7affb020fa17a95a23371e0f6"],
    ],
  },
});
