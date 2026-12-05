// Renders the bridge's real Claude Code dialog fixtures into frames with the bridge's own renderer,
// with styles, a NUL cell and blank rows, plus the text the bridge hashes (freshScreenText rows).
import fs from "node:fs";
import { bufferToFrame } from "../../../bridge/src/iterm2/ansi.ts";
import { parseDialog } from "../../../bridge/src/server/dialog.ts";

const dir = new URL("../../../bridge/test/fixtures/", import.meta.url);
const out = [];
for (const name of ["claude-bash-dialog.real.txt", "claude-edit-dialog.real.txt", "claude-spoof-output.real.txt"]) {
  let text = fs.readFileSync(new URL(name, dir), "utf8");
  if (text.endsWith("\n")) text = text.slice(0, -1);
  const rows = text.split("\n");
  rows.splice(2, 0, "", "   ", "a\u0000b"); // blank, whitespace-only and NUL rows must survive
  const contents = rows.map((t, i) => ({ text: t, style: i % 2 ? [{ fgStandard: 2, bold: true, repeats: 4 }, { repeats: 4000 }] : [] }));
  const buf = { contents, cursor: { x: 0, y: rows.length - 1 } };
  const screen = contents.map((l) => l.text.replace(/\u0000/g, " ")).join("\n"); // = freshScreenText
  out.push({ name, frame: { sessionId: "s", ...bufferToFrame(buf, 400) }, screen, hash: parseDialog(screen)?.hash ?? null });
}
console.log(JSON.stringify(out));
