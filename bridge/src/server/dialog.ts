// Claude Code permission dialogs as the watch sees them (PLAN "Watch answers to Claude permission prompts").
// The watch hashes the dialog it rendered, the bridge recomputes the hash from a fresh screen read, and
// refuses any option that is not plainly Yes or No (allowlist).
import crypto from "node:crypto";

/** The question row: exactly one space of indent, as Claude Code draws it. */
const QUESTION_RE = /^ Do you want to\b/;
/** An option row: " ❯ 1. Yes" or "   2. No" (one space, cursor or space, one space, digit, ". "). */
const OPTION_RE = /^ ([❯> ]) (\d)\. (\S.*)$/;
/** A wrapped option continues at column 6 or deeper. */
const CONTINUATION_RE = /^ {6,}\S/;
/** The dialog's own top border: a row of only "─", as wide as the screen, starting at column 0. */
const BORDER_RE = /^─+$/;
/** The only options a watch may pick. Anything else (always allow, switch mode, don't ask again, for this session, ...) is refused. */
const ANSWERABLE_RE = /^(?:Yes|No|No, and tell Claude what to do differently(?: \(esc\))?)$/;
/** Claude shortened something inside the dialog ("… +12 lines", "(ctrl+o to expand)", a row cut with "…"). */
const TRUNCATED_RE = /… \+\d+ lines|ctrl\+o to expand|…\)?$/;
/** A wrapped question row: Claude's one-space indent, and not anything that looks like an option. */
const QUESTION_TAIL_RE = /^ (?![❯>]? *\d\.)\S/;
/** At most this many rows of a wrapped question between the "Do you want to" row and the first option. */
const MAX_QUESTION_ROWS = 3;

export interface DialogOption { n: number; text: string; selected: boolean; answerable: boolean }
export interface Dialog { block: string; hash: string; options: DialogOption[] }

const cpLen = (s: string) => [...s].length;

/**
 * Normalization, identical on the watch (PLAN "Watch answers to Claude permission prompts"):
 * 1. Split the visible screen into rows, NUL -> space, strip trailing whitespace of every row.
 *    width = the longest row in Unicode code points.
 * 2. end = the last option row (OPTION_RE). Following rows that match CONTINUATION_RE belong to it
 *    (a wrapped option), end moves down over them. The option run is the contiguous block of option
 *    and continuation rows ending at end, it must start with an option row.
 * 3. q = the nearest row above the run matching QUESTION_RE, at most MAX_QUESTION_ROWS rows above it,
 *    every row in between a wrapped question (QUESTION_TAIL_RE: one-space indent, not option-like). None = no dialog.
 * 4. top = the nearest row above q that is only "─" and exactly `width` code points long (the real
 *    top border at column 0, never a row of dialog content, which Claude always indents). None = no dialog.
 *    If any row in top..end looks truncated (TRUNCATED_RE), the user cannot see what they approve,
 *    so there is no dialog either. A dialog taller than the screen loses its top border and fails step 4.
 * 5. block = rows[top..end] joined with "\n", where in option rows the cursor ("❯"/">" at column 1)
 *    becomes a space, so moving the highlight keeps the hash. hash = lowercase hex SHA-256 of the
 *    block as UTF-8.
 * 6. Option text = the row text after "N. " plus its continuation rows (trimmed, joined with one
 *    space). answerable = the text is exactly "Yes", "No" or "No, and tell Claude what to do
 *    differently" (optionally followed by " (esc)").
 */
export function parseDialog(screen: string): Dialog | null {
  return locateDialog(screen)?.dialog ?? null;
}

/** parseDialog plus where the dialog sits: rows of the screen, its top border, question and last row. */
function locateDialog(screen: string): { dialog: Dialog; rows: string[]; top: number; q: number; end: number } | null {
  const rows = screen.split("\n").map((r) => r.replace(/\u0000/g, " ").replace(/\s+$/u, ""));
  const width = Math.max(0, ...rows.map(cpLen));
  let last = -1;
  for (let i = rows.length - 1; i >= 0; i--) if (OPTION_RE.test(rows[i])) { last = i; break; }
  if (last < 0) return null;
  let end = last;
  while (end + 1 < rows.length && CONTINUATION_RE.test(rows[end + 1]) && !OPTION_RE.test(rows[end + 1])) end++;
  let runStart = last;
  while (runStart > 0 && (OPTION_RE.test(rows[runStart - 1]) || CONTINUATION_RE.test(rows[runStart - 1]))) runStart--;
  while (runStart <= last && !OPTION_RE.test(rows[runStart])) runStart++; // a question tail is not part of the run
  let q = -1;
  for (let i = runStart - 1; i >= Math.max(0, runStart - 1 - MAX_QUESTION_ROWS); i--) {
    if (QUESTION_RE.test(rows[i])) { q = i; break; }
    if (!QUESTION_TAIL_RE.test(rows[i])) break; // only a wrapped question may sit between it and the options
  }
  if (q < 0) return null;
  let top = -1;
  for (let i = q - 1; i >= 0; i--) if (BORDER_RE.test(rows[i]) && cpLen(rows[i]) === width) { top = i; break; }
  if (top < 0) return null;
  for (let i = top; i <= end; i++) if (TRUNCATED_RE.test(rows[i])) return null;
  const block = rows.slice(top, end + 1)
    .map((r) => (OPTION_RE.test(r) ? r.replace(/^ [❯>]/, "  ") : r))
    .join("\n");
  const options: DialogOption[] = [];
  for (let i = runStart; i <= end; i++) {
    const m = rows[i].match(OPTION_RE);
    if (m) options.push({ n: Number(m[2]), text: m[3].trim(), selected: m[1] !== " ", answerable: false });
    else if (options.length) options[options.length - 1].text += " " + rows[i].trim();
  }
  for (const o of options) o.answerable = ANSWERABLE_RE.test(o.text);
  return { dialog: { block, hash: crypto.createHash("sha256").update(block, "utf8").digest("hex"), options }, rows, top, q, end };
}

/**
 * Tools whose prompt may be approved without opening the app (notification Yes, watch). They only
 * read local files. Not WebFetch or WebSearch (they send data out), not Bash, not any edit.
 */
export const READ_ONLY_TOOLS: readonly string[] = ["Read", "Grep", "Glob", "LS", "NotebookRead"];
/** A dialog header ("Bash command", "Edit file", ...) that names a step with side effects. */
const SIDE_EFFECT_HEADER_RE = /command|edit|create|write|delete|fetch|web|tool use|mcp/i;
/** Claude's own tool call line, drawn right above its permission dialog: "⏺ Read(src/a.ts)". */
const TOOL_LINE_RE = /^⏺ ([A-Za-z][A-Za-z0-9_]{0,63})\((.*)$/;
/** Separator rows inside the dialog. */
const DASH_RE = /^\s*╌+\s*$/;
export const PROMPT_COMMAND_MAX = 100;

export interface PromptInfo {
  /** parseDialog's hash of the dialog. */
  hash: string;
  /** Tool name from the tool call line above the dialog, null when there is none. */
  tool: string | null;
  /** One line, at most PROMPT_COMMAND_MAX code points: the command (Bash) or the target (other tools). */
  command: string;
  /** Approvable without opening the app: a READ_ONLY_TOOLS tool under a header without side effects. */
  readOnly: boolean;
}

/** One line of program text for a lock screen: no control or bidi characters, single spaces, capped. */
export function promptLine(s: string, max = PROMPT_COMMAND_MAX): string {
  const one = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, " ").replace(/\s+/g, " ").trim();
  return [...one].slice(0, max).join("");
}

/** What a permission dialog on screen asks: tool, command, hash, and whether it is read-only. Null without a dialog. */
export function promptInfo(screen: string): PromptInfo | null {
  const at = locateDialog(screen);
  if (!at) return null;
  const { dialog, rows, top, q } = at;
  // The tool call line: the nearest column-0 row above the border, past blanks and indented rows
  // (its own wrapped arguments, "⎿ Waiting…"). Anything else at column 0 first means no tool line.
  let tool: string | null = null;
  let args = "";
  for (let i = top - 1; i >= Math.max(0, top - 40); i--) {
    const r = rows[i];
    if (!r.trim() || /^\s/.test(r)) continue;
    const m = TOOL_LINE_RE.exec(r);
    if (m) { tool = m[1]; args = m[2].replace(/\)$/, ""); }
    break;
  }
  const inner = rows.slice(top + 1, q);
  const header = (inner[0] ?? "").trim();
  const body = inner.slice(1).filter((r) => !/^ Tip:/.test(r));
  const sections: string[][] = [[]];
  for (const r of body) {
    if (DASH_RE.test(r)) sections.push([]);
    else sections[sections.length - 1].push(r.replace(/^\s*│\s?/, "").trim());
  }
  const join = (rs: string[] | undefined) => (rs ?? []).filter(Boolean).join(" ");
  const bash = tool === "Bash" || /command/i.test(header);
  const command = promptLine((bash ? join(sections[1]) || join(sections[0]) : join(sections[0]) || join(sections[1])) || args);
  const readOnly = tool !== null && READ_ONLY_TOOLS.includes(tool) && !!header && !SIDE_EFFECT_HEADER_RE.test(header);
  return { hash: dialog.hash, tool, command, readOnly };
}

export type DialogVerdict = { ok: true } | { ok: false; code: "E_TARGET_CHANGED" | "E_OPTION_REFUSED"; message: string };

/**
 * Keys a watch may send into an open dialog. Everything else (up, down, tab, shift-tab, ctrl-z, ...) is
 * refused. No arrows, so Enter can only confirm the highlight the hash was checked against.
 */
const DIALOG_KEYS = new Set(["enter", "esc", "ctrl-c"]);

/**
 * Checks a watch answer against the dialog on screen right now: same hash, and the answer only ever
 * selects an answerable option (a digit for it, or Enter while it is highlighted).
 */
export function checkDialogAnswer(screen: string, dialogHash: string, answer: { text?: string; key?: string }): DialogVerdict {
  const d = parseDialog(screen);
  if (!d) return { ok: false, code: "E_TARGET_CHANGED", message: "E_TARGET_CHANGED: no permission dialog on screen" };
  if (d.hash !== dialogHash.toLowerCase()) return { ok: false, code: "E_TARGET_CHANGED", message: "E_TARGET_CHANGED: the dialog on screen is not the one you answered" };
  const refuse = (why: string): DialogVerdict => ({ ok: false, code: "E_OPTION_REFUSED", message: `E_OPTION_REFUSED: ${why}` });
  if (answer.key !== undefined) {
    if (!DIALOG_KEYS.has(answer.key)) return refuse(`key ${answer.key} is not allowed in a permission dialog`);
    if (answer.key === "enter") {
      const sel = d.options.find((o) => o.selected);
      if (!sel) return refuse("no highlighted option to confirm");
      if (!sel.answerable) return refuse(`the highlighted option "${sel.text.slice(0, 60)}" is not answerable from the watch`);
    }
    return { ok: true };
  }
  const t = String(answer.text ?? "");
  if (!/^\d$/.test(t)) return refuse("only a single option number may be typed into a permission dialog");
  const opt = d.options.find((o) => o.n === Number(t));
  if (!opt) return refuse(`there is no option ${t}`);
  if (!opt.answerable) return refuse(`option ${t} "${opt.text.slice(0, 60)}" is not answerable from the watch`);
  return { ok: true };
}
