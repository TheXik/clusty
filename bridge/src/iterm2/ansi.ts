// Converts iTerm2 GetBuffer line contents (with styles) into ANSI strings.
import type { Msg } from "./connection.ts";
import type { ScreenFrame } from "../terminal/types.ts";

export type { ScreenFrame } from "../terminal/types.ts";

const ESC = "\x1b";

function rgb(c: Msg): string {
  return `${c.red ?? 0};${c.green ?? 0};${c.blue ?? 0}`;
}

/** SGR parameters for one CellStyle. Empty string = default style. */
export function sgrFor(s: Msg | undefined): string {
  if (!s) return "";
  const p: string[] = [];
  if (s.bold) p.push("1");
  if (s.faint) p.push("2");
  if (s.italic) p.push("3");
  if (s.underline) p.push("4");
  if (s.blink) p.push("5");
  if (s.inverse) p.push("7");
  if (s.invisible) p.push("8");
  if (s.strikethrough) p.push("9");
  if (s.fgStandard !== undefined && s.fgStandard !== null) {
    const n = Number(s.fgStandard);
    p.push(n < 8 ? String(30 + n) : n < 16 ? String(90 + n - 8) : `38;5;${n}`);
  } else if (s.fgRgb) {
    p.push(`38;2;${rgb(s.fgRgb)}`);
  } else if (s.fgAlternate === "REVERSED_DEFAULT") {
    p.push("7");
  }
  if (s.bgStandard !== undefined && s.bgStandard !== null) {
    const n = Number(s.bgStandard);
    p.push(n < 8 ? String(40 + n) : n < 16 ? String(100 + n - 8) : `48;5;${n}`);
  } else if (s.bgRgb) {
    p.push(`48;2;${rgb(s.bgRgb)}`);
  }
  if (s.underlineColor && s.underline) p.push(`58;2;${rgb(s.underlineColor)}`);
  return p.join(";");
}

/** True for code points that take two terminal cells (CJK, fullwidth, most emoji). */
export function isWide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Expands run-length styles into one entry per cell. */
function expandStyles(styles: Msg[] | undefined): Msg[] {
  const out: Msg[] = [];
  for (const s of styles ?? []) {
    const n = Math.max(1, Number(s.repeats ?? 1));
    for (let i = 0; i < n; i++) out.push(s);
  }
  return out;
}

/** Splits `text` into per-cell strings using code_points_per_cell. */
export function cellsOf(line: Msg): string[] {
  const cps = Array.from(String(line.text ?? ""));
  const cells: string[] = [];
  let ti = 0;
  const runs: Msg[] = line.code_points_per_cell?.length
    ? line.code_points_per_cell
    : [{ num_code_points: 1, repeats: cps.length }];
  for (const run of runs) {
    const n = run.num_code_points ?? 1;
    const reps = run.repeats ?? 1;
    for (let r = 0; r < reps; r++) {
      cells.push(cps.slice(ti, ti + n).join(""));
      ti += n;
    }
  }
  return cells;
}

/** One line as an ANSI string. Starts and ends with an SGR reset. */
export function lineToAnsi(line: Msg, maxCols = Infinity): string {
  const cells = cellsOf(line);
  const styles = expandStyles(line.style);
  let out = `${ESC}[0m`;
  let cur = "";
  let col = 0;
  let prevWide = false;
  for (let i = 0; i < cells.length && col < maxCols; i++) {
    let ch = cells[i];
    if (ch === "") {
      // Empty cell: the right half of a wide char, or an uninitialized cell (blank).
      if (prevWide) { prevWide = false; continue; }
      ch = " ";
    }
    ch = ch.replace(/\u0000/g, " ");
    // Never forward control characters from screen contents.
    ch = ch.replace(/[\u0001-\u001f\u007f-\u009f]/g, " ");
    const sgr = sgrFor(styles[i]);
    if (sgr !== cur) {
      out += sgr ? `${ESC}[0;${sgr}m` : `${ESC}[0m`;
      cur = sgr;
    }
    out += ch;
    const cp = ch.codePointAt(0) ?? 32;
    prevWide = isWide(cp);
    col += 1;
  }
  return out + `${ESC}[0m`;
}


/** Full repaint frame: ESC[H ESC[2J + SGR-styled rows, cursor placed at the end. */
export function bufferToFrame(buf: Msg, cols: number): ScreenFrame {
  const lines: Msg[] = buf.contents ?? [];
  const firstY = Number(buf.windowed_coord_range?.coord_range?.start?.y ?? buf.num_lines_above_screen ?? 0);
  const rows = lines.length;
  const cx = Number(buf.cursor?.x ?? 0);
  const cy = Math.max(0, Math.min(rows - 1, Number(buf.cursor?.y ?? 0) - firstY));
  const body = lines.map((l) => lineToAnsi(l, cols)).join("\r\n");
  const ansi = `${ESC}[H${ESC}[2J${body}${ESC}[0m${ESC}[${cy + 1};${cx + 1}H`;
  return { cols, rows, cursor: { x: cx, y: cy }, ansi };
}

/** Plain text of a buffer (for tests and the agent reader). */
export function bufferToText(buf: Msg): string[] {
  return (buf.contents ?? []).map((l: Msg) => String(l.text ?? "").replace(/\u0000/g, " "));
}
