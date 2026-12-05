// Reads the Swift case from stdin and checks it with the bridge's own code (bridge/src/server/auth.ts).
import { parseDialog } from "../../../bridge/src/server/dialog.ts";
import {
  approveMessage, authMessage, checkPairMac, fromB64, macMessage, pairingSas, verifyApproval, verifyP256,
} from "../../../bridge/src/server/auth.ts";

let input = "";
for await (const chunk of process.stdin) input += chunk;
const c = JSON.parse(input);

let failures = 0;
function check(ok: boolean, name: string): void {
  console.log(`${ok ? "PASS" : "FAIL"} bridge: ${name}`);
  if (!ok) failures++;
}

const p = c.pair;
const secret = Buffer.from(c.s, "base64url");
const keys = { pubkey: fromB64(p.pubkey), approvalPubkey: fromB64(p.approvalPubkey), watchApprovalPubkey: fromB64(p.watchApprovalPubkey) };
const stdB64 = /^[A-Za-z0-9+/]+={0,2}$/;
check(p.t === "pair" && p.id === "pair" && typeof p.name === "string", "pair frame has t, id, name");
check([p.pubkey, p.approvalPubkey, p.watchApprovalPubkey].every((k: string) => stdB64.test(k) && fromB64(k).length === 65 && fromB64(k)[0] === 4),
  "three keys are standard base64 of 65-byte X9.63");
check(new Set([p.pubkey, p.approvalPubkey, p.watchApprovalPubkey]).size === 3, "three keys differ");
check(secret.length === 32 && secret.toString("base64url") === c.s, "QR s round-trips");
check(checkPairMac(secret, keys, p.mac), "pair mac verifies (HMAC over the 195 raw key bytes)");
check(pairingSas(c.fp, keys, secret) === c.sas, `SAS equal on both sides (${c.sas})`);

check(authMessage(c.nonce, c.fp, c.deviceId) === c.authMsg, "auth signature input identical");
check(verifyP256(keys.pubkey, c.authMsg, c.authSig), "auth signature (DER) verifies with the auth key");
check(!verifyP256(keys.approvalPubkey, c.authMsg, c.authSig), "auth signature fails with the approval key");

const actionBytes = Buffer.from(c.actionBytesB64, "base64");
const device = { approvalPubkey: p.approvalPubkey, watchApprovalPubkey: p.watchApprovalPubkey };
check(approveMessage(c.approvalId, actionBytes, true) === c.approveMsg, "approve(allow) signature input identical");
check(approveMessage(c.approvalId, actionBytes, false) === c.denyMsg, "approve(deny) signature input identical");
check(verifyApproval(device, "approval", 3, c.approvalId, actionBytes, true, c.approveSig), "approval signature verifies (tier 3, approval key)");
check(verifyApproval(device, "approval", 1, c.approvalId, actionBytes, false, c.denySig), "deny signature verifies");
check(!verifyApproval(device, "approval", 3, c.approvalId, actionBytes, false, c.approveSig), "allow signature cannot be replayed as deny");
check(verifyApproval(device, "watch", 2, c.approvalId, actionBytes, true, c.watchSig), "watch key signature verifies at tier 2");
check(!verifyApproval(device, "watch", 3, c.approvalId, actionBytes, true, c.watchSig), "watch key refused at tier 3");
check(verifyP256(keys.approvalPubkey, c.approveMsg, c.approveRawSigB64Url), "raw r||s base64url signature verifies too");

check(macMessage(c.challengeId, c.macNonce, "clipboard.get") === c.macMsg, "mac.challenge signature input identical");
check(verifyP256(keys.approvalPubkey, c.macMsg, c.macSig), "mac.challenge signature verifies with the approval key");

for (const f of c.frameRows) {
  const h = parseDialog((f.rows as string[]).join("\n"))?.hash ?? null;
  check(h === f.hash, `${f.name}: dialog hash over the Swift rows equals the bridge's (${String(h).slice(0, 12)})`);
}
check(c.frameRows.some((f: any) => f.hash), "at least one fixture is a real dialog");

// Start Claude frames as the bridge's handler reads them (server.ts tab.create, claude.start).
const tc = c.tabCreateClaude;
check(tc?.t === "tab.create" && tc.claude === true && tc.command === undefined && typeof tc.id === "string",
  "tab.create carries claude:true as a JSON boolean and never a command with it");
const cs = c.claudeStart;
check(cs?.t === "claude.start" && typeof cs.id === "string" && typeof cs.sessionId === "string"
  && Object.keys(cs).sort().join(",") === "id,sessionId,t", "claude.start frame is exactly {t, id, sessionId}");
// ROUND4: resume rides as a JSON boolean, only when asked. An older bridge's handlers ignore unknown keys.
const cr = c.claudeResume;
check(cr?.t === "claude.start" && cr.resume === true && cr.account === "work" && typeof cr.sessionId === "string",
  "claude.start with resume carries resume:true as a JSON boolean");
const tr = c.tabCreateResume;
check(tr?.t === "tab.create" && tr.claude === true && tr.resume === true && tr.command === undefined,
  "tab.create with resume carries claude:true and resume:true, never a command");

// Yap Lord thread requests, validated the way server.ts reads them and run against the real ThreadStore.
{
  const { ThreadStore } = await import("../../../agent/src/thread.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const okBefore = (b: unknown) => b === undefined || (Number.isInteger(Number(b)) && Number(b) >= 1);
  const okLimit = (l: unknown) => l === undefined || (Number.isInteger(Number(l)) && Number(l) >= 1 && Number(l) <= 200);
  for (const [name, f] of [["newest page", c.historyLatest], ["older page", c.historyOlder]] as const) {
    check(f?.t === "agent.history" && typeof f.id === "string" && okBefore(f.before) && okLimit(f.limit),
      `agent.history ${name} passes the server's before/limit checks`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-verify-thread-"));
  try {
    const store = new ThreadStore(dir);
    for (let i = 0; i < 50; i++) store.append({ kind: "agent", text: `a${i}` });
    const older = store.history(c.historyOlder.before, c.historyOlder.limit);
    check(older.items.length === 40 && older.items.at(-1)?.seq === 40 && older.more === false,
      "Swift older-page frame selects the items before its seq in the real ThreadStore");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const [name, f] of [["agent.active", c.agentActive], ["agent.reset", c.agentReset]] as const) {
    check(f?.t === name && Object.keys(f).sort().join(",") === "id,t", `${name} frame is exactly {t, id}`);
  }
  check(c.agentSay?.t === "agent.say" && typeof c.agentSay.text === "string" && c.agentSay.source === "phone",
    "agent.say frame carries text and source phone");
}

// Takeover (ROUND7 Part B): the accept signatures with policy.js takeoverMessage and verifyP256, then every
// Swift-made request through the real TakeoverManager and a fake Clusty extension that checks each CDP
// command against the extension's own policy.js.
{
  const tk = c.takeover ?? {};
  const { takeoverMessage, TakeoverManager } = await import("../../../bridge/src/takeover/manager.ts");
  check(takeoverMessage(tk.acceptId, tk.acceptOrigin, tk.acceptTabId, tk.acceptExpiresAt, false) === tk.acceptMsg, "takeover.accept signature input identical");
  check(takeoverMessage(tk.acceptId, tk.acceptOrigin, tk.acceptTabId, tk.acceptExpiresAt, true) === tk.sharedMsg, "takeover.accept shared signature input identical");
  check(verifyP256(keys.approvalPubkey, tk.acceptMsg, tk.acceptSig), "takeover.accept signature verifies with the approval key");
  check(verifyP256(keys.approvalPubkey, tk.sharedMsg, tk.sharedSig), "accept-shared signature verifies with the approval key");
  check(!verifyP256(keys.approvalPubkey, tk.sharedMsg, tk.acceptSig) && !verifyP256(keys.approvalPubkey, tk.acceptMsg, tk.sharedSig),
    "a plain accept signature can't be used as shared, or the other way round");
  check(!verifyP256(keys.approvalPubkey, tk.acceptMsg, tk.acceptWatchSig), "the watch key cannot accept a takeover");
  check(!verifyP256(keys.approvalPubkey, takeoverMessage("other-id", tk.acceptOrigin, tk.acceptTabId, tk.acceptExpiresAt, false), tk.acceptSig), "an accept signature is bound to its takeover id");
  check(!verifyP256(keys.approvalPubkey, takeoverMessage(tk.acceptId, "https://evil.example", tk.acceptTabId, tk.acceptExpiresAt, false), tk.acceptSig), "an accept signature is bound to its origin");
  check(!verifyP256(keys.approvalPubkey, takeoverMessage(tk.acceptId, tk.acceptOrigin, 8, tk.acceptExpiresAt, false), tk.acceptSig), "an accept signature is bound to its tab");
  check(!verifyP256(keys.approvalPubkey, takeoverMessage(tk.acceptId, tk.acceptOrigin, tk.acceptTabId, tk.acceptExpiresAt + 1, false), tk.acceptSig), "an accept signature is bound to its expiresAt");
  check(tk.acceptMsg === `pajama-takeover-v1|${tk.acceptId}|${tk.acceptOrigin}|${tk.acceptTabId}|${tk.acceptExpiresAt}|accept` && /\|\d+\|accept$/.test(tk.acceptMsg),
    "the signed bytes carry expiresAt as a plain decimal integer");
  check(tk.accept?.shared === undefined && tk.acceptShared?.shared === true, "takeover.accept carries shared:true only after the confirm");

  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-verify-takeover-"));
  process.env.PAJAMA_HOME = path.join(root, "home");
  const { initLog } = await import("../../../bridge/src/log.ts");
  initLog({ echo: false });
  const { fakeExtension } = await import("./takeover-fixture-ext.ts");
  const { fileURLToPath } = await import("node:url");
  const policy: any = await import(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../chrome/clusty-takeover/policy.js"));
  try {
    const sock = path.join(root, "t.sock");
    const tokenPath = path.join(root, "takeover", "bridge.token");
    const phone = { deviceId: "dev1", authed: true, ws: { readyState: 1, bufferedAmount: 0, send: (_b: Buffer, _o: unknown, cb?: () => void) => cb?.() }, send: () => {} };
    let anySig = false;
    const m = new TakeoverManager({ verifyAccept: (_v, message, sig) => anySig || verifyP256(keys.approvalPubkey, message, String(sig)), eligible: () => true, viewers: () => [phone] },
      { sockPath: sock, tokenPath, focusDelayMs: 5, idleMs: 60_000, offersPerMin: 1000, checkPeer: async () => null });
    await m.start();
    const cdpCalls: { method: string; ok: boolean }[] = [];
    let otherDebugger = false;
    const ext = await fakeExtension(sock, tokenPath, () => ({ tabId: 7, origin: "https://accounts.example.com", title: "Sign in", otherDebugger }),
      (x: any) => { const ok = policy.INPUT_METHODS.includes(x.method) && policy.inputAllowed(x.method, x.params); cdpCalls.push({ method: x.method, ok }); return ok; });
    const live = (f: any, id: string) => ({ ...f, id });
    // The Swift accept frame carries a placeholder signature: the real one is checked above, and a bad one burns the id.
    const o = await m.offer({ via: "cli" });
    const refused = await m.handle(phone as never, live(tk.accept, o.id)).then(() => "", (e: any) => e.code);
    check(refused === "E_TAKEOVER_SIG", "takeover.accept with a wrong signature is refused by the real manager");
    const o2 = await m.offer({ via: "cli" });
    const other = await m.handle(phone as never, { ...tk.accept, id: o2.id, sig: tk.acceptSig }).then(() => "", (e: any) => e.code);
    check(other === "E_TAKEOVER_SIG", "an accept signature for one takeover does not accept another");
    // Another debugger on the tab: the plain accept from Swift is refused and the id stays valid for the shared one.
    otherDebugger = true;
    const o3 = await m.offer({ via: "cli" });
    anySig = true; // the signature itself is proven above, from here on the frames are under test
    const plain = await m.handle(phone as never, live(tk.accept, o3.id)).then(() => "", (e: any) => e.code);
    check(plain === "E_TAKEOVER_OTHER_DEBUGGER", "a plain accept of a tab another debugger holds is refused");
    const r = await m.handle(phone as never, live(tk.acceptShared, o3.id));
    check(r.id === o3.id && typeof r.endsAt === "number", "the shared accept from Swift then starts that same takeover");
    // Taps and scrolls map through the geometry of the last frame, so one frame comes first, like in Chrome.
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0, 40, 0, 64, 0x03]), Buffer.alloc(40, 7)]);
    ext.send({ t: "frame", sid: o3.id, data: jpeg.toString("base64"), meta: { deviceWidth: 800, deviceHeight: 600, offsetTop: 0, pageScaleFactor: 1 } });
    await new Promise((res) => setTimeout(res, 30));
    for (const f of tk.inputs ?? []) {
      const before = cdpCalls.length;
      let err = "";
      try { await m.handle(phone as never, live(f, o3.id)); } catch (e: any) { err = `${e.code}: ${e.message}`; }
      const sent = cdpCalls.slice(before);
      check(!err && sent.length > 0 && sent.every((x) => x.ok), `${f.t}${f.name ? " " + f.name : ""} from Swift passes the manager and policy.js (${err || sent.map((x) => x.method).join(", ")})`);
    }
    const done = await m.handle(phone as never, live(tk.done, o3.id)).then(() => true, () => false);
    check(done && !Object.values(m.states()).includes("active"), "takeover.done from Swift ends the takeover");
    m.stop();
    ext.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// ROUND8 B and C: provider and brain frames from Swift, read with the bridge's and agent's own code.
{
  const pv = c.providers ?? {};
  const { PROVIDER_IDS, providersHello, isProviderId, providerCommand } = await import("../../../bridge/src/providers/registry.ts");
  const { availability, BrainKeys, parseBrainChoice } = await import("../../../agent/src/brains.ts");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  check(JSON.stringify(JSON.parse(pv.providersHello ?? "null")) === JSON.stringify(providersHello([...PROVIDER_IDS])),
    "the hello.machine.providers the Swift checks decode is exactly what the bridge's providersHello sends");
  // How server.ts reads tab.create and agent.start: an allowlisted provider, never claude:true or a command with it.
  for (const [name, f] of [["tab.create codex", pv.tabCreateCodex], ["tab.create agy", pv.tabCreateAgy]] as const) {
    check(f?.t === "tab.create" && isProviderId(f.provider) && f.claude === undefined && f.command === undefined
      && (f.resume === undefined || f.resume === true) && (f.account === undefined || typeof f.account === "string"),
      `${name}: provider from the allowlist, no claude, no command, resume a JSON boolean`);
  }
  for (const [name, f] of [["agent.start", pv.agentStart], ["agent.start bare", pv.agentStartBare]] as const) {
    check(f?.t === "agent.start" && typeof f.sessionId === "string" && isProviderId(f.provider) && f.provider !== "claude"
      && (f.resume === undefined || f.resume === true), `${name}: sessionId and an allowlisted provider other than claude`);
  }
  check(providerCommand(pv.agentStart.provider, null, { resume: pv.agentStart.resume }) === "codex resume --last",
    "agent.start resume for Codex is typed as `codex resume --last` by the bridge");
  check(pv.brainGet?.t === "agent.brain.get" && Object.keys(pv.brainGet).sort().join(",") === "id,t", "agent.brain.get is {t, id}");
  const set = parseBrainChoice({ provider: pv.brainSet?.provider, model: pv.brainSet?.model });
  const def = parseBrainChoice({ provider: pv.brainSetDefault?.provider, model: pv.brainSetDefault?.model });
  check(pv.brainSet?.t === "agent.brain.set" && set.provider === "openai" && set.model === "gpt-6.1-terra",
    "agent.brain.set from Swift passes the agent's parseBrainChoice");
  check(def.provider === "gemini" && def.model === "gemini-3.8-flash", "agent.brain.set without a model gets the agent's default");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pajama-brain-keys-"));
  try {
    const real = { current: { provider: "claude", model: "claude-haiku-5-5" }, available: availability(new BrainKeys(dir), { provider: "claude", model: "claude-haiku-5-5" }) };
    const swift = JSON.parse(pv.brainGetReply ?? "null");
    const strip = (x: any) => ({ ...x, available: x.available.map((a: any) => ({ ...a, keyFile: a.keyFile === undefined ? undefined : "<file>" })) });
    check(JSON.stringify(strip(swift)) === JSON.stringify(strip(real)),
      "the agent.brain.get reply the Swift checks decode matches the agent's availability() (key file path aside)");
    check(real.available.every((a: any) => !JSON.stringify(a).includes(dir) || a.keyFile?.startsWith(dir)), "availability never carries anything but the key file path");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

process.exit(failures === 0 ? 0 : 1);
