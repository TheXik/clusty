// clusty (alias: pajama) serve | pair | devices [ls|rm <id>] | install | account | usage | hooks
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import tls from "node:tls";
import QRCode from "qrcode";
import { ensureDir, loadConfig, paths } from "./config.ts";
import { killSwitch, LABEL, removePidFile, runningBridge, writePidFile } from "./kill.ts";
import { audit, fatal, initLog, installFatalHandlers, log } from "./log.ts";
import { AccountError, addAccount, installStatusLine, labelAccount, listAccounts, listAllAccounts, MAIN_ACCOUNT, removeAccount, resolveAccount, settingsFor, statusLineCommand } from "./accounts.ts";
import { HooksError, hooksStatus, installHookCopy, installHooks, uninstallHooks } from "./hooks/install.ts";
import { AGENT_HOOK_SOURCE, agentHookScript, agentHooksStatus, hooksFileFor, installAgentHooks, installOpenCodePlugin, isHookProvider, openCodePluginStatus, uninstallAgentHooks, uninstallOpenCodePlugin } from "./hooks/agent-install.ts";
import { DeviceRegistry } from "./server/devices.ts";
import { activePairing, activeRelayPairing, codeMatches, createPairing, createRelayPairing, readPending, readRelayStatus, writeDecision } from "./server/pairing.ts";
import { b64u32, deleteRooms, loadStaticKey } from "./server/relay.ts";
import { buildPairUrl, fromHex } from "../../relay/client/src/index.ts";
import type { Device } from "./server/devices.ts";
import { BridgeServer } from "./server/server.ts";
import { installHost } from "./takeover/install.ts";
import { cliRequest } from "./takeover/link.ts";
import { tailscaleSelf } from "./server/tailscale.ts";
import { ensureCert } from "./server/tls.ts";
import { wantsHelp } from "./help.ts";


function usage(code = 1): never {
  console.log(`First time? Run \`clusty setup\`: it sets up your terminal, starts the bridge and shows the pairing QR.

usage:
  clusty setup [--yes] [--mode any|iterm2|tmux] [--no-pair] [--no-service]
                               guided setup: picks the mode for your terminal, installs the shims and
                               the hooks of the agent CLIs it finds, starts the bridge at login, pairs
                               (--yes takes every default, safe to run again)
  clusty serve                 run the bridge (through the Clusty relay, plus direct WSS on the
                               Tailscale IP when Tailscale is up)
  clusty pair [--show-url] [--direct]
                               print a one-time pairing QR (valid 5 min): through the relay,
                               --direct for the Tailscale QR
  clusty devices [ls]          list paired devices
  clusty devices rm <id>       revoke a device
  clusty kill                  revoke ALL devices, cancel pairing, stop the bridge
  clusty install               write the LaunchAgent plist (does not load it)
  clusty tmux-server           start the bridge's tmux server with Clusty's own tmux config
                               (clusty-tmux.service runs it, never reads ~/.tmux.conf)
  clusty account list          list Claude and Codex accounts (main is ~/.claude and ~/.codex)
  clusty account add <id> [--label <text>] [--provider claude|codex]
                               create ~/.claude-accounts/<id> with the usage status line, or a Codex home
                               ~/.codex-accounts/<id> (CODEX_HOME)
  clusty account label <id> <label>
                               set an account's label, main included
  clusty account remove <id>   unregister (keeps the folder and its login)
  clusty usage install         add the usage status line to ~/.claude/settings.json (backs it up first)
  clusty hooks install|uninstall|status [--provider claude|codex|agy|gemini|opencode] [--account <id>]
                               Pajama's status hooks only (backup first): Claude settings.json,
                               Codex $CODEX_HOME/hooks.json, agy ~/.gemini/config/hooks.json,
                               Gemini CLI ~/.gemini/settings.json, OpenCode plugins/clusty-status.js
  clusty run [--group <name>] [--] <agent> [args]
                               run an agent CLI in any terminal so the phone sees it (the shims do this),
                               --group (or env CLUSTY_GROUP) puts it in that tab group, created if missing
  clusty config backend [iterm2|tmux|pty|auto]
                               show or set which terminal the bridge reads (restart the bridge to switch)
  clusty attach <id>           join a running session from another terminal (Ctrl-\ detaches)
  clusty ls                    list running sessions
  clusty shims install|uninstall|status [--shell zsh,bash,fish]
                               shell functions for claude, codex, gemini, agy, cursor-agent, aider,
                               opencode and amp in your rc files (marker block, backup first)
  clusty away [--lid] [--for 2h]
                               keep the computer awake while you are away (--lid: also with the lid
                               closed, asks for the admin password on macOS). away off | away status
  clusty doctor                check node, the bridge, shims, hooks and the network, print fixes
  clusty takeover install [--user-data-dir <dir>]
                               copy Clusty Takeover into ~/.pajama/takeover, pin the phones' keys, write the
                               native host manifest (never edits Chrome prefs)
  clusty takeover offer [--tab <id>] [--reason sign_in|captcha|two_factor|other] [--allow <origin>]...
                               offer a Chrome tab to the phone (default: the active tab)

pajama is an alias of clusty, every command works with either name.
Settings: ~/.pajama/config.json (remoteHosts, autoTrust, workerRoots, userName, speechLanguages,
quietHoursTimeZone, monitorDir, relay), all optional. \`"relay": {"enabled": false}\` turns the relay off.`);
  process.exit(code);
}

async function serve(): Promise<void> {
  // A crash at any point lands in bridge.log, not only on stderr (launchd and Clusty show just "code 1").
  installFatalHandlers();
  let server: BridgeServer;
  try {
    initLog();
    const cfg = loadConfig();
    server = new BridgeServer({ config: cfg });
    await server.start();
  } catch (e) {
    fatal("startup failed", e);
    return;
  }
  writePidFile(); // lets `pajama kill` stop a hand-started bridge
  const paired = new DeviceRegistry().liveIds().size;
  const via = server.relay ? (server.fp ? "through the relay and Tailscale" : "through the relay") : "over Tailscale";
  console.log(paired
    ? `Clusty is running, phones connect ${via}. ${paired} phone(s) paired.`
    : `Clusty is running. Next: install the Clusty app on your phone, then run \`clusty pair\` in another terminal and scan the QR.`);
  const shutdown = async () => {
    log.info("shutting down");
    removePidFile();
    await server.stop().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function serverUp(ip: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = tls.connect({ host: ip, port, rejectUnauthorized: false, timeout: 2000 }, () => { s.destroy(); resolve(true); });
    s.on("error", () => resolve(false));
    s.on("timeout", () => { s.destroy(); resolve(false); });
  });
}

/** Clears the screen AND the scrollback (iTerm2 honours ESC[3J), so the QR is gone from history. */
function clearScreen(): void {
  if (process.stdout.isTTY) {
    try { process.stdout.write("\x1b[H\x1b[2J\x1b[3J"); } catch { /* terminal gone */ }
  }
}

async function askLine(question: string, untilS: number): Promise<string> {
  if (!process.stdin.isTTY) {
    console.log(`${question} (stdin is not a terminal, refusing)`);
    return "";
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ms = Math.max(1000, untilS * 1000 - Date.now());
  try {
    return await rl.question(question, { signal: AbortSignal.timeout(ms) });
  } catch {
    return "";
  } finally {
    rl.close();
  }
}

/** True when a bridge looks up: its pid file names a live process, or its hook socket exists. */
function bridgeLikelyUp(): boolean {
  if (runningBridge()) return true;
  try { return fs.lstatSync(paths.hookSock).isSocket(); } catch { return false; }
}

/** `pair`: the v2 relay QR (relay mode is on by default), --direct or the relay turned off: the v1 Tailscale QR. */
async function pair(showUrl: boolean, direct: boolean): Promise<void> {
  const cfg = loadConfig();
  if (cfg.relay && !direct) return pairRelay(cfg.relay.url, showUrl);
  let self;
  try {
    self = await tailscaleSelf(cfg.tailscaleBin);
  } catch (e) {
    console.log(direct
      ? "`clusty pair --direct` needs Tailscale on this computer, and it is not available. Run `clusty pair` to pair through the relay."
      : "The relay is turned off in ~/.pajama/config.json and Tailscale is not available, so a phone has no way in. Remove `\"relay\": {\"enabled\": false}` or set up Tailscale.");
    console.log(`(${String((e as Error)?.message ?? e).slice(0, 160)})`);
    process.exitCode = 1;
    return;
  }
  const cert = ensureCert(self.dnsName, self.ip);
  const before = new Set(new DeviceRegistry().devices.map((d) => d.deviceId));
  const { url, exp } = createPairing({ host: self.dnsName, ip: self.ip, port: cfg.port, fp: cert.fp });
  const cleanup = onPairExit();
  await showQr(url, showUrl);
  console.log(`Bridge: ${self.dnsName} (${self.ip}):${cfg.port}  cert sha256 ${cert.fp.slice(0, 16)}...`);
  if (!(await serverUp(self.ip, cfg.port))) console.log("Note: `pajama serve` is not running, start it before scanning.");
  await confirmPairing(exp, () => !!activePairing(), before, cleanup);
}

/**
 * Relay pairing (docs/relay-protocol.md section 7): writes pid, s and exp for the running server, which
 * claims the room. The QR is shown only once the relay admitted that claim. The confirmation is the same
 * as v1: the phone shows the code, you type it here.
 */
async function pairRelay(relayUrl: string, showUrl: boolean): Promise<void> {
  if (!bridgeLikelyUp()) {
    console.log("The Clusty bridge is not running on this computer. Start it with `clusty serve` (keep it running), then run `clusty pair` again.");
    process.exitCode = 1;
    return;
  }
  const before = new Set(new DeviceRegistry().devices.map((d) => d.deviceId));
  const rs = loadStaticKey().publicKey;
  const p = createRelayPairing(relayUrl);
  const cleanup = onPairExit();
  console.log("Opening a pairing room on the relay...");
  const until = Date.now() + 15_000;
  let st = readRelayStatus(p.pid);
  while (!st && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    st = readRelayStatus(p.pid);
  }
  if (st?.state !== "ready") {
    cleanup.run();
    console.log(st
      ? `The relay did not open the pairing room: ${st.error ?? "unknown error"}. Check the internet connection and try again.`
      : "No answer from the bridge. Restart `clusty serve` (an older bridge may have the relay off), then run `clusty pair` again.");
    process.exitCode = 1;
    return;
  }
  await showQr(buildPairUrl({ relay: relayUrl, rs, pid: p.pid, s: p.s, exp: p.exp }), showUrl);
  console.log(`Relay: ${relayUrl}  bridge key ${Buffer.from(rs).toString("hex").slice(0, 16)}...`);
  await confirmPairing(p.exp, () => !!activeRelayPairing() && readRelayStatus(p.pid)?.state !== "error", before, cleanup);
}

/** Removes the QR and the secret on exit, and refuses anything still waiting for the Mac. */
function onPairExit(): { run: () => void; decided: (sas: string) => void } {
  let decided: string | null = null;
  const cleanup = () => {
    fs.rmSync(paths.pairPng, { force: true });
    fs.rmSync(paths.pairing, { force: true });
    // Anything still waiting is refused, never left for the server to guess.
    const p = readPending();
    if (p && p.sas !== decided) writeDecision(p.sas, false);
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, () => {
      cleanup();
      if (sig !== "SIGHUP") { clearScreen(); console.log("Pairing cancelled."); }
      process.exit(130);
    });
  }
  return { run: cleanup, decided: (sas) => { decided = sas; } };
}

async function showQr(url: string, showUrl: boolean): Promise<void> {
  console.log(await QRCode.toString(url, { type: "terminal", small: true, errorCorrectionLevel: "M" }));
  ensureDir(paths.home);
  await QRCode.toFile(paths.pairPng, url, { width: 512, errorCorrectionLevel: "M" });
  fs.chmodSync(paths.pairPng, 0o600);
  console.log("Install the Clusty app on your phone, open it and scan this QR code.");
  console.log(`(Also saved as an image: ${paths.pairPng})`);
  if (showUrl) console.log(url);
}

/** Waits for the server's pending request, asks for the phone's code, reports the result. */
async function confirmPairing(exp: number, secretActive: () => boolean, before: Set<string>, cleanup: { run: () => void; decided: (sas: string) => void }): Promise<void> {
  console.log("Waiting for the phone (5 min)...");

  // Swallow anything typed while waiting, so a stray "y" + Enter cannot answer the SAS prompt.
  const drain = () => {};
  if (process.stdin.isTTY) { process.stdin.on("data", drain); process.stdin.resume(); }
  let answered = false;
  while (Math.floor(Date.now() / 1000) <= exp) {
    await new Promise((r) => setTimeout(r, 300));
    const p = readPending();
    if (p && !answered) {
      // The secret is spent now. Wipe the QR from screen and scrollback before anything else.
      fs.rmSync(paths.pairPng, { force: true });
      clearScreen();
      // The Mac never shows the code: you type what the PHONE shows, so you must really compare,
      // and nothing typed while waiting (a stray "y") can ever match a 6-digit code.
      console.log(p.via === "relay" ? `Pairing request from "${p.name}" through the relay.` : `Pairing request from "${p.name}" (Tailscale node ${p.node || "?"}).`);
      process.stdin.off("data", drain);
      const typed = await askLine("Type the 6-digit code shown on the phone (anything else refuses): ", p.exp);
      const yes = codeMatches(typed, p.sas);
      if (!yes) console.log("Code does not match, pairing refused.");
      cleanup.decided(p.sas);
      writeDecision(p.sas, yes);
      answered = true;
      continue;
    }
    if (answered && !readPending()) break; // the server finished
    if (!answered && !secretActive() && !p) break; // consumed and refused (bad MAC), cancelled or expired
  }
  process.stdin.off("data", drain);
  process.stdin.pause();
  cleanup.run();
  clearScreen();
  const added = new DeviceRegistry().devices.filter((d) => !before.has(d.deviceId));
  if (added.length) {
    const d = added[added.length - 1];
    console.log(`Paired "${d.name}" as ${d.deviceId}`);
  } else {
    console.log(answered ? "Pairing refused." : "Pairing expired.");
    process.exitCode = 1;
  }
}

async function devices(args: string[]): Promise<void> {
  const reg = new DeviceRegistry();
  const sub = args[0] ?? "ls";
  if (sub === "ls") {
    if (!reg.devices.length) { console.log("No paired devices."); return; }
    for (const d of reg.devices) {
      const seen = reg.lastSeen(d.deviceId);
      const state = reg.expired(d, seen) ? "  EXPIRED" : (!d.nodeId && !d.relay) || !d.approvalPubkey || !d.watchApprovalPubkey ? "  LEGACY (re-pair)" : "";
      console.log(`${d.deviceId}  ${d.name}  ${d.relay ? "relay" : "direct"}  paired ${d.createdAt}${seen ? `  seen ${seen}` : ""}${state}`);
    }
    return;
  }
  if (sub === "rm" && args[1]) {
    const d = reg.remove(args[1]);
    if (!d) { console.error("No single device matches that id."); process.exitCode = 1; return; }
    audit("device.removed", { deviceId: d.deviceId, via: "cli" });
    console.log(`Revoked ${d.deviceId} (${d.name}). A running bridge drops its connections at once.`);
    if (d.relay) {
      const n = await deleteRelayRooms([d]);
      console.log(n ? "Its relay room is deleted." : "Its relay room could not be reached now, it expires at the relay after 30 idle days.");
    }
    return;
  }
  usage();
}

/** Best effort `deleteRoom` for revoked relay devices (spec section 6), 5 s at most. Returns how many went. */
async function deleteRelayRooms(list: Device[]): Promise<number> {
  const rooms = [];
  for (const d of list) {
    if (!d.relay) continue;
    try { rooms.push({ url: d.relay.url, room: fromHex(d.relay.roomId), pid: b64u32(d.relay.pid, 16) }); } catch { /* unusable record */ }
  }
  if (!rooms.length) return 0;
  try { return await deleteRooms(loadStaticKey(), rooms); } catch { return 0; }
}

function account(args: string[]): void {
  const sub = args[0] ?? "list";
  try {
    if (sub === "list" || sub === "ls") {
      for (const a of listAllAccounts()) {
        const def = a.id === MAIN_ACCOUNT ? "~/.claude and ~/.codex (defaults, no CLAUDE_CONFIG_DIR or CODEX_HOME)" : "";
        console.log(`${a.id}  ${a.provider ?? "claude"}  ${a.label}  ${a.dir ?? def}`);
      }
      return;
    }
    if (sub === "add" && args[1]) {
      const i = args.indexOf("--label");
      const pi = args.indexOf("--provider");
      const provider = pi > 0 ? args[pi + 1] : undefined;
      if (pi > 0 && !provider) usage();
      const { account: a, next } = addAccount(args[1], i > 0 ? args[i + 1] : undefined, { provider });
      audit("account.added", { account: a.id, provider: a.provider ?? "claude", via: "cli" });
      if (a.provider === "codex") {
        console.log(`Added Codex account ${a.id} (${a.label}) at ${a.dir}.`);
        console.log("One step left, done by you (Pajama never logs in). Run this and sign in with ChatGPT:");
      } else {
        console.log(`Added ${a.id} (${a.label}) at ${a.dir}, status line set.`);
        console.log("One step left, done by you (Pajama never logs in). Run this, then /login in Claude:");
      }
      console.log(`  ${next}`);
      return;
    }
    if (sub === "label" && args[1] && args[2]) {
      const a = labelAccount(args[1], args.slice(2).join(" "));
      audit("account.labeled", { account: a.id, via: "cli" });
      console.log(`${a.id} is now labeled "${a.label}".`);
      return;
    }
    if ((sub === "remove" || sub === "rm") && args[1]) {
      if (args[1] === MAIN_ACCOUNT) { console.error("main is built in and cannot be removed."); process.exitCode = 1; return; }
      const a = removeAccount(args[1]);
      if (!a) { console.error("No account with that id."); process.exitCode = 1; return; }
      audit("account.removed", { account: a.id, via: "cli" });
      console.log(`Unregistered ${a.id}. Kept ${a.dir} and its login: delete them yourself if you want them gone.`);
      return;
    }
  } catch (e) {
    if (e instanceof AccountError) { console.error(e.message); process.exitCode = 1; return; }
    throw e;
  }
  usage();
}

/** `pajama usage install`: the status line for `main` in ~/.claude/settings.json, only that key. */
function usageCmd(args: string[]): void {
  if (args[0] !== "install") usage();
  const file = settingsFor(listAccounts()[0]);
  try {
    const r = installStatusLine(file, statusLineCommand(MAIN_ACCOUNT), { backup: true });
    audit("usage.install", { account: MAIN_ACCOUNT, changed: r.changed });
    if (!r.changed) console.log(`${r.file} already has the Pajama status line, nothing changed.`);
    else console.log(`Added statusLine to ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}. Nothing else changed.`);
  } catch (e) {
    if (e instanceof AccountError) { console.error(e.message); process.exitCode = 1; return; }
    throw e;
  }
}

/** `pajama hooks install|uninstall|status [--account <id>]` (ROUND7 item 1). Only Pajama's hook entries. */
function hooksCmd(args: string[]): void {
  const sub = args[0];
  if (sub !== "install" && sub !== "uninstall" && sub !== "status") usage();
  const i = args.indexOf("--account");
  const id = i > 0 ? args[i + 1] : undefined;
  if (i > 0 && !id) usage();
  const pi = args.indexOf("--provider");
  const provider = pi > 0 ? args[pi + 1] : "claude";
  if (pi > 0 && !provider) usage();
  if (provider !== "claude") return agentHooksCmd(sub, provider, id);
  try {
    const account = resolveAccount(id);
    const file = settingsFor(account);
    const target = { node: process.execPath, script: paths.hookScript, sock: paths.hookSock };
    if (sub === "status") {
      const s = hooksStatus(file, target);
      console.log(`${s.file}: ${s.installed.length ? `installed for ${s.installed.join(", ")}` : "not installed"}${s.other.length ? `, a different Pajama hook in ${s.other.join(", ")}` : ""}`);
      return;
    }
    if (sub === "install") {
      // Claude runs a hash-pinned copy in PAJAMA_HOME, never the git working tree.
      const copy = installHookCopy(paths.hookScript);
      const r = installHooks(file, target, { backup: true });
      console.log(`Hook copy at ${copy.file} (sha256 ${copy.sha256.slice(0, 16)}...).`);
      audit("hooks.install", { account: account.id, changed: r.changed, events: r.added });
      if (!r.changed) console.log(`${r.file} already has the Pajama hooks, nothing changed.`);
      else console.log(`Added Pajama hooks (${r.added.join(", ")}) to ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}. Nothing else changed.`);
      for (const w of r.warnings) console.log(`Note: ${w}`);
      if (r.changed) console.log("Claude Code picks them up in new sessions (restart running ones). The bridge listens on " + paths.hookSock);
      return;
    }
    const r = uninstallHooks(file, { backup: true });
    audit("hooks.uninstall", { account: account.id, changed: r.changed, removed: r.removed });
    console.log(r.changed ? `Removed ${r.removed} Pajama hook(s) from ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}. Nothing else changed.` : `${r.file} has no Pajama hooks, nothing changed.`);
  } catch (e) {
    if (e instanceof AccountError || e instanceof HooksError) { console.error(e.message); process.exitCode = 1; return; }
    throw e;
  }
}

/** `pajama hooks ... --provider codex|agy` (ROUND8 B): the same rules, the CLI's own hook file. */
function agentHooksCmd(sub: string, provider: string, id: string | undefined): void {
  if (!isHookProvider(provider)) { console.error("E_UNKNOWN_PROVIDER: hooks exist for claude, codex, agy, gemini and opencode (aider gets its hook from `clusty run`)"); process.exitCode = 1; return; }
  try {
    const target = { node: process.execPath, script: agentHookScript(), sock: paths.hookSock };
    if (provider === "opencode") {
      // OpenCode: a plugin file, not a hook config. No accounts.
      const file = hooksFileFor("opencode", null);
      if (sub === "status") { console.log(`${file}: ${openCodePluginStatus(file, target)}`); return; }
      if (sub === "install") {
        const copy = installHookCopy(agentHookScript(), AGENT_HOOK_SOURCE);
        const r = installOpenCodePlugin(file, target);
        audit("hooks.install", { provider, changed: r.changed });
        console.log(`Hook copy at ${copy.file}. ${r.changed ? `Wrote the Clusty plugin to ${r.file}, new OpenCode sessions load it.` : `${r.file} is already current, nothing changed.`}`);
        return;
      }
      const r = uninstallOpenCodePlugin(file);
      audit("hooks.uninstall", { provider, changed: r.changed });
      console.log(r.changed ? `Removed ${r.file}.` : `${r.file} is not Clusty's plugin or is gone, nothing changed.`);
      return;
    }
    const account = resolveAccount(id, {}, provider === "gemini" ? "gemini" : provider);
    const file = hooksFileFor(provider, account.dir);
    if (sub === "status") {
      const s = agentHooksStatus(provider, file, target);
      console.log(`${s.file}: ${s.installed.length ? `installed for ${s.installed.join(", ")}` : "not installed"}${s.other.length ? `, a different Pajama hook in ${s.other.join(", ")}` : ""}`);
      return;
    }
    if (sub === "install") {
      // Both CLIs run a hash-pinned copy in PAJAMA_HOME, never the git working tree.
      const copy = installHookCopy(agentHookScript(), AGENT_HOOK_SOURCE);
      const r = installAgentHooks(provider, file, target, { backup: true });
      console.log(`Hook copy at ${copy.file} (sha256 ${copy.sha256.slice(0, 16)}...).`);
      audit("hooks.install", { provider, account: account.id, changed: r.changed, events: r.added });
      if (!r.changed) console.log(`${r.file} already has the Pajama hooks, nothing changed.`);
      else console.log(`Added Pajama hooks (${r.added.join(", ")}) to ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}. Nothing else changed.`);
      if (r.changed && provider === "codex") console.log("Codex skips new hooks until you trust them: start codex, run /hooks and trust the Pajama entries. New sessions pick them up.");
      if (r.changed && provider === "agy") console.log("agy picks them up in new sessions (restart running ones).");
      if (r.changed && provider === "gemini") console.log("The Gemini CLI picks them up in new sessions. /hooks inside it lists them.");
      return;
    }
    const r = uninstallAgentHooks(provider, file, { backup: true });
    audit("hooks.uninstall", { provider, account: account.id, changed: r.changed, removed: r.removed });
    console.log(r.changed ? `Removed ${r.removed} Pajama hook(s) from ${r.file}${r.backup ? `, backup at ${r.backup}` : ""}. Nothing else changed.` : `${r.file} has no Pajama hooks, nothing changed.`);
  } catch (e) {
    if (e instanceof AccountError || e instanceof HooksError) { console.error(e.message); process.exitCode = 1; return; }
    throw e;
  }
}

async function install(): Promise<void> {
  // The same plist `clusty setup` writes and loads: node + cli.ts in a checkout, the binary alone when compiled.
  const { currentLaunchAgent, launchAgentPath } = await import("./setup.ts");
  const plistPath = launchAgentPath();
  ensureDir(paths.logs);
  const plist = currentLaunchAgent();
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.writeFileSync(plistPath, plist, { mode: 0o644 });
  console.log(`Wrote ${plistPath} (not loaded).`);
  console.log(`Load it later with: launchctl bootstrap gui/$(id -u) ${plistPath}`);
  console.log("Note: launchd also loads every plist in ~/Library/LaunchAgents at the next login. Delete it to keep it off.");
  console.log("First start under launchd triggers a macOS Automation prompt (node -> iTerm2) for the cookie request.");
}

/** `pajama takeover install|offer` (docs/ROUND7.md Part B). */
async function takeoverCmd(args: string[]): Promise<void> {
  const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i > 0 ? args[i + 1] : undefined; };
  if (args[0] === "install") {
    let r;
    try { r = installHost({ userDataDir: opt("--user-data-dir") }); } catch (e) { console.error(`Install failed: ${(e as Error).message}`); process.exitCode = 1; return; }
    audit("takeover.install", { manifest: r.manifest, keys: r.keys.length });
    console.log(`Wrote ${r.manifest}`);
    console.log(`Installed the native host and the extension in ${path.dirname(r.extensionDir)} (0700), host sha256 ${r.hostSha256.slice(0, 16)}...`);
    console.log(`Pinned ${r.keys.length} phone approval key(s): ${r.keys.join(", ")}`);
    console.log("Chrome prefs were not touched. Load the extension once, by hand:");
    console.log("  1. Open chrome://extensions and switch on Developer mode (top right).");
    console.log(`  2. Click "Load unpacked", press Cmd+Shift+G and paste ${r.extensionDir}`);
    console.log(`  3. Check that the card shows ID ${r.extensionId}. Any other id cannot reach the bridge.`);
    console.log("After pairing another phone, run this again and click reload on the extension card.");
    console.log("Then keep `pajama serve` running. Test with: pajama takeover offer --reason sign_in");
    return;
  }
  if (args[0] === "offer") {
    const tab = opt("--tab");
    const reason = opt("--reason") ?? "sign_in";
    const allow: string[] = [];
    args.forEach((a, i) => { if (a === "--allow" && args[i + 1]) allow.push(args[i + 1]); });
    if (tab !== undefined && !/^\d+$/.test(tab)) { console.error("--tab takes a Chrome tab id (a number)."); process.exitCode = 1; return; }
    if (!["sign_in", "captcha", "two_factor", "other"].includes(reason)) { console.error("--reason is sign_in, captcha, two_factor or other."); process.exitCode = 1; return; }
    try {
      const r = await cliRequest(path.join(paths.home, "takeover.sock"), {
        t: "offer", ...(tab !== undefined ? { tabId: Number(tab) } : {}), reason, ...(allow.length ? { allow } : {}),
      });
      console.log(`Offered ${String(r.site)} (${String(r.origin)}) as ${String(r.id)}, valid until ${new Date(Number(r.expiresAt)).toLocaleTimeString()}.${r.otherDebugger ? " Another tool drives this tab: the phone must confirm sharing control." : ""}`);
    } catch (e) {
      console.error(`Offer failed: ${(e as Error).message}`);
      process.exitCode = 1;
    }
    return;
  }
  usage();
}

const [cmd, ...rest] = process.argv.slice(2);
if (wantsHelp(cmd, rest)) usage(0);
switch (cmd) {
  case "serve": await serve(); break;
  case "pair": await pair(rest.includes("--show-url"), rest.includes("--direct")); break;
  case "devices": await devices(rest); break;
  case "install": await install(); break;
  case "tmux-server": {
    // clusty-tmux.service runs this: the bridge's tmux server with the socket and the config the
    // bridge itself uses (Clusty's pajama.conf by default), never the user's ~/.tmux.conf.
    const cfg = loadConfig();
    const { TmuxBackend } = await import("./tmux/backend.ts");
    try {
      await new TmuxBackend({ socket: cfg.tmuxSocket, config: cfg.tmuxConf, bin: cfg.tmuxBin }).run(["new-session", "-d", "-s", "main"]);
    } catch (e) { console.error(`clusty tmux-server: ${(e as Error).message}`); process.exitCode = 1; }
    break;
  }
  case "config": { const { configCmd } = await import("./backendcmd.ts"); process.exitCode = configCmd(rest); break; }
  case "setup": {
    const { setupCmd } = await import("./setup.ts");
    try {
      process.exitCode = await setupCmd(rest, {
        pair: () => pair(false, false),
        hooks: (args) => hooksCmd(args),
        bridgeUp: bridgeLikelyUp,
        pairedCount: () => new DeviceRegistry().liveIds().size,
      });
    } catch (e) { console.error(`clusty setup: ${(e as Error).message}`); process.exitCode = 1; }
    break;
  }
  case "account": account(rest); break;
  case "usage": usageCmd(rest); break;
  case "hooks": hooksCmd(rest); break;
  // Normally bin/clusty sends these straight to the light entry, this keeps `node src/cli.ts run` working.
  case "run": case "attach": case "ls": case "shims": case "doctor": {
    const { main } = await import("./pty/main.ts");
    process.exitCode = await main([cmd, ...rest]);
    break;
  }
  case "takeover": await takeoverCmd(rest); break;
  case "away": {
    const { awayCmd } = await import("./away.ts");
    try { process.exitCode = await awayCmd(rest); } catch (e) { console.error(`clusty away: ${(e as Error).message}`); process.exitCode = 1; }
    break;
  }
  case "kill": {
    // Relay rooms are deleted after the local revoke and stop: the kill switch never waits on the network first.
    const relayDevs = new DeviceRegistry().devices.filter((d) => d.relay);
    const r = killSwitch();
    console.log(`Revoked ${r.revoked} device(s).${r.launchAgentRemoved ? " LaunchAgent unloaded." : ""}${r.stoppedPid ? ` Stopped bridge pid ${r.stoppedPid}.` : ""}`);
    if (!r.launchAgentRemoved && !r.stoppedPid) console.log("No running bridge found (nothing to stop).");
    if (relayDevs.length) {
      const n = await deleteRelayRooms(relayDevs);
      console.log(`Deleted ${n} of ${relayDevs.length} relay room(s).${n < relayDevs.length ? " The rest expire at the relay after 30 idle days." : ""}`);
    }
    for (const e of r.errors) console.error(`FAILED ${e}`);
    if (r.errors.length) process.exitCode = 1;
    console.log("To use Pajama again: `pajama pair`. If you use the LaunchAgent:");
    console.log(`  launchctl enable gui/$(id -u)/${LABEL} && launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${LABEL}.plist`);
    break;
  }
  default: usage();
}
