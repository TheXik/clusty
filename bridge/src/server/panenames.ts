// Pane names Lukáš gives on the phone (session.rename). Kept in ~/.pajama/pane-names.json (0600) so a
// name survives a bridge restart, and shown before the pane's own title, which Claude Code keeps
// rewriting. The same name is also set on the iTerm2 session, best effort, so the Mac shows it too.
import fs from "node:fs";
import path from "node:path";
import { paths } from "../config.ts";
import { cleanLabel } from "../terminal/types.ts";

export const PANE_NAME_MAX = 60;
const MAX_ENTRIES = 500;

export class PaneNames {
  private readonly file: string;
  private names = new Map<string, string>();

  constructor(file = path.join(paths.home, "pane-names.json")) {
    this.file = file;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw ?? {})) {
        // tmux pane ids (p<N>) restart at 0 with the tmux server, so after a restart the same id can be
        // another pane. Only iTerm2's unique ids keep their name across a bridge restart.
        if (/^p\d+$/.test(k)) continue;
        if (typeof v === "string" && v.trim()) this.names.set(k, cleanLabel(v, PANE_NAME_MAX));
      }
    } catch {
      // missing or damaged: start empty
    }
  }

  /** Drops the names of panes that are gone (`live` = every pane now). An empty tree drops nothing. */
  prune(live: Set<string>): void {
    if (!live.size) return;
    const gone = [...this.names.keys()].filter((k) => !live.has(k));
    if (!gone.length) return;
    for (const k of gone) this.names.delete(k);
    this.save();
  }

  get(sessionId: string): string | undefined {
    return this.names.get(sessionId);
  }

  /**
   * Sets (or with an empty name clears) a pane's name. `live` = the session ids that exist now: names
   * of closed panes are dropped on the same write, never while the tree is empty (iTerm2 reconnecting).
   * Returns the stored name, "" when cleared.
   */
  set(sessionId: string, name: string, live?: Set<string>): string {
    const clean = cleanLabel(name, PANE_NAME_MAX);
    if (clean) this.names.set(sessionId, clean);
    else this.names.delete(sessionId);
    if (live && live.size) for (const k of [...this.names.keys()]) if (!live.has(k)) this.names.delete(k);
    while (this.names.size > MAX_ENTRIES) this.names.delete(this.names.keys().next().value as string);
    this.save();
    return clean;
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(Object.fromEntries(this.names))}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, this.file);
  }
}
