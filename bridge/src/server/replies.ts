// `replies`: Claude's recent answers in a tab as their source text (markdown), read from the tab's own
// transcript. Copying from the terminal render drags in hard wraps, quote bars and indentation, so
// the phone copies from here instead. Only the conversation the pane's verified hooks named
// (lastclaude.ts) is read, from a config folder of a known account, never a path from the client.
import fs from "node:fs";
import path from "node:path";
import { CLAUDE_SESSION_RE, projectSlug } from "./lastclaude.ts";

/** The end of a transcript is read first, then further back (screenshots fill the tail) up to the cap. */
export const TAIL_BYTES = 4 * 1024 * 1024;
export const MAX_READ_BYTES = 32 * 1024 * 1024;
/** Lines this long are pasted images or huge tool output: never a reply, skipped unparsed. */
const MAX_LINE = 256 * 1024;
export const MAX_REPLY = 64 * 1024;
export const MAX_PROMPT = 8 * 1024;
export const MAX_REPLIES = 20;

/** `text`: every text block of the turn (narration included). `final`: the last one, the answer itself. */
export interface Reply { prompt: string; text: string; final: string }

/**
 * Text for copying: drops control characters (newlines and tabs stay) and bidi overrides, but keeps
 * ZWJ, variation selectors and soft hyphens, so emoji and words copy exactly as Claude wrote them.
 */
export function cleanCopy(s: string, max: number): string {
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, max);
}

/** The prompt header as a person would read it: harness wrappers become short labels. */
export function promptLabel(p: string): string | null {
  const t = p.trim();
  if (/^<(local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)/.test(t)) return null;
  if (t.startsWith("<command-")) return /<command-name>([^<]{1,80})<\/command-name>/.exec(t)?.[1] ?? null;
  if (t.startsWith("<task-notification")) {
    const sum = /<summary>([^<]{1,200})<\/summary>/.exec(t)?.[1];
    return "Background task finished" + (sum ? `: ${sum}` : "");
  }
  if (t.startsWith("<bash-input>")) return "! " + (/<bash-input>([\s\S]{0,400}?)<\/bash-input>/.exec(t)?.[1] ?? "");
  // Pasted blocks: keep the words typed around them, mark the paste.
  if (/<pasted_content[\s>]/.test(t)) return t.replace(/<pasted_content[\s\S]*?<\/pasted_content>/g, "[pasted text]").trim();
  return t;
}

/** The transcript of a conversation in the first config folder that has it, or null. */
export function findTranscript(claudeSessionId: string, cwd: string, configDirs: string[]): string | null {
  if (!CLAUDE_SESSION_RE.test(claudeSessionId) || !cwd.startsWith("/")) return null;
  for (const dir of configDirs) {
    const f = path.join(dir, "projects", projectSlug(cwd), `${claudeSessionId}.jsonl`);
    try { if (fs.lstatSync(f).isFile()) return f; } catch { /* next */ }
  }
  // Kept under another folder (an entry from before the start folder was kept): the id is unique.
  for (const dir of configDirs) {
    let names: string[] = [];
    try { names = fs.readdirSync(path.join(dir, "projects")); } catch { continue; }
    for (const n of names) {
      const f = path.join(dir, "projects", n, `${claudeSessionId}.jsonl`);
      try { if (fs.lstatSync(f).isFile()) return f; } catch { /* next */ }
    }
  }
  return null;
}

type Block = { type?: unknown; text?: unknown };

/** A real prompt the user typed: not a tool result, not a meta or sidechain line. */
function promptText(o: Record<string, unknown>): string | null {
  if (o.type !== "user" || o.isMeta || o.isSidechain) return null;
  const c = (o.message as { content?: unknown } | undefined)?.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c) || c.some((b: Block) => b?.type === "tool_result")) return null;
  const t = c.filter((b: Block) => b?.type === "text" && typeof b.text === "string").map((b: Block) => b.text as string).join("\n");
  return t || null;
}

/** Turns of the transcript text, oldest first, last `max` with a non-empty answer. */
export function parseReplies(jsonl: string, max = MAX_REPLIES): Reply[] {
  const turns: { prompt: string; parts: string[] }[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.startsWith("{") || line.length > MAX_LINE) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(line); } catch { continue; }
    const p = promptText(o);
    if (p !== null) {
      const label = promptLabel(p);
      if (label === null) continue;
      turns.push({ prompt: label, parts: [] });
      continue;
    }
    if (o.type !== "assistant" || o.isSidechain) continue;
    const c = (o.message as { content?: unknown } | undefined)?.content;
    if (!Array.isArray(c)) continue;
    for (const b of c as Block[]) {
      if (b?.type !== "text" || typeof b.text !== "string" || !b.text.trim()) continue;
      if (!turns.length) turns.push({ prompt: "", parts: [] });
      turns[turns.length - 1].parts.push(b.text);
    }
  }
  return turns.filter((t) => t.parts.length).slice(-max).map((t) => ({
    prompt: cleanCopy(t.prompt, MAX_PROMPT).trim(),
    text: cleanCopy(t.parts.join("\n\n"), MAX_REPLY).trim(),
    final: cleanCopy(t.parts[t.parts.length - 1], MAX_REPLY).trim(),
  }));
}

/** Reads the tail of a transcript, further back while it holds fewer than `max` answers. */
export function readReplies(file: string, max = MAX_REPLIES, tail = TAIL_BYTES, cap = MAX_READ_BYTES): Reply[] {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    for (let want = tail; ; want *= 2) {
      const len = Math.min(size, want, cap);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let s = buf.toString("utf8");
      if (len < size) s = s.slice(s.indexOf("\n") + 1);
      const r = parseReplies(s, max);
      if (r.length >= max || len >= size || len >= cap) return r;
    }
  } finally { fs.closeSync(fd); }
}
