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
// Errors are CompositeErrors: a code (E_UNSUPPORTED, E_SOURCE_MISMATCH, E_NOT_FOUND) and a sentence
// for people that names the terminals involved ("Ghostty", "iTerm2", "tmux").
import { EventEmitter } from "node:events";
import type { CreateTabOpts, SessionVar, TerminalBackend, TerminalSource } from "../backend.ts";
import { TerminalError, type ScreenFrame, type Tree, type TreeGroup, type TreeSession, type TreeSource, type TreeTab } from "./types.ts";

export interface SourceEntry {
  /** Short name for logs and errors ("iterm2", "tmux", "pty"). */
  name: string;
  /** "" (first source only) or lower-case letters plus "-", e.g. "pty-". */
  prefix: string;
  source: TerminalSource;
}

/** A capability error: `code` for programs, the message is a plain sentence for people. */
export class CompositeError extends TerminalError {}

const SOURCES: ReadonlySet<string> = new Set<TreeSource>(["iterm2", "tmux", "pty"]);

/** A source's name for people. */
export function sourceLabel(name: string): string {
  return name === "iterm2" ? "iTerm2" : name === "tmux" ? "tmux" : name === "pty" ? "your other terminals" : name;
}

export class CompositeBackend extends EventEmitter implements TerminalBackend {
  tree: Tree = { groups: [], tabs: [] };
  readonly entries: readonly SourceEntry[];
  private treeJson = "";
  /** Which source each composite window id came from. iTerm2's own window ids start with "pty-",
   * so a window id is routed by where it was seen, never by its prefix. */
  private windowOwner = new Map<string, SourceEntry>();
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
   * The event carries the source's name for people ("iTerm2", "tmux", "Clusty sessions").
   */
  private onConnection(e: SourceEntry, on: boolean): void {
    const any = this.connected;
    const label = e.name === "pty" ? "Clusty sessions" : sourceLabel(e.name);
    if (e === this.entries[0]) this.emit(on ? "connected" : "disconnected", label);
    else if (on && !this.wasConnected) this.emit("connected", label);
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
    throw new CompositeError("E_NOT_FOUND", "That tab or group is gone.");
  }

  /** The wire field `terminal`: the app a tab is shown in, when known. */
  private terminalOf(e: SourceEntry, rawTabId: string): { terminal?: string } {
    if (e.name === "iterm2" || e.name === "tmux") return { terminal: sourceLabel(e.name) };
    let l: string | null = null;
    try { l = e.source.terminalLabel?.(rawTabId) ?? null; } catch { /* unknown */ }
    if (l === "a background session") return { terminal: "Background" };
    return l ? { terminal: l } : {};
  }

  /** Where a tab lives, for people: its terminal app when the source knows it ("Ghostty"), else the source. */
  private tabLabel(e: SourceEntry, rawTabId: string): string {
    let l: string | null = null;
    try { l = e.source.terminalLabel?.(rawTabId) ?? null; } catch { /* the source's name then */ }
    return l ?? (e.name === "pty" ? "another terminal" : sourceLabel(e.name));
  }

  /**
   * A Clusty session running inside iTerm2 or tmux (CLUSTY_WRAP_ITERM=1, `clusty run` in a tmux pane)
   * is labeled "iTerm2" too. Next to that source's own groups a sentence must not say "iTerm2 and
   * iTerm2": returns the shared label then, else null.
   */
  private sharedLabel(e: SourceEntry, rawTabId: string, other: SourceEntry): string | null {
    const l = this.tabLabel(e, rawTabId);
    return e !== other && other.name !== "pty" && l === sourceLabel(other.name) ? l : null;
  }

  /** tabLabel, with "through Clusty" when another source of this machine has the same name. */
  private tabWhere(e: SourceEntry, rawTabId: string): string {
    const l = this.tabLabel(e, rawTabId);
    return e.name === "pty" && this.entries.some((o) => this.sharedLabel(e, rawTabId, o)) ? `${l} through Clusty` : l;
  }

  /** "is in iTerm2", or for the PTY store "holds tabs from your other terminals". */
  private groupWhere(e: SourceEntry): string {
    return e.name === "pty" ? "holds tabs from your other terminals" : `is in ${sourceLabel(e.name)}`;
  }

  /** True when every connected source has groups (and one is connected): hello feature "groups.any". */
  get groupsEverywhere(): boolean {
    const on = this.entries.filter((e) => e.source.connected);
    return on.length > 0 && on.every((e) => typeof e.source.createGroup === "function");
  }

  /** The composite id of a source's own id. */
  idOf(name: string, rawId: string): string | null {
    const e = this.entries.find((x) => x.name === name);
    return e && this.owns(e, rawId) ? e.prefix + rawId : null;
  }

  private rebuild(): void {
    const groups: TreeGroup[] = [];
    const tabs: TreeTab[] = [];
    const windows = new Map<string, SourceEntry>();
    for (const e of this.entries) {
      const p = (id: string) => e.prefix + id;
      for (const x of [...e.source.tree.groups, ...e.source.tree.tabs]) if (!windows.has(p(x.windowId))) windows.set(p(x.windowId), e);
      const t = e.source.tree;
      const source = SOURCES.has(e.name) ? { source: e.name as TreeSource } : {};
      const canNest = !!e.source.nestedGroups && typeof e.source.setGroupParent === "function";
      for (const g of t.groups) {
        if (!this.owns(e, g.id)) continue;
        groups.push({ ...g, id: p(g.id), windowId: p(g.windowId), tabIds: g.tabIds.filter((x) => this.owns(e, x)).map(p), parentId: g.parentId === null ? null : p(g.parentId), ...source, canNest });
      }
      for (const tab of t.tabs) {
        if (!this.owns(e, tab.id)) continue;
        tabs.push({
          ...tab, ...source, ...this.terminalOf(e, tab.id), id: p(tab.id), groupId: tab.groupId === null ? null : p(tab.groupId), windowId: p(tab.windowId),
          sessions: tab.sessions.filter((s) => this.owns(e, s.id)).map((s): TreeSession => ({ ...s, id: p(s.id) })),
        });
      }
    }
    this.windowOwner = windows;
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
      const owner = this.windowOwner.get(o.windowId);
      const r = owner ? { e: owner, raw: o.windowId.slice(owner.prefix.length) } : this.route(o.windowId);
      if (e && e !== r.e) throw new CompositeError("E_SOURCE_MISMATCH", `That group ${this.groupWhere(e)} and that window is in ${sourceLabel(r.e.name)}, so the tab can't open there.`);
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
      if (r.e !== e) {
        const same = this.sharedLabel(e, raw, r.e);
        throw new CompositeError("E_SOURCE_MISMATCH", same
          ? `That tab runs through Clusty inside ${same}, so it can't join ${same}'s own groups, only groups of your other terminals.`
          : `That tab is in ${this.tabLabel(e, raw)} and this group ${this.groupWhere(r.e)}, so it can't move there.`);
      }
      g = r.raw;
    }
    if (!e.source.moveTab) throw new CompositeError("E_UNSUPPORTED", `Tabs in ${this.tabLabel(e, raw)} can't be moved from the phone.`);
    await e.source.moveTab(raw, g, index);
    this.rebuild();
  }

  // ---------- groups ----------

  get nestedGroups(): boolean { return this.entries.some((e) => !!e.source.nestedGroups); }

  async createGroup(name: string, color: string, tabIds?: string[], parentId?: string): Promise<{ groupId: string; tabIds: string[] }> {
    const ids = [...(tabIds ?? []), ...(parentId ? [parentId] : [])].map((id) => this.route(id));
    const e = ids[0]?.e ?? this.entries.find((x) => x.source.connected && x.source.createGroup) ?? this.entries.find((x) => x.source.createGroup);
    if (!e) throw new CompositeError("E_UNSUPPORTED", "No terminal on this computer has tab groups.");
    const tabRoutes = ids.slice(0, tabIds?.length ?? 0);
    if (tabRoutes.some((r) => r.e !== e)) {
      const where = [...new Set(tabRoutes.map((r) => this.tabWhere(r.e, r.raw)))];
      const list = where.length > 1 ? `${where.slice(0, -1).join(", ")} and ${where.at(-1)}` : "different terminals";
      throw new CompositeError("E_SOURCE_MISMATCH", `A group can only hold tabs from one terminal, and these tabs are in ${list}.`);
    }
    if (ids.some((r) => r.e !== e)) {
      const pe = ids[ids.length - 1].e;
      const same = this.sharedLabel(e, ids[0].raw, pe);
      throw new CompositeError("E_SOURCE_MISMATCH", same
        ? `These tabs run through Clusty inside ${same}, so the new group can't go inside one of ${same}'s own groups.`
        : `These tabs are in ${this.tabLabel(e, ids[0].raw)} and that group ${this.groupWhere(pe)}, so the new group can't go inside it.`);
    }
    if (!e.source.createGroup) throw new CompositeError("E_UNSUPPORTED", `${tabIds?.length ? this.tabLabel(e, ids[0].raw) : sourceLabel(e.name)} has no tab groups.`);
    const rawTabs = tabIds?.length ? ids.slice(0, tabIds.length).map((r) => r.raw) : undefined;
    const r = await e.source.createGroup(name, color, rawTabs, parentId ? ids[ids.length - 1].raw : undefined);
    this.rebuild();
    return { groupId: e.prefix + r.groupId, tabIds: r.tabIds.map((t) => e.prefix + t) };
  }

  private groupOp(groupId: string, op: "renameGroup" | "colorGroup" | "deleteGroup"): { e: SourceEntry; raw: string; fn: (raw: string, v?: string) => Promise<void> } {
    const { e, raw } = this.route(groupId);
    const fn = e.source[op];
    if (!fn) throw new CompositeError("E_UNSUPPORTED", `${sourceLabel(e.name)} has no tab groups.`);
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
      if (r.e !== e) throw new CompositeError("E_SOURCE_MISMATCH", `This group ${this.groupWhere(e)} and that one ${this.groupWhere(r.e)}, so one can't go inside the other.`);
      p = r.raw;
    }
    if (!e.source.setGroupParent || !e.source.nestedGroups) {
      throw new CompositeError("E_UNSUPPORTED", e.name === "iterm2" && e.source.setGroupParent ? "This iTerm2 can't nest groups. Updating iTerm2 fixes that." : `Groups in ${sourceLabel(e.name)} can't be nested.`);
    }
    await e.source.setGroupParent(raw, p);
    this.rebuild();
  }

  /**
   * Union of every source's program-named tabs. A source answering null (unknown) or failing (iTerm2
   * disconnected) counts all its own tabs, never every source's: one source down must not mark the
   * groups of the others as program-named.
   */
  async programNamedTabs(): Promise<Set<string> | null> {
    const out = new Set<string>();
    for (const e of this.entries) {
      if (!e.source.programNamedTabs) continue;
      let s: Set<string> | null;
      try { s = await e.source.programNamedTabs(); } catch { s = null; }
      const ids = s === null ? e.source.tree.tabs.map((t) => t.id) : [...s];
      for (const id of ids) if (this.owns(e, id)) out.add(e.prefix + id);
    }
    return out;
  }
}
