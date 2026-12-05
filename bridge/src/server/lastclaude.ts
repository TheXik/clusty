// Which Claude Code conversation each terminal pane ran last, so "Resume" in a tab continues THAT
// tab's conversation (`claude --resume <id>`) instead of `claude --continue`, which picks the newest
// conversation in the folder, often one from another terminal. Fed only by verified hook lines
// (the hook's parent is the pane's own Claude). Kept in <PAJAMA_HOME>/last-claude.json (0600), so a
// bridge restart keeps it: iTerm2 session ids live as long as the tab.
import fs from "node:fs";
import path from "node:path";

/** Claude Code session ids are UUIDs. Only this shape is ever typed into a shell. */
export const CLAUDE_SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ENTRIES = 500;

export interface LastClaude {
  claudeSessionId: string; cwd: string; at: number;
  /** The pane's chat before this one (a /clear starts a new id whose transcript may not exist yet). */
  prev?: { claudeSessionId: string; cwd: string };
}

/** Claude Code's transcript folder name for a cwd: every character that is not a letter or digit becomes `-`. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

export class LastClaudeStore {
  private map = new Map<string, LastClaude>();
  private loaded = false;
  private file: string;
  constructor(file: string) { this.file = file; }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as Record<string, LastClaude>;
      for (const [pane, e] of Object.entries(raw ?? {})) {
        if (e && typeof e.cwd === "string" && e.cwd.startsWith("/") && CLAUDE_SESSION_RE.test(String(e.claudeSessionId)) && Number.isFinite(e.at)) {
          const prev = e.prev && typeof e.prev.cwd === "string" && e.prev.cwd.startsWith("/") && CLAUDE_SESSION_RE.test(String(e.prev.claudeSessionId))
            ? { claudeSessionId: e.prev.claudeSessionId, cwd: e.prev.cwd } : undefined;
          this.map.set(pane, { claudeSessionId: e.claudeSessionId, cwd: e.cwd, at: e.at, ...(prev ? { prev } : {}) });
        }
      }
    } catch { /* missing or corrupt: start empty */ }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch { /* best effort: resume falls back to --continue */ }
  }

  /**
   * A verified Claude hook line of a pane. The folder kept is the one the conversation STARTED in
   * (its transcript lives there): a later `cd` inside the conversation changes the hook's cwd only.
   */
  note(pane: string, claudeSessionId: string, cwd: string | undefined, now = Date.now()): void {
    if (!CLAUDE_SESSION_RE.test(claudeSessionId) || !cwd?.startsWith("/")) return;
    this.load();
    const cur = this.map.get(pane);
    if (cur && cur.claudeSessionId === claudeSessionId) { cur.at = now; return; }
    this.map.delete(pane);
    this.map.set(pane, { claudeSessionId, cwd, at: now, ...(cur ? { prev: { claudeSessionId: cur.claudeSessionId, cwd: cur.cwd } } : {}) });
    while (this.map.size > MAX_ENTRIES) this.map.delete(this.map.keys().next().value as string);
    this.save();
  }

  get(pane: string): LastClaude | null {
    this.load();
    return this.map.get(pane) ?? null;
  }

  /**
   * The conversation to resume in this pane, with the folder it must run in (Claude resumes by id only
   * inside the conversation's own project folder). Null when its transcript is not in the account's
   * config folder (another account cannot resume it) or the folder is gone.
   */
  resumable(pane: string, configDir: string): { id: string; cwd: string } | null {
    const e = this.get(pane);
    if (!e) return null;
    for (const c of [e, e.prev]) {
      if (!c) continue;
      try {
        if (fs.statSync(c.cwd).isDirectory() && fs.statSync(path.join(configDir, "projects", projectSlug(c.cwd), `${c.claudeSessionId}.jsonl`)).isFile()) {
          return { id: c.claudeSessionId, cwd: c.cwd };
        }
      } catch { /* next */ }
    }
    return null;
  }
}
