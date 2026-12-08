// `clusty doctor`: one line per check, ok / warn / fail, and the command that fixes it. Reads only,
// changes nothing.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, pajamaHome } from "../config.ts";
import { agentHookScript, agentHooksStatus, hooksFileFor, openCodePluginStatus } from "../hooks/agent-install.ts";
import { hooksStatus } from "../hooks/install.ts";
import { COMPILED, VERSION } from "../runtime.ts";
import { bunPtyAvailable } from "./holder.ts";
import { CLUSTY_BIN } from "./launcher.ts";
import { listHolders, onPath } from "./run.ts";
import { shimsStatus } from "./shims.ts";

export type Level = "ok" | "warn" | "fail";
export interface Check { name: string; level: Level; detail: string; fix?: string }

const exec = (file: string, args: string[], timeoutMs = 5000) => new Promise<string | null>((resolve) => {
  execFile(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (e, out) => resolve(e ? null : String(out)));
});

function pidAlive(pid: number): boolean {
  if (!(pid > 1)) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

export async function checks(o: { home?: string; userHome?: string; env?: NodeJS.ProcessEnv } = {}): Promise<Check[]> {
  const home = o.home ?? pajamaHome();
  const userHome = o.userHome ?? os.homedir();
  const env = o.env ?? process.env;
  const out: Check[] = [];

  // The compiled binary carries its own runtime, PTY and emulator: a failure there means a broken download.
  const reinstall = "reinstall clusty (curl -fsSL https://clusty.lukashellesch.com/install.sh | sh, brew reinstall clusty, or the Mac app)";
  if (COMPILED) {
    out.push({ name: "runtime", level: "ok", detail: `clusty ${VERSION} (${process.platform}-${process.arch}, bun ${process.versions.bun ?? "?"}), no node needed` });
  } else {
    const major = Number(process.versions.node.split(".")[0]);
    out.push(major >= 24 ? { name: "node", level: "ok", detail: `node ${process.versions.node}` }
      : { name: "node", level: "fail", detail: `node ${process.versions.node}, the bridge needs 24 or newer`, fix: "install Node 24 (nvm install 24 or brew install node)" });
  }

  if (COMPILED) {
    out.push(bunPtyAvailable() ? { name: "pty", level: "ok", detail: "built-in PTY available" }
      : { name: "pty", level: "fail", detail: "this build has no PTY support, agents run unwrapped", fix: reinstall });
  } else {
    try {
      await import("node-pty");
      out.push({ name: "pty", level: "ok", detail: "node-pty loads" });
    } catch (e) {
      out.push({ name: "pty", level: "fail", detail: `node-pty does not load (${String((e as Error).message).slice(0, 80)}), agents run unwrapped`, fix: "cd <bridge> && npm ci" });
    }
  }
  try {
    await import("@xterm/headless");
    out.push({ name: "emulator", level: "ok", detail: "@xterm/headless loads" });
  } catch {
    out.push({ name: "emulator", level: "fail", detail: "@xterm/headless is missing, the bridge cannot show wrapped sessions", fix: COMPILED ? reinstall : "cd <bridge> && npm ci" });
  }

  let pid = 0;
  try { pid = Number(fs.readFileSync(path.join(home, "bridge.pid"), "utf8").trim()); } catch { /* none */ }
  const sockUp = (() => { try { return fs.lstatSync(path.join(home, "hooks", "hooks.sock")).isSocket(); } catch { return false; } })();
  if (pidAlive(pid)) out.push({ name: "bridge", level: "ok", detail: `running (pid ${pid})` });
  else if (sockUp) out.push({ name: "bridge", level: "ok", detail: "running (hook socket is up)" });
  else out.push({ name: "bridge", level: "fail", detail: "not running", fix: "clusty serve (or load the LaunchAgent / systemd unit)" });
  const holders = listHolders(home);
  out.push({ name: "sessions", level: "ok", detail: `${holders.length} wrapped session(s) running` });

  for (const s of shimsStatus({ home: userHome, clusty: CLUSTY_BIN, env })) {
    if (s.state === "current") out.push({ name: `shims ${s.shell}`, level: "ok", detail: s.file });
    else if (s.state === "outdated") out.push({ name: `shims ${s.shell}`, level: "warn", detail: `${s.file} has an older clusty block`, fix: `clusty shims install --shell ${s.shell}` });
    else if (path.basename(env.SHELL ?? "") === s.shell) out.push({ name: `shims ${s.shell}`, level: "warn", detail: `no clusty block in ${s.file} (your login shell)`, fix: `clusty shims install --shell ${s.shell}` });
  }

  const sock = path.join(home, "hooks", "hooks.sock");
  const agentTarget = { node: process.execPath, script: agentHookScript(home), sock };
  const installed = (bin: string) => onPath(bin, env.PATH ?? "");
  if (installed("claude")) {
    const s = hooksStatus(path.join(userHome, ".claude", "settings.json"), { node: process.execPath, script: path.join(home, "hooks", "claude-hook.mjs"), sock });
    out.push(s.installed.length ? { name: "hooks claude", level: "ok", detail: `${s.installed.length} events` } : { name: "hooks claude", level: "warn", detail: "not installed, status comes from the screen only", fix: "clusty hooks install" });
  }
  for (const p of ["codex", "agy", "gemini"] as const) {
    if (!installed(p)) continue;
    const s = agentHooksStatus(p, hooksFileFor(p, null, userHome), agentTarget);
    out.push(s.installed.length ? { name: `hooks ${p}`, level: "ok", detail: `${s.installed.length} events` } : { name: `hooks ${p}`, level: "warn", detail: "not installed", fix: `clusty hooks install --provider ${p}` });
  }
  if (installed("opencode")) {
    const st = openCodePluginStatus(hooksFileFor("opencode", null, userHome), agentTarget);
    out.push(st === "current" ? { name: "hooks opencode", level: "ok", detail: "plugin current" } : { name: "hooks opencode", level: "warn", detail: `plugin ${st}`, fix: "clusty hooks install --provider opencode" });
  }
  if (installed("aider")) {
    const ok = fs.existsSync(agentHookScript(home));
    out.push(ok ? { name: "hooks aider", level: "ok", detail: "clusty run adds --notifications-command" } : { name: "hooks aider", level: "warn", detail: "no hook copy yet", fix: "clusty hooks install --provider codex (or any provider: it installs the shared hook copy)" });
  }
  if (installed("amp")) out.push({ name: "status amp", level: "ok", detail: "read from the terminal bell (clusty run sets AMP_FORCE_BEL)" });

  const cfg = loadConfig();
  const ts = fs.existsSync(cfg.tailscaleBin) ? await exec(cfg.tailscaleBin, ["status", "--json"]) : null;
  let state = "";
  try { state = ts ? String(JSON.parse(ts).BackendState ?? "") : ""; } catch { /* not JSON */ }
  if (cfg.relay) {
    // Relay mode is on by default: Tailscale only adds the direct path.
    const host = cfg.relay.url.replace(/^wss?:\/\//, "");
    out.push({ name: "network", level: "ok", detail: state === "Running" ? `relay ${host}, plus Tailscale direct` : `relay ${host}` });
  } else if (state === "Running") out.push({ name: "network", level: "ok", detail: "Tailscale running (relay turned off in config.json)" });
  else out.push({ name: "network", level: "fail", detail: ts === null ? `relay off and Tailscale not found at ${cfg.tailscaleBin}` : `relay off and Tailscale is ${state || "not running"}`, fix: "remove \"relay\": {\"enabled\": false} from ~/.pajama/config.json, or install and log in to Tailscale" });
  const { awayHealth, macSleepDisabled, readState } = await import("../away.ts");
  const away = readState(home);
  const health = awayHealth(away);
  if (away && health === "on") out.push({ name: "away", level: "ok", detail: `away mode on${away.lid ? ", lid closed ok" : ""}` });
  else if (away && away.platform === "mac" && away.changedLid && macSleepDisabled()) out.push({ name: "away", level: "warn", detail: "away mode ended but sleep is still disabled (pmset disablesleep 1)", fix: "clusty away off" });
  else if (away) out.push({ name: "away", level: "warn", detail: `away mode is ${health}`, fix: "clusty away off" });
  return out;
}

export async function doctor(): Promise<number> {
  const list = await checks();
  const mark: Record<Level, string> = { ok: "ok  ", warn: "warn", fail: "FAIL" };
  for (const c of list) {
    console.log(`${mark[c.level]}  ${c.name}: ${c.detail}`);
    if (c.fix && c.level !== "ok") console.log(`      fix: ${c.fix}`);
  }
  return list.some((c) => c.level === "fail") ? 1 : 0;
}
