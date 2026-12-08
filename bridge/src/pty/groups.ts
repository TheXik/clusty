// Tab groups for the Clusty PTY holders. Other terminals (Ghostty, Terminal.app, Warp, ...) have no
// groups the bridge could read, so the bridge keeps its own: <PAJAMA_HOME>/pty-groups.json, 0600.
// The same model as iTerm2: a group has a name, a color and member tabs, groups nest one level deep,
// a group with no member tabs and no sub-groups goes away. Members are holder ids (16 hex). Tab
// titles set from the phone live here too, so they survive a bridge restart.
//
// Holders the store has never seen are placed once: into the group their `clusty run --group`
// (or CLUSTY_GROUP) asked for, created if missing, else at the end of the ungrouped tabs. After
// that only the phone moves them.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeSecretFile } from "../config.ts";
import { cleanLabel, isSafeId, TerminalError } from "../terminal/types.ts";
import { isHolderId } from "./protocol.ts";

export interface PtyGroup {
  id: string;
  name: string;
  /** #rrggbb or null. */
  color: string | null;
  collapsed: boolean;
  /** The top-level group this one sits in, null for a top-level group. */
  parentId: string | null;
  /** Holder ids in tab order. */
  members: string[];
  /** The name came from a program (`clusty run --group`), not from the phone. */
  byProgram: boolean;
}

interface FileShape {
  v: 1;
  groups: PtyGroup[];
  /** Holder id -> tab title set from the phone. */
  titles: Record<string, string>;
  /** Holders not in any group, in tab order. */
  ungrouped: string[];
}

/** An error for the phone: `code` plus a sentence a person can read. */
export class PtyGroupError extends TerminalError {}

const HEX = /^#[0-9a-fA-F]{6}$/;
const NAME_MAX = 100;
const TITLE_MAX = 200;

export function ptyGroupsFile(home: string): string { return path.join(home, "pty-groups.json"); }

export class PtyGroupStore {
  readonly file: string;
  private groups: PtyGroup[] = [];
  private titles = new Map<string, string>();
  private ungrouped: string[] = [];
  private readonly newId: () => string;

  constructor(file: string, o: { newId?: () => string } = {}) {
    this.file = file;
    this.newId = o.newId ?? (() => `g${crypto.randomBytes(5).toString("hex")}`);
    this.load();
  }

  // ---------- persistence ----------

  /** Reads the file. Anything unreadable or malformed is dropped, never thrown. */
  load(): void {
    this.groups = [];
    this.titles.clear();
    this.ungrouped = [];
    let raw: Partial<FileShape> | null = null;
    try { raw = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { return; }
    if (!raw || typeof raw !== "object") return;
    const seen = new Set<string>();
    const take = (v: unknown): string[] => {
      if (!Array.isArray(v)) return [];
      const out: string[] = [];
      for (const id of v) if (isHolderId(id) && !seen.has(id)) { seen.add(id); out.push(id); }
      return out;
    };
    const ids = new Set<string>();
    for (const g of Array.isArray(raw.groups) ? raw.groups : []) {
      if (!g || typeof g !== "object" || !isSafeId(g.id) || ids.has(g.id)) continue;
      const name = cleanLabel(String(g.name ?? ""), NAME_MAX);
      if (!name) continue;
      ids.add(g.id);
      this.groups.push({
        id: g.id, name, color: typeof g.color === "string" && HEX.test(g.color) ? g.color.toLowerCase() : null,
        collapsed: g.collapsed === true, parentId: isSafeId(g.parentId) ? g.parentId : null,
        members: take(g.members), byProgram: g.byProgram === true,
      });
    }
    // One level only, and only under a group that exists.
    for (const g of this.groups) {
      const p = g.parentId ? this.groups.find((x) => x.id === g.parentId) : undefined;
      if (!p || p.parentId !== null || p.id === g.id) g.parentId = null;
    }
    for (const g of this.groups) if (g.parentId && this.groups.some((x) => x.parentId === g.id)) g.parentId = null;
    this.ungrouped = take(raw.ungrouped);
    if (raw.titles && typeof raw.titles === "object") {
      for (const [id, t] of Object.entries(raw.titles)) {
        const title = typeof t === "string" ? cleanLabel(t, TITLE_MAX) : "";
        if (isHolderId(id) && title) this.titles.set(id, title);
      }
    }
  }

  private save(): void {
    const data: FileShape = { v: 1, groups: this.groups, titles: Object.fromEntries(this.titles), ungrouped: this.ungrouped };
    writeSecretFile(this.file, JSON.stringify(data, null, 2) + "\n");
  }

  // ---------- reads ----------

  list(): readonly PtyGroup[] { return this.groups; }
  get(groupId: string): PtyGroup | undefined { return this.groups.find((g) => g.id === groupId); }
  groupOf(holderId: string): PtyGroup | undefined { return this.groups.find((g) => g.members.includes(holderId)); }
  title(holderId: string): string | null { return this.titles.get(holderId) ?? null; }
  known(holderId: string): boolean { return this.ungrouped.includes(holderId) || !!this.groupOf(holderId); }

  /**
   * Every holder in display order: each top-level group's tabs, then its sub-groups' tabs, then
   * the ungrouped tabs. Unknown holders are not listed.
   */
  order(): string[] {
    const out: string[] = [];
    for (const g of this.groups.filter((x) => x.parentId === null)) {
      out.push(...g.members);
      for (const sub of this.groups.filter((x) => x.parentId === g.id)) out.push(...sub.members);
    }
    out.push(...this.ungrouped);
    return out;
  }

  /** Holders whose group name a program chose (`clusty run --group`). */
  programNamed(): Set<string> {
    return new Set(this.groups.filter((g) => g.byProgram).flatMap((g) => g.members));
  }

  // ---------- holders ----------

  /**
   * A holder seen for the first time goes into the group it asked for (by name, created when
   * missing, a top-level group wins over a sub-group of the same name) or to the end of the
   * ungrouped tabs. Known holders stay where they are. Returns true when the store changed.
   */
  place(holderId: string, groupName?: string | null): boolean {
    if (!isHolderId(holderId) || this.known(holderId)) return false;
    const name = groupName ? cleanLabel(groupName, NAME_MAX) : "";
    if (name) {
      const lower = name.toLowerCase();
      const same = this.groups.filter((g) => g.name.toLowerCase() === lower);
      let g = same.find((x) => x.parentId === null) ?? same[0];
      if (!g) {
        g = { id: this.uniqueId(), name, color: null, collapsed: false, parentId: null, members: [], byProgram: true };
        this.groups.push(g);
      }
      g.members.push(holderId);
    } else {
      this.ungrouped.push(holderId);
    }
    this.save();
    return true;
  }

  /**
   * Drops holders that no longer exist (members, ungrouped, titles) and the groups that end up
   * empty. `alive` empty prunes nothing: an unreadable folder or a bridge that has not looked yet
   * must never wipe every group.
   */
  prune(alive: ReadonlySet<string>): boolean {
    if (!alive.size) return false;
    let changed = false;
    const keep = (ids: string[]) => {
      const next = ids.filter((id) => alive.has(id));
      if (next.length !== ids.length) changed = true;
      return next;
    };
    for (const g of this.groups) g.members = keep(g.members);
    this.ungrouped = keep(this.ungrouped);
    for (const id of [...this.titles.keys()]) if (!alive.has(id)) { this.titles.delete(id); changed = true; }
    if (this.dropEmpty()) changed = true;
    if (changed) this.save();
    return changed;
  }

  /** A title from the phone (empty clears it). */
  setTitle(holderId: string, title: string): void {
    const t = cleanLabel(title, TITLE_MAX);
    if (t) this.titles.set(holderId, t);
    else this.titles.delete(holderId);
    this.save();
  }

  /**
   * Moves a holder into a group (null = ungroup, undefined = stay in its group) at `index` among
   * that group's tabs (undefined = at the end when it changes group, in place otherwise).
   */
  move(holderId: string, groupId: string | null | undefined, index?: number): void {
    if (!isHolderId(holderId)) throw new PtyGroupError("E_NOT_FOUND", "That tab no longer exists.");
    const from = this.groupOf(holderId);
    let dest: PtyGroup | null;
    if (groupId === undefined) dest = from ?? null;
    else if (groupId === null) dest = null;
    else {
      const g = this.get(groupId);
      if (!g) throw new PtyGroupError("E_NOT_FOUND", "That group no longer exists.");
      dest = g;
    }
    if ((dest ? dest.members : this.ungrouped).includes(holderId) && index === undefined) return;
    this.detach(holderId);
    const list = dest ? dest.members : this.ungrouped;
    const at = index === undefined ? list.length : Math.max(0, Math.min(list.length, Math.floor(index)));
    list.splice(at, 0, holderId);
    this.dropEmpty();
    this.save();
  }

  // ---------- groups ----------

  /** A new group holding `holderIds` (taken from wherever they were), optionally nested. */
  create(name: string, color: string | null, holderIds: string[], parentId?: string | null): PtyGroup {
    const n = cleanLabel(name, NAME_MAX);
    if (!n) throw new PtyGroupError("E_INVALID", "A group needs a name.");
    if (color !== null && !HEX.test(color)) throw new PtyGroupError("E_INVALID", "A group color must look like #rrggbb.");
    const ids = [...new Set(holderIds)];
    if (!ids.length) throw new PtyGroupError("E_INVALID", "A group needs at least one tab.");
    if (ids.some((id) => !isHolderId(id))) throw new PtyGroupError("E_NOT_FOUND", "That tab no longer exists.");
    let parent: PtyGroup | null = null;
    if (parentId) {
      parent = this.get(parentId) ?? null;
      if (!parent) throw new PtyGroupError("E_NOT_FOUND", "That group no longer exists.");
      if (parent.parentId) throw new PtyGroupError("E_UNSUPPORTED", "Groups nest only one level deep.");
    }
    const g: PtyGroup = { id: this.uniqueId(), name: n, color: color?.toLowerCase() ?? null, collapsed: false, parentId: parent?.id ?? null, members: [], byProgram: false };
    for (const id of ids) this.detach(id);
    g.members.push(...ids);
    this.groups.push(g);
    this.dropEmpty();
    this.save();
    return g;
  }

  rename(groupId: string, name: string): void {
    const g = this.must(groupId);
    const n = cleanLabel(name, NAME_MAX);
    if (!n) throw new PtyGroupError("E_INVALID", "A group needs a name.");
    g.name = n;
    g.byProgram = false; // the phone named it now
    this.save();
  }

  color(groupId: string, color: string): void {
    if (!HEX.test(color)) throw new PtyGroupError("E_INVALID", "A group color must look like #rrggbb.");
    this.must(groupId).color = color.toLowerCase();
    this.save();
  }

  setCollapsed(groupId: string, collapsed: boolean): void {
    this.must(groupId).collapsed = collapsed;
    this.save();
  }

  /** Ungroups every member tab (to the end of the ungrouped tabs), sub-groups become top-level. Never closes tabs. */
  delete(groupId: string): void {
    const g = this.must(groupId);
    for (const sub of this.groups) if (sub.parentId === g.id) sub.parentId = null;
    this.ungrouped.push(...g.members);
    this.groups = this.groups.filter((x) => x !== g);
    this.save();
  }

  /** Nests a group in a top-level group, or makes it top-level (null). One level, like iTerm2. */
  setParent(groupId: string, parentId: string | null): void {
    const g = this.must(groupId);
    if (parentId) {
      const p = this.must(parentId);
      if (p.id === g.id) throw new PtyGroupError("E_UNSUPPORTED", "A group can't hold itself.");
      if (p.parentId) throw new PtyGroupError("E_UNSUPPORTED", "Groups nest only one level deep.");
      if (this.groups.some((x) => x.parentId === g.id)) throw new PtyGroupError("E_UNSUPPORTED", "A group that holds other groups can't be nested.");
    }
    g.parentId = parentId;
    this.dropEmpty();
    this.save();
  }

  // ---------- internals ----------

  private must(groupId: string): PtyGroup {
    const g = this.get(groupId);
    if (!g) throw new PtyGroupError("E_NOT_FOUND", "That group no longer exists.");
    return g;
  }

  private uniqueId(): string {
    for (;;) {
      const id = this.newId();
      if (isSafeId(id) && !this.get(id)) return id;
    }
  }

  private detach(holderId: string): void {
    for (const g of this.groups) g.members = g.members.filter((x) => x !== holderId);
    this.ungrouped = this.ungrouped.filter((x) => x !== holderId);
  }

  /** Groups with no tabs and no sub-groups go away (like an iTerm2 group whose last tab left). */
  private dropEmpty(): boolean {
    let changed = false;
    for (;;) {
      const empty = this.groups.find((g) => !g.members.length && !this.groups.some((x) => x.parentId === g.id));
      if (!empty) return changed;
      this.groups = this.groups.filter((g) => g !== empty);
      changed = true;
    }
  }
}
