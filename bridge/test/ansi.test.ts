import assert from "node:assert/strict";
import test from "node:test";
import { bufferToFrame, lineToAnsi, sgrFor } from "../src/iterm2/ansi.ts";
import { toSrgbHex } from "../src/iterm2/color.ts";
import { parseLsof } from "../src/server/ports.ts";

test("SGR mapping for palette, rgb and attributes", () => {
  assert.equal(sgrFor({ fgStandard: 1 }), "31");
  assert.equal(sgrFor({ fgStandard: 9 }), "91");
  assert.equal(sgrFor({ fgStandard: 200 }), "38;5;200");
  assert.equal(sgrFor({ bgRgb: { red: 1, green: 2, blue: 3 } }), "48;2;1;2;3");
  assert.equal(sgrFor({ bold: true, underline: true, fgAlternate: "DEFAULT" }), "1;4");
  assert.equal(sgrFor(undefined), "");
});

test("line with styles, blanks and NUL cells", () => {
  const line = {
    text: "hi\u0000x",
    code_points_per_cell: [{ num_code_points: 1, repeats: 4 }],
    style: [{ fgStandard: 2, repeats: 2 }, { repeats: 2 }],
  };
  assert.equal(lineToAnsi(line), "\x1b[0m\x1b[0;32mhi\x1b[0m x\x1b[0m");
});

test("control characters never pass through", () => {
  const s = lineToAnsi({ text: "a\x1b]0;x\x07b", style: [] });
  assert.ok(!s.slice(4, -4).includes("\x07"));
  assert.equal((s.match(/\x1b/g) ?? []).length, 2);
});

test("frame is a full repaint with the cursor relative to the screen", () => {
  const buf = {
    contents: [{ text: "one" }, { text: "two" }],
    cursor: { x: 3, y: 101 },
    windowed_coord_range: { coord_range: { start: { x: 0, y: 100 } } },
  };
  const f = bufferToFrame(buf, 80);
  assert.equal(f.rows, 2);
  assert.deepEqual(f.cursor, { x: 3, y: 1 });
  assert.ok(f.ansi.startsWith("\x1b[H\x1b[2J"));
  assert.ok(f.ansi.endsWith("\x1b[2;4H"));
  assert.ok(f.ansi.includes("one\x1b[0m\r\n"));
});

test("group colors normalize to sRGB hex", () => {
  assert.equal(toSrgbHex("#ABCDEF"), "#abcdef");
  assert.equal(toSrgbHex("p3#ff0000"), "#ff0000");
  assert.match(toSrgbHex("p3#b990d4")!, /^#[0-9a-f]{6}$/);
  assert.equal(toSrgbHex(""), null);
});

test("lsof parsing keeps only loopback and wildcard listeners", () => {
  const out = "p100\ncnode\nn*:3000\nn127.0.0.1:3001\np200\ncpython\nn100.64.0.1:8000\nn[::1]:5173\n";
  assert.deepEqual(parseLsof(out), [
    { port: 3000, pid: 100, process: "node", listeners: [{ host: "*", pid: 100 }] },
    { port: 3001, pid: 100, process: "node", listeners: [{ host: "127.0.0.1", pid: 100 }] },
    { port: 5173, pid: 200, process: "python", listeners: [{ host: "[::1]", pid: 200 }] },
  ]);
});
