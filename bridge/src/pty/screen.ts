// A headless terminal emulator per PTY session (@xterm/headless): the holder's byte stream goes in,
// the shapes the rest of the bridge already knows come out (ScreenFrame, trailing lines with SGR
// styles, plain text). The same SGR rules as iterm2/ansi.ts, so the phone sees no difference.
import xterm from "@xterm/headless";
import type { ScreenFrame } from "../terminal/types.ts";

type Term = InstanceType<typeof xterm.Terminal>;
type Line = NonNullable<ReturnType<Term["buffer"]["active"]["getLine"]>>;
type Cell = NonNullable<ReturnType<Line["getCell"]>>;

const ESC = "\x1b";

function color(c: Cell, fg: boolean): string | null {
  const palette = fg ? c.isFgPalette() : c.isBgPalette();
  const rgb = fg ? c.isFgRGB() : c.isBgRGB();
  const v = fg ? c.getFgColor() : c.getBgColor();
  if (palette) {
    if (v < 8) return String((fg ? 30 : 40) + v);
    if (v < 16) return String((fg ? 90 : 100) + v - 8);
    return `${fg ? 38 : 48};5;${v}`;
  }
  if (rgb) return `${fg ? 38 : 48};2;${(v >> 16) & 255};${(v >> 8) & 255};${v & 255}`;
  return null;
}

/** SGR parameters of one cell. Empty string = default style. */
export function cellSgr(c: Cell): string {
  const p: string[] = [];
  if (c.isBold()) p.push("1");
  if (c.isDim()) p.push("2");
  if (c.isItalic()) p.push("3");
  if (c.isUnderline()) p.push("4");
  if (c.isBlink()) p.push("5");
  if (c.isInverse()) p.push("7");
  if (c.isInvisible()) p.push("8");
  if (c.isStrikethrough()) p.push("9");
  const fg = color(c, true);
  if (fg) p.push(fg);
  const bg = color(c, false);
  if (bg) p.push(bg);
  return p.join(";");
}

/** One buffer line as an ANSI string, starting and ending with an SGR reset. Never control characters. */
export function lineAnsi(line: Line, cols: number): string {
  let out = `${ESC}[0m`;
  let cur = "";
  let cell: Cell | undefined;
  for (let x = 0; x < cols; x++) {
    cell = line.getCell(x, cell);
    if (!cell) break;
    if (cell.getWidth() === 0) continue; // right half of a wide character
    const ch = (cell.getChars() || " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
    const sgr = cellSgr(cell);
    if (sgr !== cur) {
      out += sgr ? `${ESC}[0;${sgr}m` : `${ESC}[0m`;
      cur = sgr;
    }
    out += ch;
  }
  return out + `${ESC}[0m`;
}

export class Screen {
  readonly term: Term;
  title = "";
  /** ms of the last BEL the program rang. */
  bellAt = 0;

  constructor(cols: number, rows: number, scrollback = 5000) {
    this.term = new xterm.Terminal({ cols, rows, scrollback, allowProposedApi: true, logLevel: "off" });
    this.term.onTitleChange((t) => { this.title = t; });
    this.term.onBell(() => { this.bellAt = Date.now(); });
    // The emulator's own answers to queries (cursor reports, device attributes) are never sent: the
    // real outer terminal answers those.
  }

  write(data: Uint8Array): void { this.term.write(data); }

  /** Resolves once every byte written so far is parsed. */
  flush(): Promise<void> { return new Promise((r) => this.term.write("", r)); }

  resize(cols: number, rows: number): void {
    if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
  }

  get cols(): number { return this.term.cols; }
  get rows(): number { return this.term.rows; }

  async frame(): Promise<ScreenFrame> {
    await this.flush();
    const b = this.term.buffer.active;
    const { cols, rows } = this.term;
    const lines: string[] = [];
    for (let y = 0; y < rows; y++) {
      const l = b.getLine(b.baseY + y);
      lines.push(l ? lineAnsi(l, cols) : `${ESC}[0m${ESC}[0m`);
    }
    const x = Math.max(0, Math.min(cols - 1, b.cursorX));
    const y = Math.max(0, Math.min(rows - 1, b.cursorY));
    return { cols, rows, cursor: { x, y }, ansi: `${ESC}[H${ESC}[2J${lines.join("\r\n")}${ESC}[0m${ESC}[${y + 1};${x + 1}H` };
  }

  async text(): Promise<string> {
    await this.flush();
    const b = this.term.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < this.term.rows; y++) out.push(b.getLine(b.baseY + y)?.translateToString(true) ?? "");
    return out.join("\n");
  }

  async trailing(count: number): Promise<{ text: string; ansi: string }[]> {
    await this.flush();
    const b = this.term.buffer.active;
    const n = Math.max(1, Math.min(b.length, Math.floor(count)));
    const out: { text: string; ansi: string }[] = [];
    for (let i = b.length - n; i < b.length; i++) {
      const l = b.getLine(i);
      if (l) out.push({ text: l.translateToString(true), ansi: lineAnsi(l, this.term.cols) });
    }
    return out;
  }

  dispose(): void { this.term.dispose(); }
}
