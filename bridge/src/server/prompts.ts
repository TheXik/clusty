// Saved prompts for the phone's composer. They are the .txt (or .md) files in ~/.pajama/prompts,
// which may be a symlink to the folder a desktop prompt picker reads, so both show the same list.
// Read fresh on every request: a file added or edited on the Mac shows up on the next open.
import fs from "node:fs";
import path from "node:path";
import { paths } from "../config.ts";

export const MAX_PROMPTS = 60;
export const MAX_PROMPT_BYTES = 16 * 1024;

export interface SavedPrompt {
  /** The file name without its extension, used for order ("1 Framework"). */
  name: string;
  /** What the phone shows: the name without a leading number ("Framework"). */
  label: string;
  text: string;
}

export function promptsDir(home = paths.home): string {
  return path.join(home, "prompts");
}

/** Null when the folder is missing, so the bridge does not advertise the feature. */
export function listPrompts(dir = promptsDir()): SavedPrompt[] | null {
  let names: string[];
  try {
    if (!fs.statSync(dir).isDirectory()) return null;
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const out: SavedPrompt[] = [];
  for (const f of names.filter((n) => /\.(txt|md)$/i.test(n) && !n.startsWith(".")).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))) {
    if (out.length >= MAX_PROMPTS) break;
    const file = path.join(dir, f);
    try {
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > MAX_PROMPT_BYTES) continue;
      // Keep newlines and tabs, drop every other control character (no escape sequences reach a pane).
      const text = fs.readFileSync(file, "utf8").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim();
      if (!text) continue;
      const name = f.replace(/\.(txt|md)$/i, "").slice(0, 100);
      out.push({ name, label: name.replace(/^\d+[\s._-]+/, "") || name, text });
    } catch {
      continue;
    }
  }
  return out;
}

/** For the hello features: the folder exists (cheap, no file reads). */
export function hasPrompts(dir = promptsDir()): boolean {
  try { return fs.statSync(dir).isDirectory(); } catch { return false; }
}
