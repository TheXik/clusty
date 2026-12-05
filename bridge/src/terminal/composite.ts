// Several terminal sources as one backend ("Any terminal"): iTerm2 or tmux as before, plus the
// Clusty PTY holders (pty/backend.ts) that make every other terminal (Ghostty, Terminal.app, Warp,
// Alacritty, Kitty, WezTerm, VS Code, GNOME Terminal, later Windows Terminal) visible.
//
// Ids: every source has a prefix that goes in front of each of its ids (tab, session, group,
// window). The first source may keep the empty prefix, so the ids iTerm2 and tmux always had (and
// everything persisted under them: last-claude.json, pane names, ssh labels, hook mapping by
// ITERM_SESSION_ID and TMUX_PANE, the hand-off ledger) stay exactly the same. An id of that source
// that starts with another source's prefix is dropped from the tree, so two sources can never
// claim one id. Every call is routed by its id to its source with the prefix stripped.
//
// Capabilities a source lacks (groups, nesting, moving tabs, program-named tabs) are answered here:
// a clear error for an operation, "none" for a query, so the server and the agent never branch.
import { EventEmitter } from "node:events";
import type { CreateTabOpts, SessionVar, TerminalBackend, TerminalSource } from "../backend.ts";
import type { ScreenFrame, Tree, TreeGroup, TreeSession, TreeTab } from "./types.ts";

export interface SourceEntry {
  /** Short name for logs and errors ("iterm2", "tmux", "pty"). */
  name: string;
  /** "" (first source only) or lower-case letters plus "-", e.g. "pty-". */
  prefix: string;
  source: TerminalSource;
}

export class CompositeError extends Error {
  code: string;
  constructor(code: string, message: string) { super(`${code}: ${message}`); this.code = code; }
}

export class CompositeBackend extends EventEmitter implements TerminalBackend {
  tree: Tree = { groups: [], tabs: [] };
  readonly entries: readonly SourceEntry[];
  private treeJson = "";
  private wasConnected = false;

  constructor(entries: SourceEntry[]) {
    super();
    if (!entries.length) throw new Error("at least one terminal source");
    const seen = new Set<string>();
    entries.forEach((e, i) => {
      if (e.prefix === "" ? i !== 0 : !/^[a-z]{1,12}-$/.test(e.prefix)) throw new Error(`bad prefix for source ${e.name}`);
      if (seen.has(e.prefix)) throw new Error(`duplicate prefix ${e.prefix}`);
      seen.add(e.prefix);
    });
    this.entries = entries;
    for (const e of entries) {
      e.source.on("tree", () => this.rebuild());
      e.source.on("screen", (sid: string) => { if (this.owns(e, sid)) this.emit("screen", e.prefix + sid); });
      e.source.on("connected", () => this.onConnection(e, true));
      e.source.on("disconnected", () => this.onConnection(e, false));
    }
  }

  /** The source under the empty prefix (iTerm2 or tmux), or null in a PTY-only setup. */
  get primary(): TerminalSource | null {
    return this.entries[0].prefix === "" ? this.entries[0].source : null;
  }

  sourceNamed(name: string): TerminalSource | null {
    return this.entries.find((e) => e.name === name)?.source ?? null;
  }

  get connected(): boolean { return this.entries.some((e) => e.source.connected); }

  get permissionProblem(): string | null {
    if (this.connected) return null;
    for (const e of this.entries) if (e.source.permissionProblem) return e.source.permissionProblem;
    return null;
  }

  /**
   * The first source's connection events pass through as they always did (the phone's "iTerm2
   * connected" notices). Another source only adds "connected" when nothing was connected before.
   */
  private onConnection(e: SourceEntry, on: boolean): void {
    const any = this.connected;
    if (e === this.entries[0]) this.emit(on ? "connected" : "disconnected");
    else if (on && !this.wasConnected) this.emit("connected");
    this.wasConnected = any;
    this.rebuild();
  }

  async start(): Promise<void> {
    const results = await Promise.allSettled(this.entries.map((e) => e.source.start()));
    const failed = results.findIndex((r) => r.status === "rejected");
    this.wasConnected = this.connected;
    this.rebuild();
    // One failing source (no iTerm2, no tmux server) never keeps the others off. All failing is an error.
    if (results.every((r) => r.status === "rejected")) throw (results[failed] as PromiseRejectedResult).reason;
  }

  stop(): void {
    for (const e of this.entries) { try { e.source.stop(); } catch { /* keep stopping */ } }
  }

  async relist(): Promise<void> {
    await Promise.allSettled(this.entries.map((e) => e.source.relist()));
    this.rebuild();
  }

  // ---------- ids ----------

  /** True when a raw id of this source does not collide with another source's prefix. */
  private owns(e: SourceEntry, rawId: string): boolean {
    if (e.prefix !== "") return true;
    return !this.entries.some((o) => o.prefix !== "" && rawId.startsWith(o.prefix));
  }

  /** The source an id belongs to and the id without its prefix. Throws for an id no source has. */
  route(id: string): { e: SourceEntry; raw: string } {
    for (const e of this.entries) if (e.prefix && id.startsWith(e.prefix)) return { e, raw: id.slice(e.prefix.length) };
    const first = this.entries[0];
    if (first.prefix === "") return { e: first, raw: id };
    throw new CompositeError("E_UNKNOWN_ID", "no terminal has this id");
  }

  /** The composite id of a source's own id. */
  idOf(name: string, rawId: string): string | null {
    const e = this.entries.find((x) => x.name === name);
    return e && this.owns(e, rawId) ? e.prefix + rawId : null;
  }

  private rebuild(): void {
    const groups: TreeGroup[] = [];
    const tabs: TreeTab[] = [];
    for (const e of this.entries) {
      const p = (id: string) => e.prefix + id;
      const t = e.source.tree;
      for (const g of t.groups) {
        if (!this.owns(e, g.id)) continue;
        groups.push({ ...g, id: p(g.id), windowId: p(g.windowId), tabIds: g.tabIds.filter((x) => this.owns(e, x)).map(p), parentId: g.parentId === null ? null : p(g.parentId) });
      }
      for (const tab of t.tabs) {
        if (!this.owns(e, tab.id)) continue;
        tabs.push({
          ...tab, id: p(tab.id), groupId: tab.groupId === null ? null : p(tab.groupId), windowId: p(tab.windowId),
          sessions: tab.sessions.filter((s) => this.owns(e, s.id)).map((s): TreeSession => ({ ...s, id: p(s.id) })),
        });
      }
    }
    const next = { groups, tabs };
    const j = JSON.stringify(next);
    this.tree = next;
    if (j !== this.treeJson) {
      this.treeJson = j;
      this.emit("tree", next);
    }
  }

  findTab(tabId: string): TreeTab | undefined { return this.tree.tabs.find((t) => t.id === tabId); }
  findGroup(groupId: string): TreeGroup | undefined { return this.tree.groups.find((g) => g.id === groupId); }
  findSession(sessionId: string): TreeSession | undefined {
    for (const t of this.tree.tabs) for (const s of t.sessions) if (s.id === sessionId) return s;
    return undefined;
  }

  // ---------- sessions ----------

  sessionVars(sessionId: string, names: SessionVar[], timeoutMs?: number): Promise<unknown[]> {
    const { e, raw } = this.route(sessionId);
    return e.source.sessionVars(raw, names, timeoutMs);
  }
  freshStatus(sessionId: string): Promise<string | null> {
    const { e, raw } = this.route(sessionId);
    return e.source.freshStatus(raw);
  }
  freshScreenText(sessionId: string): Promise<string> {
    const { e, raw } = this.route(sessionId);
    return e.source.freshScreenText(raw);
  }
  screenFrame(sessionId: string): Promise<ScreenFrame> {
    const { e, raw } = this.route(sessionId);
    return e.source.screenFrame(raw);
  }
  trailingLines(sessionId: string, count: number): Promise<{ text: string; ansi: string }[]> {
    const { e, raw } = this.route(sessionId);
    return e.source.trailingLines(raw, count);
  }
  subscribeScreen(sessionId: string): Promise<void> {
    const { e, raw } = this.route(sessionId);
    return e.source.subscribeScreen(raw);
  }
  unsubscribeScreen(sessionId: string): Promise<void> {
    const { e, raw } = this.route(sessionId);
    return e.source.unsubscribeScreen(raw);
  }
  sendText(sessionId: string, text: string): Promise<void> {
    const { e, raw } = this.route(sessionId);
    return e.source.sendText(raw, text);
  }
  async renameSession(sessionId: string, name: string): Promise<void> {
    const { e, raw } = this.route(sessionId);
    // A source that cannot name panes keeps the name on the bridge only (the server stores it).
    if (e.source.renameSession) await e.source.renameSession(raw, name);
  }

  async sessionPids(): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    const all = await Promise.allSettled(this.entries.map(async (e) => ({ e, m: await e.source.sessionPids() })));
    for (const r of all) {
      if (r.status !== "fulfilled") continue;
      for (const [pid, sid] of r.value.m) if (this.owns(r.value.e, sid)) out.set(pid, r.value.e.prefix + sid);
    }
    return out;
  }

  // ---------- tabs ----------

  /**
   * A group or window picks its own source. Without either, the first connected source takes the
   * tab (iTerm2 or tmux when they run, else a detached PTY holder), in the order given.
   */
  async createTab(o: CreateTabOpts): Promise<{ tabId: string; sessionId: string; windowId: string }> {
    let e: SourceEntry | undefined;
    const raw: CreateTabOpts = { ...o };
    if (o.groupId) {
      const r = this.route(o.groupId);
      e = r.e;
      raw.groupId = r.raw;
    }
    if (o.windowId) {
      const r = this.route(o.windowId);
      if (e && e !== r.e) throw new CompositeError("E_SOURCE_MISMATCH", "that group and window are in different terminals");
      e = r.e;
      raw.windowId = r.raw;
    }
    e ??= this.entries.find((x) => x.source.connected) ?? this.entries[0];
    const r = await e.source.createTab(raw);
    this.rebuild();
    return { tabId: e.prefix + r.tabId, sessionId: e.prefix + r.sessionId, windowId: e.prefix + r.windowId };
  }

  async closeTab(tabId: string): Promise<void> {
    const { e, raw } = this.route(tabId);
    await e.source.closeTab(raw);
    this.rebuild();
  }

  async renameTab(tabId: string, title: string): Promise<void> {
    const { e, raw } = this.route(tabId);
    await e.source.renameTab(raw, title);
    this.rebuild();
  }

  focusTab(tabId: string): Promise<void> {
    const { e, raw } = this.route(tabId);
    return e.source.focusTab(raw);
  }

  async moveTab(tabId: string, groupId: string | null | undefined, index?: number): Promise<void> {
    const { e, raw } = this.route(tabId);
    let g: string | null | undefined = groupId;
    if (typeof groupId === "string") {
      const r = this.route(groupId);
      if (r.e !== e) throw new CompositeError("E_SOURCE_MISMATCH", "a tab cannot move into a group of another terminal");
      g = r.raw;
    }
    if (!e.source.moveTab) throw new CompositeError("E_UNSUPPORTED", `tabs in ${e.name} cannot be moved`);
    await e.source.moveTab(raw, g, index);
    this.rebuild();
  }

  // ---------- groups ----------

  get nestedGroups(): boolean { return this.entries.some((e) => !!e.source.nestedGroups); }

  async createGroup(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }> {
    const ids = [...(tabIds ?? []), ...(parentId ? [parentId] : [])].map((id) => this.route(id));
    const e = ids[0]?.e ?? this.entries.find((x) => x.source.connected && x.source.createGroup) ?? this.entries.find((x) => x.source.createGroup);
    if (!e) throw new CompositeError("E_UNSUPPORTED", "no terminal here has groups");
    if (ids.some((r) => r.e !== e)) throw new CompositeError("E_SOURCE_MISMATCH", "a group holds tabs of one terminal only");
    if (!e.source.createGroup) throw new CompositeError("E_UNSUPPORTED", `${e.name} has no groups`);
    const rawTabs = tabIds?.length ? ids.slice(0, tabIds.length).map((r) => r.raw) : undefined;
    const r = await e.source.createGroup(name, color, rawTabs, parentId ? ids[ids.length - 1].raw : undefined);
    this.rebuild();
    return { groupId: e.prefix + r.groupId, tabIds: r.tabIds.map((t) => e.prefix + t) };
  }

  private groupOp(groupId: string, op: "renameGroup" | "colorGroup" | "deleteGroup"): { e: SourceEntry; raw: string; fn: (raw: string, v?: string) => Promise<void> } {
    const { e, raw } = this.route(groupId);
    const fn = e.source[op];
    if (!fn) throw new CompositeError("E_UNSUPPORTED", `${e.name} has no groups`);
    return { e, raw, fn: fn.bind(e.source) as (raw: string, v?: string) => Promise<void> };
  }

  async renameGroup(groupId: string, name: string): Promise<void> {
    const { raw, fn } = this.groupOp(groupId, "renameGroup");
    await fn(raw, name);
    this.rebuild();
  }

  async colorGroup(groupId: string, color: string): Promise<void> {
    const { raw, fn } = this.groupOp(groupId, "colorGroup");
    await fn(raw, color);
    this.rebuild();
  }

  async deleteGroup(groupId: string): Promise<void> {
    const { raw, fn } = this.groupOp(groupId, "deleteGroup");
    await fn(raw);
    this.rebuild();
  }

  async setGroupParent(groupId: string, parentId: string | null): Promise<void> {
    const { e, raw } = this.route(groupId);
    let p: string | null = null;
    if (parentId !== null) {
      const r = this.route(parentId);
      if (r.e !== e) throw new CompositeError("E_SOURCE_MISMATCH", "groups nest only inside one terminal");
      p = r.raw;
    }
    if (!e.source.setGroupParent || !e.source.nestedGroups) throw new CompositeError("E_UNSUPPORTED", `${e.name} groups cannot nest`);
    await e.source.setGroupParent(raw, p);
    this.rebuild();
  }

  /** Union of every source's program-named tabs. A source answering null (unknown) counts all its tabs. */
  async programNamedTabs(): Promise<Set<string> | null> {
    const out = new Set<string>();
    for (const e of this.entries) {
      if (!e.source.programNamedTabs) continue;
      const s = await e.source.programNamedTabs();
      const ids = s === null ? e.source.tree.tabs.map((t) => t.id) : [...s];
      for (const id of ids) if (this.owns(e, id)) out.add(e.prefix + id);
    }
    return out;
  }
}
