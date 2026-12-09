// High-level iTerm2 client: reconnects, keeps the tab tree, polls Claude status, runs tab/group ops.
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { log } from "../log.ts";
import type { SessionVar, TerminalBackend } from "../backend.ts";
import { bufferToFrame, lineToAnsi } from "./ansi.ts";
import { cleanLabel, TerminalError, type ScreenFrame, type Tree, type TreeGroup, type TreeSession, type TreeTab } from "../terminal/types.ts";
import { toSrgbHex } from "./color.ts";
import { ITermConnection, type Msg } from "./connection.ts";

// The tree shapes and id helpers are terminal-neutral now (terminal/types.ts), re-exported for older imports.
export type { ClaudeStatus, Tree, TreeGroup, TreeSession, TreeTab } from "../terminal/types.ts";
export { cleanLabel, isSafeId } from "../terminal/types.ts";

/** "1.24" >= 1.24. An unknown version counts as too old. */
export function protocolAtLeast(v: string, major: number, minor: number): boolean {
  const m = /^(\d+)\.(\d+)/.exec(v);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a > major || (a === major && b >= minor);
}

/** Encodes a string for the iTerm2 expression language. */
export function istr(s: string): string {
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function sessionsOfNode(node: Msg, out: Msg[]): void {
  for (const link of node?.links ?? []) {
    if (link.session) out.push(link.session);
    else if (link.node) sessionsOfNode(link.node, out);
  }
}

function parseJsonValue(v: string | undefined): unknown {
  if (v === undefined) return null;
  try { return JSON.parse(v); } catch { return null; }
}

/** iTerm2 keeps every tab group inside one window. A sentence for the phone, like the PTY store's. */
const OTHER_WINDOW = "That group is in another iTerm2 window. iTerm2 keeps a group inside one window, so move the tab into that window first.";
const OTHER_WINDOW_NEST = "That group is in another iTerm2 window. iTerm2 keeps groups inside one window, so one can't go inside the other.";

/**
 * AppleScript that brings the iTerm2 session on `tty` to the user: activates iTerm2, un-minimizes its
 * window, orders that window front and makes it key, selects the tab and the session. Prints "ok", or
 * "none" when no session has that tty. Null for a bad tty.
 *
 * Two traps it avoids (both seen live on a minimized window):
 * - `repeat with w in windows` gives `item k of every window`, which is re-resolved on every use. Once a
 *   window moves (un-minimize, select), `w` points at another window. So the window is kept by its id
 *   and the tab by its index inside that window before anything moves.
 * - Selecting a window of an inactive app does not stick: activating afterwards brings the app's old
 *   key window back on top. So `activate` comes first.
 */
export function itermSelectScript(tty: string): string[] | null {
  if (!/^\/dev\/ttys\d+$/.test(tty)) return null;
  return [
    'tell application id "com.googlecode.iterm2"',
    "repeat with w in windows",
    "set wid to id of w",
    "repeat with ti from 1 to count of tabs of w",
    "repeat with s in sessions of tab ti of w",
    `if tty of s is "${tty}" then`,
    "set sid to id of s",
    "activate",
    "set theWin to window id wid",
    "if miniaturized of theWin then set miniaturized of theWin to false",
    "select theWin",
    "select tab ti of theWin",
    "select (first session of tab ti of theWin whose id is sid)",
    'return "ok"',
    "end if",
    "end repeat", "end repeat", "end repeat", "end tell", 'return "none"',
  ];
}

/** osascript alone takes about 2 s on a busy Mac, and un-minimizing waits for the animation. */
export const OSASCRIPT_TIMEOUT_MS = 10_000;

export class ITerm extends EventEmitter implements TerminalBackend {
  private conn: ITermConnection | null = null;
  private socketPath: string;
  private relistMs: number;
  private stopped = false;
  private backoff = 1000;
  private relistTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private relistQueued = false;
  private relisting: Promise<void> | null = null;
  private raw: Msg | null = null;
  /** sessionId -> claude status */
  private status = new Map<string, TreeSession["claude"]>();
  tree: Tree = { groups: [], tabs: [] };
  private treeJson = "";
  private screenSubs = new Set<string>();
  permissionProblem: string | null = null;

  constructor(socketPath: string, relistMs = 2000) {
    super();
    this.socketPath = socketPath;
    this.relistMs = relistMs;
  }

  get connected(): boolean { return !!this.conn?.connected; }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connectOnce().catch((e) => this.scheduleReconnect(e));
  }

  stop(): void {
    this.stopped = true;
    if (this.relistTimer) clearInterval(this.relistTimer);
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.conn?.close();
  }

  private scheduleReconnect(e: unknown): void {
    if (this.stopped) return;
    const msg = String((e as Error)?.message ?? e);
    if (msg.includes("Automation permission")) {
      // A macOS dialog is needed. Do not loop on osascript; retry rarely.
      this.permissionProblem = msg;
      log.error("iterm2 needs macOS Automation permission, retrying in 60 s", { err: msg });
      setTimeout(() => this.connectOnce().catch((err) => this.scheduleReconnect(err)), 60_000);
      return;
    }
    log.warn("iterm2 connect failed", { err: msg, retryMs: this.backoff });
    setTimeout(() => this.connectOnce().catch((err) => this.scheduleReconnect(err)), this.backoff);
    this.backoff = Math.min(this.backoff * 2, 30_000);
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return;
    const conn = new ITermConnection(this.socketPath);
    await conn.connect();
    this.permissionProblem = null;
    conn.on("notification", (n: Msg) => this.onNotification(n));
    conn.on("close", () => {
      if (this.conn !== conn) return;
      this.conn = null;
      if (this.relistTimer) clearInterval(this.relistTimer);
      if (this.statusTimer) clearInterval(this.statusTimer);
      this.emit("disconnected");
      this.scheduleReconnect(new Error("iTerm2 connection closed"));
    });
    this.conn = conn;
    try {
      for (const type of ["NOTIFY_ON_LAYOUT_CHANGE", "NOTIFY_ON_NEW_SESSION", "NOTIFY_ON_TERMINATE_SESSION", "NOTIFY_ON_FOCUS_CHANGE"]) {
        await conn.call("notification_request", { subscribe: true, notification_type: type });
      }
      for (const sid of this.screenSubs) await this.subscribeScreenRaw(sid, true).catch(() => {});
      await this.relist();
      await this.pollStatus();
    } catch (e) {
      this.conn = null;
      conn.close();
      throw e;
    }
    this.backoff = 1000;
    this.relistTimer = setInterval(() => this.queueRelist(), this.relistMs);
    this.statusTimer = setInterval(() => { this.pollStatus().catch(() => {}); }, 1000);
    this.emit("connected");
  }

  call(field: string, body: Msg, timeoutMs?: number): Promise<Msg> {
    if (!this.conn) return Promise.reject(new Error("iTerm2 not connected"));
    return this.conn.call(field, body, timeoutMs);
  }

  /** Invokes an iTerm2 function. ctx: {app:{}} | {method:{receiver}} | {session:{session_id}} ... */
  async invoke(invocation: string, ctx: Msg = { app: {} }): Promise<unknown> {
    const r = await this.call("invoke_function_request", { ...ctx, invocation, timeout: -1 });
    if (r.error) throw new Error(`${r.error.status ?? "FAILED"}: ${r.error.error_reason ?? ""}`.trim());
    return parseJsonValue(r.success?.json_result);
  }

  private onNotification(n: Msg): void {
    if (n.screen_update_notification?.session) {
      this.emit("screen", n.screen_update_notification.session);
      return;
    }
    if (n.layout_changed_notification || n.new_session_notification || n.terminate_session_notification || n.focus_changed_notification) {
      this.queueRelist();
    }
  }

  queueRelist(): void {
    if (this.relisting) { this.relistQueued = true; return; }
    this.relist().catch((e) => log.debug("relist failed", { err: String(e) }));
  }

  /** Re-reads windows/tabs/sessions plus per-session variables and rebuilds the tree. */
  async relist(): Promise<void> {
    if (this.relisting) { this.relistQueued = true; return this.relisting; }
    this.relisting = (async () => {
      try {
        const ls = await this.call("list_sessions_request", {});
        this.raw = ls;
        const tabs: TreeTab[] = [];
        const groups = new Map<string, TreeGroup>();
        const jobs: Promise<void>[] = [];
        for (const w of ls.windows ?? []) {
          const windowId = String(w.window_id);
          (w.tabs ?? []).forEach((t: Msg, index: number) => {
            const tabId = String(t.tab_id);
            const sums: Msg[] = [];
            sessionsOfNode(t.root, sums);
            for (const fp of t.floating_panes ?? []) if (fp.session) sums.push(fp.session);
            for (const ms of t.minimized_sessions ?? []) sums.push(ms);
            const groupId = t.tab_group_id ? String(t.tab_group_id) : null;
            const parentId = groupId && t.tab_group_parent_id ? String(t.tab_group_parent_id) : null;
            const tab: TreeTab = {
              id: tabId, title: "", groupId, windowId, index,
              sessions: sums.map((s) => ({
                id: String(s.unique_identifier),
                title: cleanLabel(String(s.title ?? "")),
                cwd: null, job: null,
                cols: Number(s.grid_size?.width ?? 0), rows: Number(s.grid_size?.height ?? 0),
                claude: this.status.get(String(s.unique_identifier)) ?? null,
              })),
            };
            tabs.push(tab);
            if (groupId) {
              // A parent is defined only by what its sub-groups' tabs carry, so it is listed before them.
              if (parentId && !groups.has(parentId)) {
                groups.set(parentId, {
                  id: parentId, name: cleanLabel(String(t.tab_group_parent_name ?? "")),
                  color: toSrgbHex(t.tab_group_parent_color), collapsed: !!t.tab_group_parent_collapsed,
                  windowId, tabIds: [], parentId: null,
                });
              }
              let g = groups.get(groupId);
              if (!g) {
                g = {
                  id: groupId, name: cleanLabel(String(t.tab_group_name ?? "")),
                  color: toSrgbHex(t.tab_group_color), collapsed: !!t.tab_group_collapsed,
                  windowId, tabIds: [], parentId,
                };
                groups.set(groupId, g);
              }
              g.tabIds.push(tabId);
            }
            jobs.push(this.call("variable_request", { tab_id: tabId, get: ["title"] }).then((r) => {
              const v = parseJsonValue(r.values?.[0]);
              tab.title = cleanLabel(typeof v === "string" ? v : "");
            }).catch(() => {}));
            for (const s of tab.sessions) {
              jobs.push(this.call("variable_request", { session_id: s.id, get: ["path", "jobName"] }).then((r) => {
                const p = parseJsonValue(r.values?.[0]);
                const j = parseJsonValue(r.values?.[1]);
                s.cwd = typeof p === "string" && p ? p : null;
                s.job = typeof j === "string" && j ? cleanLabel(j, 60) : null;
              }).catch(() => {}));
            }
          });
        }
        await Promise.all(jobs);
        for (const t of tabs) if (!t.title) t.title = t.sessions[0]?.title ?? "";
        this.setTree({ groups: [...groups.values()], tabs });
      } finally {
        this.relisting = null;
        if (this.relistQueued) { this.relistQueued = false; this.queueRelist(); }
      }
    })();
    return this.relisting;
  }

  /** One fresh get_session_status read (no cache). Returns the status string, null if none reported. */
  async freshStatus(sessionId: string): Promise<string | null> {
    const r = (await this.invoke(`iterm2.get_session_status(session_id: ${istr(sessionId)})`)) as Msg;
    return r && typeof r.status === "string" && r.status ? r.status : null;
  }

  /** Fresh plain text of the visible screen (no styles). */
  async freshScreenText(sessionId: string): Promise<string> {
    const r = await this.getScreen(sessionId);
    const lines: { text?: string }[] = r.contents ?? [];
    return lines.map((l) => String(l.text ?? "").replace(/\u0000/g, " ")).join("\n");
  }

  /** Polls iterm2.get_session_status for every session (no push API exists). */
  async pollStatus(): Promise<void> {
    if (!this.connected) return;
    const sessions = this.tree.tabs.flatMap((t) => t.sessions);
    await Promise.all(sessions.map(async (s) => {
      try {
        const r = (await this.invoke(`iterm2.get_session_status(session_id: ${istr(s.id)})`)) as Msg;
        const st = r && typeof r.status === "string" && r.status ? r.status : null;
        const next = st ? { status: st, ...(r.detail ? { detail: cleanLabel(String(r.detail), 300) } : {}) } : null;
        this.status.set(s.id, next);
        s.claude = next;
      } catch { /* session may have closed */ }
    }));
    this.setTree(this.tree);
  }

  private setTree(t: Tree): void {
    const j = JSON.stringify(t);
    this.tree = t;
    if (j !== this.treeJson) {
      this.treeJson = j;
      this.emit("tree", t);
    }
  }

  // ---------- lookups ----------
  findTab(tabId: string): TreeTab | undefined { return this.tree.tabs.find((t) => t.id === tabId); }
  findGroup(groupId: string): TreeGroup | undefined { return this.tree.groups.find((g) => g.id === groupId); }
  findSession(sessionId: string): TreeSession | undefined {
    for (const t of this.tree.tabs) for (const s of t.sessions) if (s.id === sessionId) return s;
    return undefined;
  }
  firstWindowId(): string | null { return this.raw?.windows?.[0]?.window_id ?? null; }

  // ---------- screen ----------
  private async subscribeScreenRaw(sessionId: string, on: boolean): Promise<void> {
    const r = await this.call("notification_request", { session: sessionId, subscribe: on, notification_type: "NOTIFY_ON_SCREEN_UPDATE" });
    if (r.status && r.status !== "OK" && r.status !== "ALREADY_SUBSCRIBED" && r.status !== "NOT_SUBSCRIBED") {
      throw new Error(`screen subscribe failed: ${r.status}`);
    }
  }
  async subscribeScreen(sessionId: string): Promise<void> {
    if (this.screenSubs.has(sessionId)) return;
    this.screenSubs.add(sessionId);
    try { await this.subscribeScreenRaw(sessionId, true); } catch (e) { this.screenSubs.delete(sessionId); throw e; }
  }
  async unsubscribeScreen(sessionId: string): Promise<void> {
    if (!this.screenSubs.delete(sessionId)) return;
    await this.subscribeScreenRaw(sessionId, false).catch(() => {});
  }

  async getScreen(sessionId: string): Promise<Msg> {
    const r = await this.call("get_buffer_request", { session: sessionId, line_range: { screen_contents_only: true }, include_styles: true });
    if (r.status && r.status !== "OK") throw new Error(`get buffer: ${r.status}`);
    return r;
  }
  async getTrailing(sessionId: string, lines: number): Promise<Msg> {
    const r = await this.call("get_buffer_request", { session: sessionId, line_range: { trailing_lines: lines }, include_styles: true });
    if (r.status && r.status !== "OK") throw new Error(`get buffer: ${r.status}`);
    return r;
  }

  /** Fresh session variables (not the cached tree), e.g. ["path", "jobName"]. Missing ones are null. */
  async sessionVars(sessionId: string, names: SessionVar[], timeoutMs?: number): Promise<(unknown)[]> {
    const r = await this.call("variable_request", { session_id: sessionId, get: names }, timeoutMs);
    if (r.status && r.status !== "OK") throw new Error(`variable: ${r.status}`);
    return names.map((_, i) => parseJsonValue(r.values?.[i]) ?? null);
  }

  async screenFrame(sessionId: string): Promise<ScreenFrame> {
    const buf = await this.getScreen(sessionId);
    const cols = this.findSession(sessionId)?.cols || Number(buf.windowed_coord_range?.columns ?? 0) || 80;
    return bufferToFrame(buf, cols);
  }

  async trailingLines(sessionId: string, count: number): Promise<{ text: string; ansi: string }[]> {
    const buf = await this.getTrailing(sessionId, count);
    return (buf.contents ?? []).map((l: Msg) => ({ text: String(l.text ?? "").replace(/\u0000/g, " "), ansi: lineToAnsi(l) }));
  }

  /** Tab ids of iTerm2 tmux integration tabs (their group names come from a tmux option). */
  async programNamedTabs(): Promise<Set<string> | null> {
    const ls = await this.call("list_sessions_request", {});
    const tabs = new Set<string>();
    for (const w of ls.windows ?? []) for (const tab of w.tabs ?? []) if (tab.tmux_connection_id) tabs.add(String(tab.tab_id));
    return tabs;
  }

  // ---------- input ----------
  async sendText(sessionId: string, text: string): Promise<void> {
    const r = await this.call("send_text_request", { session: sessionId, text });
    if (r.status && r.status !== "OK") throw new Error(`send text: ${r.status}`);
  }

  // ---------- tabs ----------
  async createTab(o: { windowId?: string; groupId?: string; cwd?: string; command?: string; profile?: string }): Promise<{ tabId: string; sessionId: string; windowId: string }> {
    let windowId = o.windowId ?? null;
    if (o.groupId) {
      const g = this.findGroup(o.groupId);
      if (!g) throw new Error("unknown group");
      windowId = g.windowId;
    }
    windowId ??= this.firstWindowId();
    const req: Msg = { select_tab: false };
    if (windowId) req.window_id = windowId;
    if (o.profile) req.profile_name = o.profile;
    if (o.cwd) {
      req.custom_profile_properties = [
        { key: "Custom Directory", json_value: JSON.stringify("Yes") },
        { key: "Working Directory", json_value: JSON.stringify(o.cwd) },
      ];
    }
    // iTerm2 answers only once the new session is up, which takes long on a loaded Mac.
    const r = await this.call("create_tab_request", req, 60_000);
    if (r.status && r.status !== "OK" && r.status !== "INVALID_TAB_INDEX") throw new Error(`create tab: ${r.status}`);
    const tabId = String(r.tab_id);
    const sessionId = String(r.session_id);
    const win = String(r.window_id ?? windowId);
    if (o.groupId) {
      await this.invoke(`iterm2.add_tab_to_group(tab_id: ${istr(tabId)}, group_id: ${istr(o.groupId)})`, { method: { receiver: win } });
    }
    if (o.command) await this.sendText(sessionId, o.command + "\r");
    await this.relist();
    return { tabId, sessionId, windowId: win };
  }

  async closeTab(tabId: string): Promise<void> {
    const r = await this.call("close_request", { tabs: { tab_ids: [tabId] }, force: true });
    const st = r.statuses?.[0];
    if (st && st !== "OK") throw new Error(`close tab: ${st}`);
    await this.relist();
  }

  async moveTab(tabId: string, groupId: string | null | undefined, index?: number): Promise<void> {
    const tab = this.findTab(tabId);
    if (!tab) throw new Error("unknown tab");
    if (groupId) {
      const g = this.findGroup(groupId);
      if (!g) throw new Error("unknown group");
      if (g.windowId !== tab.windowId) throw new TerminalError("E_UNSUPPORTED", OTHER_WINDOW);
      await this.invoke(`iterm2.add_tab_to_group(tab_id: ${istr(tabId)}, group_id: ${istr(groupId)})`, { method: { receiver: tab.windowId } });
    } else if (groupId === null && tab.groupId) {
      await this.invoke(`iterm2.remove_tab_from_group(tab_id: ${istr(tabId)})`, { method: { receiver: tab.windowId } });
    }
    if (typeof index === "number") {
      await this.relist();
      const order = this.tree.tabs.filter((t) => t.windowId === tab.windowId).map((t) => t.id).filter((id) => id !== tabId);
      order.splice(Math.max(0, Math.min(order.length, index)), 0, tabId);
      const r = await this.call("reorder_tabs_request", { assignments: [{ window_id: tab.windowId, tab_ids: order }] });
      if (r.status && r.status !== "OK") throw new Error(`reorder: ${r.status}`);
    }
    await this.relist();
  }

  /** The session's name in iTerm2 (what its pane title bar shows until a program sets a title). */
  async renameSession(sessionId: string, name: string): Promise<void> {
    if (!this.findSession(sessionId)) throw new Error("unknown session");
    await this.invoke(`iterm2.set_name(name: ${istr(cleanLabel(name))})`, { method: { receiver: sessionId } });
    await this.relist();
  }

  async renameTab(tabId: string, title: string): Promise<void> {
    if (!this.findTab(tabId)) throw new Error("unknown tab");
    await this.invoke(`iterm2.set_title(title: ${istr(cleanLabel(title))})`, { method: { receiver: tabId } });
    await this.relist();
  }

  /**
   * Shows the tab on the Mac: iTerm2 in front, its window un-minimized, front and key, the tab selected.
   * The API call is quick (select tab, order the window front, un-minimize it, ask iTerm2 to activate),
   * but macOS may refuse an app activating itself, and the window it orders front is not made key, so
   * the old key window stays on top. The AppleScript (found by the session's tty) then finishes the job.
   * It needs the Automation permission, which the bridge already has for the API cookie. Either step
   * alone is enough to count as done, an error is thrown only when both failed.
   */
  async focusTab(tabId: string): Promise<void> {
    let apiError: Error | null = null;
    // activate_app: without it iTerm2 only reorders its windows, so with another app in front
    // nothing visible happens on the computer.
    try {
      const r = await this.call("activate_request", { tab_id: tabId, select_tab: true, order_window_front: true, activate_app: { ignoring_other_apps: true } });
      if (r.status && r.status !== "OK") apiError = new Error(`focus: ${r.status}`);
    } catch (e) {
      apiError = e as Error;
    }
    const sid = this.findTab(tabId)?.sessions[0]?.id;
    let selected = false;
    if (sid) {
      const tty = String((await this.sessionVars(sid, ["tty"]).catch(() => [null]))[0] ?? "");
      const script = itermSelectScript(tty);
      if (script) {
        const out = (await this.osascript(script).catch(() => "")).trim();
        selected = out === "ok";
        if (!selected) log.debug("focus: AppleScript did not select the tab", { out: out.slice(0, 80) });
      }
    }
    if (apiError && !selected) throw apiError;
  }

  /** Runs AppleScript lines (tests swap it). */
  osascript: (lines: string[]) => Promise<string> = (lines) => new Promise((resolve) => {
    execFile("/usr/bin/osascript", lines.flatMap((l) => ["-e", l]), { timeout: OSASCRIPT_TIMEOUT_MS }, (_e, out) => resolve(String(out ?? "")));
  });

  // ---------- groups ----------
  /** Groups need at least one member. Without tabIds a new background tab is created for it. */
  async createGroup(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }> {
    let ids = tabIds ?? [];
    let windowId: string | null;
    if (ids.length === 0) {
      const t = await this.createTab({});
      ids = [t.tabId];
      windowId = t.windowId;
    } else {
      const tabs = ids.map((id) => this.findTab(id));
      if (tabs.some((t) => !t)) throw new Error("unknown tab");
      windowId = tabs[0]!.windowId;
      if (tabs.some((t) => t!.windowId !== windowId)) throw new TerminalError("E_UNSUPPORTED", "These tabs are in different iTerm2 windows. iTerm2 keeps a group inside one window.");
    }
    let parent = "";
    if (parentId) {
      const p = this.findGroup(parentId);
      if (!p) throw new Error("unknown group");
      if (p.parentId) throw new TerminalError("E_UNSUPPORTED", "Groups nest only one level deep.");
      if (p.windowId !== windowId) throw new TerminalError("E_UNSUPPORTED", OTHER_WINDOW_NEST);
      parent = `, parent_group_id: ${istr(parentId)}`;
    }
    const inv = `iterm2.create_tab_group(tab_ids: [${ids.map(istr).join(", ")}], name: ${istr(cleanLabel(name))}, color: ${istr(color)}${parent})`;
    const groupId = await this.invoke(inv, { method: { receiver: windowId } });
    await this.relist();
    return { groupId: String(groupId), tabIds: ids };
  }

  async renameGroup(groupId: string, name: string): Promise<void> {
    if (!this.findGroup(groupId)) throw new Error("unknown group");
    await this.invoke(`iterm2.set_tab_group_name(group_id: ${istr(groupId)}, name: ${istr(cleanLabel(name))})`);
    await this.relist();
  }

  async colorGroup(groupId: string, color: string): Promise<void> {
    if (!this.findGroup(groupId)) throw new Error("unknown group");
    await this.invoke(`iterm2.set_tab_group_color(group_id: ${istr(groupId)}, color: ${istr(color)})`);
    await this.relist();
  }

  /** iTerm2 protocol 1.24 nests tab groups one level deep. */
  get nestedGroups(): boolean { return protocolAtLeast(this.conn?.protocolVersion ?? "", 1, 24); }

  /** Nests a group in a top-level group of the same window, or makes it top-level (parentId null). */
  async setGroupParent(groupId: string, parentId: string | null): Promise<void> {
    if (!this.nestedGroups) throw new TerminalError("E_UNSUPPORTED", "This iTerm2 can't nest groups. Updating iTerm2 fixes that.");
    const g = this.findGroup(groupId);
    if (!g) throw new Error("unknown group");
    if (parentId) {
      const p = this.findGroup(parentId);
      if (!p) throw new Error("unknown group");
      if (p.id === g.id) throw new TerminalError("E_UNSUPPORTED", "A group can't hold itself.");
      if (p.parentId) throw new TerminalError("E_UNSUPPORTED", "Groups nest only one level deep.");
      if (p.windowId !== g.windowId) throw new TerminalError("E_UNSUPPORTED", OTHER_WINDOW_NEST);
      if (this.tree.groups.some((x) => x.parentId === g.id)) throw new TerminalError("E_UNSUPPORTED", "A group that holds other groups can't be nested.");
    }
    await this.invoke(`iterm2.set_tab_group_parent(group_id: ${istr(groupId)}, parent_group_id: ${istr(parentId ?? "")})`);
    await this.relist();
  }

  /** Ungroups every member tab. Never closes tabs. Sub-groups become top-level, they are not ungrouped. */
  async deleteGroup(groupId: string): Promise<void> {
    const g = this.findGroup(groupId);
    if (!g) throw new Error("unknown group");
    for (const sub of this.tree.groups.filter((x) => x.parentId === groupId)) {
      await this.invoke(`iterm2.set_tab_group_parent(group_id: ${istr(sub.id)}, parent_group_id: "")`);
    }
    for (const tabId of g.tabIds) {
      await this.invoke(`iterm2.remove_tab_from_group(tab_id: ${istr(tabId)})`, { method: { receiver: g.windowId } });
    }
    await this.relist();
  }

  /** Root shell pid of each session, for mapping listening ports to tabs. */
  async sessionPids(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    await Promise.all(this.tree.tabs.flatMap((t) => t.sessions).map(async (s) => {
      try {
        const r = await this.call("variable_request", { session_id: s.id, get: ["pid"] });
        const pid = Number(parseJsonValue(r.values?.[0]));
        if (pid > 0) out.set(pid, s.id);
      } catch { /* ignore */ }
    }));
    return out;
  }
}
