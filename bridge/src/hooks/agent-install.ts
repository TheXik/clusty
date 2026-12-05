// `pajama hooks install|uninstall|status --provider codex|agy [--account <id>]` (ROUND8 B). The
// same safe pattern as the Claude hooks (install.ts): a hash-pinned copy of agent-hook.mjs in
// <PAJAMA_HOME>/hooks, a backup first, only Pajama's own entries added or removed, every other key
// and hook untouched, idempotent, and a different Pajama hook refuses with E_HOOKS_CONFLICT.
//
// Codex: $CODEX_HOME/hooks.json (default ~/.codex/hooks.json), Claude-like
//   {"hooks": {"<Event>": [{"hooks": [{"type": "command", "command": "...", "async": true, "timeout": 5}]}]}}
// Codex skips new hooks until they are trusted once with /hooks inside Codex (Lukáš does that).
// agy: ~/.gemini/config/hooks.json, top-level keys are hook names. Pajama owns only "pajama":
//   {"pajama": {"SessionStart": [h], "PreInvocation": [h], "PostToolUse": [{"matcher": "*", "hooks": [h]}], "Stop": [h]}}
// Both CLIs run `command` through a shell, so it is `exec '<node>' '<script>' '<sock>' <provider>`
// with paths that contain no space or quote (the bridge compares the hook's argv word by word).
// Gemini CLI ("Any terminal"): ~/.gemini/settings.json, the same Claude-like `hooks` object
// (https://geminicli.com/docs/hooks/reference/: event -> [{matcher?, hooks: [{type: "command",
// command, timeout (ms)}]}]), events BeforeTool, AfterAgent, Notification, SessionEnd.
// OpenCode: not a hook config but a plugin file, ~/.config/opencode/plugins/clusty-status.js
// (https://opencode.ai/docs/en/plugins/, global plugins), made from opencode-plugin.js.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pajamaHome } from "../config.ts";
import { PROVIDERS } from "../providers/registry.ts";
import { repoFile } from "../runtime.ts";
import { HooksError, type HookTarget, rewrite, type RewriteResult } from "./install.ts";

export type HookProvider = "codex" | "agy" | "gemini" | "opencode";
export const HOOK_PROVIDERS: readonly HookProvider[] = ["codex", "agy", "gemini", "opencode"];
/** Providers whose hooks live in a JSON `hooks` object (Claude-like matcher groups). */
type GroupedProvider = "codex" | "gemini";

export const AGENT_HOOK_SOURCE = repoFile("bridge/src/hooks/agent-hook.mjs");
const SCRIPT_NAME = "agent-hook.mjs";
/** The installed, hash-pinned copy both CLIs run. */
export const agentHookScript = (home = pajamaHome()) => path.join(home, "hooks", SCRIPT_NAME);

export function agentHookSha256(source = AGENT_HOOK_SOURCE): string {
  return crypto.createHash("sha256").update(fs.readFileSync(source)).digest("hex");
}

export function isHookProvider(v: unknown): v is HookProvider {
  return typeof v === "string" && (HOOK_PROVIDERS as readonly string[]).includes(v);
}

/** The hook config file: Codex per account folder (CODEX_HOME), agy one per machine. */
export function hooksFileFor(provider: HookProvider, accountDir: string | null, home = os.homedir()): string {
  if (provider === "codex") return path.join(accountDir ?? path.join(home, ".codex"), "hooks.json");
  if (provider === "gemini") return path.join(home, ".gemini", "settings.json");
  if (provider === "opencode") return path.join(home, ".config", "opencode", "plugins", OPENCODE_PLUGIN_NAME);
  return path.join(home, ".gemini", "config", "hooks.json");
}

/** The shell command both CLIs run. Paths were checked: absolute, no whitespace, no quote. */
export function hookCommand(provider: HookProvider, t: HookTarget): string {
  for (const p of [t.node, t.script, t.sock]) {
    if (!path.isAbsolute(p) || /[\s'"`$\\\u0000-\u001f\u007f]/.test(p)) throw new HooksError("E_UNSAFE_PATH", "node, script and socket must be absolute paths without spaces or quotes");
  }
  return `exec '${t.node}' '${t.script}' '${t.sock}' ${provider}`;
}

/** One handler. Codex: async (never waits, never decides), SessionEnd in the foreground with its 1 s cap. agy: always synchronous. */
export function agentHookEntry(provider: HookProvider, event: string, t: HookTarget): Record<string, unknown> {
  const command = hookCommand(provider, t);
  if (provider === "agy") return { type: "command", command, timeout: 5 };
  // Gemini CLI timeouts are milliseconds (default 60000).
  if (provider === "gemini") return { type: "command", command, timeout: 5000 };
  return event === "SessionEnd" ? { type: "command", command, timeout: 1 } : { type: "command", command, async: true, timeout: 5 };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Any handler that runs a Pajama agent hook (this copy or an older one). */
function mentionsPajama(h: unknown): boolean {
  return isObj(h) && typeof h.command === "string" && (h.command.includes(`/${SCRIPT_NAME}'`) || h.command.includes(`/${SCRIPT_NAME} `));
}

/** Handlers of one event list, flat or grouped (`{matcher, hooks}`). */
function handlers(list: unknown): unknown[] {
  return Array.isArray(list) ? list.flatMap((g) => (isObj(g) && Array.isArray(g.hooks) ? g.hooks : [g])) : [];
}

/** agy's "pajama" named hook as Pajama writes it. */
export function agyPajamaHook(t: HookTarget): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const ev of PROVIDERS.agy.hookEvents) {
    const h = agentHookEntry("agy", ev, t);
    out[ev] = ev === "PostToolUse" || ev === "PreToolUse" ? [{ matcher: "*", hooks: [h] }] : [h];
  }
  return out;
}

export function installAgentHooks(provider: Exclude<HookProvider, "opencode">, file: string, t: HookTarget, opts: { backup?: boolean; now?: Date } = {}): RewriteResult & { added: string[] } {
  const added: string[] = [];
  const grouped: GroupedProvider = provider === "gemini" ? "gemini" : "codex";
  const r = rewrite(file, (cfg) => {
    if (provider === "agy") {
      const want = agyPajamaHook(t);
      for (const [name, spec] of Object.entries(cfg)) {
        if (name === "pajama") continue;
        if (isObj(spec) && Object.values(spec).some((list) => handlers(list).some(mentionsPajama))) {
          throw new HooksError("E_HOOKS_CONFLICT", `${file} runs a Pajama hook under "${name}", left untouched. Remove it by hand first.`);
        }
      }
      if (cfg.pajama !== undefined) {
        if (same(cfg.pajama, want)) return false;
        throw new HooksError("E_HOOKS_CONFLICT", `${file} already has a different "pajama" hook, left untouched. Run \`pajama hooks uninstall --provider agy\` first.`);
      }
      cfg.pajama = want;
      added.push(...PROVIDERS.agy.hookEvents);
      return true;
    }
    if (cfg.hooks !== undefined && !isObj(cfg.hooks)) throw new HooksError("E_SETTINGS", `${file} has a "hooks" value that is not an object, left untouched`);
    const hooks = (cfg.hooks ?? {}) as Record<string, unknown>;
    for (const ev of PROVIDERS[grouped].hookEvents) {
      const list = hooks[ev];
      if (list !== undefined && !Array.isArray(list)) throw new HooksError("E_SETTINGS", `${file} has hooks.${ev} that is not a list, left untouched`);
      const want = agentHookEntry(grouped, ev, t);
      let ours = false;
      for (const g of (list ?? []) as unknown[]) {
        for (const h of isObj(g) && Array.isArray(g.hooks) ? g.hooks : []) {
          if (!mentionsPajama(h)) continue;
          if (same(h, want) && isObj(g) && g.matcher === undefined) { ours = true; continue; }
          throw new HooksError("E_HOOKS_CONFLICT", `${file} already has a different Pajama hook in ${ev}, left untouched. Run \`pajama hooks uninstall --provider ${grouped}\` first.`);
        }
      }
      if (ours) continue;
      hooks[ev] = [...((list ?? []) as unknown[]), { hooks: [want] }];
      added.push(ev);
    }
    if (!added.length) return false;
    cfg.hooks = hooks;
    return true;
  }, { ...opts, create: true, noClaudeWarnings: true });
  return { ...r, added };
}

export function uninstallAgentHooks(provider: Exclude<HookProvider, "opencode">, file: string, opts: { backup?: boolean; now?: Date } = {}): RewriteResult & { removed: number } {
  let removed = 0;
  const r = rewrite(file, (cfg) => {
    if (provider === "agy") {
      // Only our own named hook, and only when it really runs the Pajama hook.
      if (!isObj(cfg.pajama) || !Object.values(cfg.pajama).some((list) => handlers(list).some(mentionsPajama))) return false;
      removed = Object.values(cfg.pajama).reduce<number>((n, list) => n + handlers(list).filter(mentionsPajama).length, 0);
      delete cfg.pajama;
      return true;
    }
    if (!isObj(cfg.hooks)) return false;
    const hooks = cfg.hooks;
    for (const [ev, list] of Object.entries(hooks)) {
      if (!Array.isArray(list)) continue;
      let touched = false;
      const next: unknown[] = [];
      for (const g of list) {
        if (!isObj(g) || !Array.isArray(g.hooks) || !g.hooks.some(mentionsPajama)) { next.push(g); continue; }
        const keep = g.hooks.filter((h) => !mentionsPajama(h));
        removed += g.hooks.length - keep.length;
        touched = true;
        if (keep.length) next.push({ ...g, hooks: keep });
      }
      if (!touched) continue;
      if (next.length) hooks[ev] = next;
      else delete hooks[ev];
    }
    if (!removed) return false;
    if (!Object.keys(hooks).length) delete cfg.hooks;
    return true;
  }, { ...opts, noClaudeWarnings: true });
  return { ...r, removed };
}

/** Which events carry Pajama's exact hook, and which a different Pajama hook. */
export function agentHooksStatus(provider: Exclude<HookProvider, "opencode">, file: string, t: HookTarget): { file: string; installed: string[]; other: string[] } {
  let cfg: Record<string, unknown> = {};
  try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { file, installed: [], other: [] }; }
  const installed: string[] = [];
  const other: string[] = [];
  const lists = provider === "agy" ? (isObj(cfg?.pajama) ? cfg.pajama : {}) : (isObj(cfg?.hooks) ? cfg.hooks : {});
  for (const ev of PROVIDERS[provider].hookEvents) {
    const hs = handlers(lists[ev]);
    if (hs.some((h) => same(h, agentHookEntry(provider, ev, t)))) installed.push(ev);
    else if (hs.some(mentionsPajama)) other.push(ev);
  }
  return { file, installed, other };
}

// ---------- OpenCode plugin ----------

export const OPENCODE_PLUGIN_SOURCE = repoFile("bridge/src/hooks/opencode-plugin.js");
export const OPENCODE_PLUGIN_NAME = "clusty-status.js";
const OPENCODE_MARK = "// Clusty status plugin for OpenCode";

/** The plugin text with the node, hook copy and socket paths filled in (checked like hookCommand). */
export function renderOpenCodePlugin(t: HookTarget, source = OPENCODE_PLUGIN_SOURCE): string {
  hookCommand("opencode", t);
  return fs.readFileSync(source, "utf8").replace("__CLUSTY_NODE__", t.node).replace("__CLUSTY_SCRIPT__", t.script).replace("__CLUSTY_SOCK__", t.sock);
}

/** Writes the plugin file. Identical = no change. A file there that is not Clusty's is never replaced. */
export function installOpenCodePlugin(file: string, t: HookTarget): { changed: boolean; file: string } {
  const want = renderOpenCodePlugin(t);
  let cur: string | null = null;
  try { cur = fs.readFileSync(file, "utf8"); } catch { /* none */ }
  if (cur === want) return { changed: false, file };
  if (cur !== null && !cur.startsWith(OPENCODE_MARK)) throw new HooksError("E_HOOKS_CONFLICT", `${file} exists and is not Clusty's plugin, left untouched`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, want, { mode: 0o644 });
  fs.renameSync(tmp, file);
  return { changed: true, file };
}

export function uninstallOpenCodePlugin(file: string): { changed: boolean; file: string } {
  let cur: string;
  try { cur = fs.readFileSync(file, "utf8"); } catch { return { changed: false, file }; }
  if (!cur.startsWith(OPENCODE_MARK)) return { changed: false, file };
  fs.unlinkSync(file);
  return { changed: true, file };
}

export function openCodePluginStatus(file: string, t: HookTarget): "current" | "outdated" | "absent" {
  let cur: string;
  try { cur = fs.readFileSync(file, "utf8"); } catch { return "absent"; }
  if (!cur.startsWith(OPENCODE_MARK)) return "absent";
  return cur === renderOpenCodePlugin(t) ? "current" : "outdated";
}
