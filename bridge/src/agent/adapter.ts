// Implements Yap Lord's TerminalControl on top of the bridge's iTerm2 client.
// Every input is checked again here (defense in depth), and thrown messages are short fixed
// strings. Terminal contents and iTerm2 error text only go to opts.log.
import type { CreateTabOptions, Key, SendOptions, TerminalControl, TerminalTab, TerminalTree } from "../../../agent/src/types.ts";
import { TargetChangedError } from "../../../agent/src/types.ts";
import { shellJoin } from "../../../agent/src/sanitize.ts";
import type { TerminalBackend } from "../backend.ts";
import { cleanLabel, type TreeTab } from "../terminal/types.ts";
import { keyBytes } from "../keys.ts";
import { Provenance } from "./provenance.ts";

export interface TerminalControlOptions {
  /** Scope mode: only groups with these names, their tabs and tabs this adapter created are visible. */
  onlyGroups?: string[];
  log?: (msg: string) => void;
  /** Claude and tmux checks (tests inject a fake). */
  provenance?: Pick<Provenance, "isClaude" | "isClaudeFresh" | "tmuxTabs">;
}

export const GROUP_COLORS: Record<string, string> = {
  red: "#e5484d",
  orange: "#f76b15",
  yellow: "#ffc53d",
  green: "#30a46c",
  blue: "#0090ff",
  purple: "#8e4ec6",
  pink: "#d6409f",
  gray: "#8b8d98",
};

export const MAX_SEND_TEXT = 4000;
export const MAX_COMMAND = 8192;
export const MAX_READ_LINES = 500;

// C0 (tab, newline and ESC included), DEL, C1, and the Unicode line and paragraph separators.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const ARGV0_RE = /^[A-Za-z0-9._\/+-]+$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

/** A thrown message that is safe to show to the model. */
class ControlError extends Error {}

function fail(msg: string): never {
  throw new ControlError(msg);
}

export function groupColorHex(color: unknown): string {
  if (color === undefined || color === null || color === "") return GROUP_COLORS.gray!;
  if (typeof color !== "string") fail("invalid color");
  const c = color.trim().toLowerCase();
  if (Object.hasOwn(GROUP_COLORS, c)) return GROUP_COLORS[c]!;
  if (HEX_RE.test(c)) return c;
  fail("invalid color");
}

export function createTerminalControl(iterm: TerminalBackend, opts: TerminalControlOptions = {}): TerminalControl {
  const log = opts.log ?? (() => {});
  const scope = opts.onlyGroups ? new Set(opts.onlyGroups) : null;
  /** Tabs this adapter opened. In scope mode they are visible even when ungrouped. */
  const created = new Set<string>();

  /** Runs an iTerm2 call and replaces whatever it throws with a fixed message. */
  async function call<T>(failMsg: string, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      log(`${failMsg}: ${String((e as Error)?.message ?? e)}`);
      fail(failMsg);
    }
  }

  function groupInScope(groupId: string | null): boolean {
    if (!scope) return true;
    if (groupId === null) return false;
    const g = iterm.findGroup(groupId);
    return !!g && scope.has(g.name);
  }

  function tabInScope(tab: TreeTab): boolean {
    if (!scope) return true;
    return created.has(tab.id) || groupInScope(tab.groupId);
  }

  function knownTab(tabId: unknown): TreeTab {
    const tab = typeof tabId === "string" ? iterm.findTab(tabId) : undefined;
    if (!tab) fail("unknown tab");
    if (!tabInScope(tab)) fail("out of scope");
    return tab;
  }

  function knownSession(sessionId: unknown): string {
    if (typeof sessionId !== "string" || !iterm.findSession(sessionId)) fail("unknown session");
    const tab = iterm.tree.tabs.find((t) => t.sessions.some((s) => s.id === sessionId));
    if (!tab || !tabInScope(tab)) fail("out of scope");
    return sessionId;
  }

  function knownGroup(groupId: unknown): string {
    if (typeof groupId !== "string" || !iterm.findGroup(groupId)) fail("unknown group");
    if (!groupInScope(groupId)) fail("out of scope");
    return groupId;
  }

  const provenance = opts.provenance ?? new Provenance(iterm, { log: opts.log });

  /** Uncached re-check right before bytes go out to a tab that was approved as Claude. */
  async function freshClaude(sid: string, so?: SendOptions): Promise<void> {
    if (!so?.requireClaude) return;
    if (!(await provenance.isClaudeFresh(sid))) {
      opts.log?.(`pre-send check: ${sid} is no longer verified Claude, refused`);
      throw new TargetChangedError();
    }
  }

  /**
   * The cached tree has job null when that session's read failed in the last relist (a timeout on
   * a loaded Mac). Ask once more for that session only. Still null on failure, so the agent sees
   * kind "other" and the gate keeps tier 3.
   */
  async function freshJob(sid: string): Promise<string | null> {
    try {
      const [j] = await iterm.sessionVars(sid, ["jobName"], 5000);
      return typeof j === "string" && j ? cleanLabel(j, 60) : null;
    } catch (e) {
      opts.log?.(`job read failed for ${sid}: ${(e as Error).message}`);
      return null;
    }
  }

  async function mapTab(t: TreeTab): Promise<TerminalTab> {
    return {
      id: t.id,
      title: t.title,
      groupId: t.groupId,
      windowId: t.windowId,
      index: t.index,
      sessions: await Promise.all(t.sessions.map(async (s) => {
        const job = s.job ?? (await freshJob(s.id));
        return {
          id: s.id,
          title: s.title,
          cwd: s.cwd ?? undefined,
          job: job ?? undefined,
          claude: s.claude,
          // The agent treats a session as Claude Code only when this is true.
          claudeVerified: await provenance.isClaude(s.id, job),
        };
      })),
    };
  }

  return {
    async listTree(): Promise<TerminalTree> {
      const tree = iterm.tree;
      const tabs = tree.tabs.filter(tabInScope);
      const groups = tree.groups.filter((g) => !scope || scope.has(g.name));
      const tmuxTabs = await provenance.tmuxTabs();
      return {
        groups: groups.map((g) => ({
          id: g.id,
          name: g.name,
          color: g.color ?? undefined,
          collapsed: g.collapsed,
          tabIds: [...g.tabIds],
          // Unknown counts as tmux: tmux groups get their names from a program-writable option.
          tmux: tmuxTabs === null || g.tabIds.some((id) => tmuxTabs.has(id)),
        })),
        tabs: await Promise.all(tabs.map(mapTab)),
      };
    },

    async readScreenText(sessionId: string, lines: number): Promise<string> {
      const sid = knownSession(sessionId);
      const raw = Math.floor(Number(lines));
      const n = Number.isFinite(raw) ? Math.max(1, Math.min(MAX_READ_LINES, raw)) : MAX_READ_LINES;
      const rows = iterm.findSession(sid)?.rows ?? 0;
      const text = (await call("read failed", () => iterm.trailingLines(sid, n + rows))).map((l) => l.text);
      let end = text.length;
      while (end > 0 && !text[end - 1]!.trim()) end--;
      return text.slice(Math.max(0, end - n), end).join("\n");
    },

    async sendText(sessionId: string, text: string, so?: SendOptions): Promise<void> {
      const sid = knownSession(sessionId);
      if (typeof text !== "string") fail("invalid text");
      if (text.length > MAX_SEND_TEXT) fail("text too long");
      if (CONTROL_RE.test(text)) fail("text has control characters");
      await freshClaude(sid, so);
      await call("send failed", () => iterm.sendText(sid, text));
    },

    async sendKey(sessionId: string, key: Key, so?: SendOptions): Promise<void> {
      const sid = knownSession(sessionId);
      const bytes = keyBytes(key);
      if (bytes === undefined) fail("unknown key");
      await freshClaude(sid, so);
      await call("send failed", () => iterm.sendText(sid, bytes));
    },

    async createTab(o: CreateTabOptions): Promise<{ tabId: string; sessionId: string }> {
      const groupId = o.groupId === undefined || o.groupId === null ? undefined : knownGroup(o.groupId);

      let cwd: string | undefined;
      if (o.cwd !== undefined) {
        if (typeof o.cwd !== "string" || !o.cwd.startsWith("/") || o.cwd.length > 1024 || CONTROL_RE.test(o.cwd)) {
          fail("invalid cwd");
        }
        cwd = o.cwd;
      }

      let command: string | undefined;
      if (o.command !== undefined) {
        const argv: unknown = o.command;
        if (!Array.isArray(argv) || argv.length === 0) fail("invalid command");
        for (const a of argv) if (typeof a !== "string" || CONTROL_RE.test(a)) fail("invalid command");
        if (!ARGV0_RE.test(argv[0] as string)) fail("invalid command");
        command = shellJoin(argv as string[]);
        if (command.length > MAX_COMMAND) fail("invalid command");
      }

      if (o.title !== undefined && typeof o.title !== "string") fail("invalid title");

      const r = await call("create tab failed", () => iterm.createTab({ groupId, cwd, command }));
      created.add(r.tabId);
      if (o.title && o.title.trim()) {
        const title = o.title;
        // The tab exists already, so a failed rename is logged and not thrown.
        await iterm.renameTab(r.tabId, title).catch((e) => log(`rename tab failed: ${String((e as Error)?.message ?? e)}`));
      }
      return { tabId: r.tabId, sessionId: r.sessionId };
    },

    async closeTab(tabId: string): Promise<void> {
      const tab = knownTab(tabId);
      await call("close tab failed", () => iterm.closeTab(tab.id));
      created.delete(tab.id);
    },

    async createGroup(o: { name: string; color?: string; tabIds: string[] }): Promise<{ groupId: string }> {
      const name = typeof o.name === "string" ? o.name.trim() : "";
      if (!name || name.length > 120 || CONTROL_RE.test(name)) fail("invalid group name");
      const ids: unknown = o.tabIds;
      if (!Array.isArray(ids) || ids.length === 0) fail("tabIds must not be empty");
      if (scope && !scope.has(name)) fail("out of scope");
      const tabs = ids.map(knownTab);
      if (tabs.some((t) => t.windowId !== tabs[0]!.windowId)) fail("tabs are in different windows");
      const hex = groupColorHex(o.color);
      const tabIds = [...new Set(tabs.map((t) => t.id))];
      const r = await call("create group failed", () => iterm.createGroup(name, hex, tabIds));
      return { groupId: r.groupId };
    },

    async paneGeneration(sessionId: string): Promise<string | null> {
      // iTerm2: the session's shell pid (session ids are UUIDs anyway). tmux: the server pid, which
      // changes when pane ids restart with a new tmux server.
      const sid = knownSession(sessionId);
      try {
        const [pid] = await iterm.sessionVars(sid, ["pid"], 5000);
        const n = Number(pid);
        return Number.isInteger(n) && n > 0 ? String(n) : null;
      } catch (e) {
        log(`generation read failed: ${String((e as Error)?.message ?? e)}`);
        return null;
      }
    },

    async moveTab(o: { tabId: string; groupId: string | null; index?: number }): Promise<void> {
      const tab = knownTab(o.tabId);
      let groupId: string | null | undefined;
      if (o.groupId === null) groupId = null;
      else if (o.groupId === undefined) groupId = undefined;
      else {
        groupId = knownGroup(o.groupId);
        if (iterm.findGroup(groupId)!.windowId !== tab.windowId) fail("group is in another window");
      }
      let index: number | undefined;
      if (o.index !== undefined && o.index !== null) {
        index = Math.floor(Number(o.index));
        if (!Number.isFinite(index)) fail("invalid index");
      }
      await call("move tab failed", () => iterm.moveTab(tab.id, groupId, index));
      // A tab this adapter ungrouped stays in scope, so the model does not lose it.
      if (scope && groupId === null) created.add(tab.id);
    },
  };
}
