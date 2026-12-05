import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_PROMPT_BYTES, hasPrompts, listPrompts } from "../src/server/prompts.ts";

test("prompts: reads .txt and .md in numeric order, strips the number from the label and control characters", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prompts-"));
  fs.writeFileSync(path.join(dir, "10 Later.txt"), "ten");
  fs.writeFileSync(path.join(dir, "2 Ask why.txt"), "why?\r\nreally\x1b[31m");
  fs.writeFileSync(path.join(dir, "1 Framework.md"), "  frame\n\tit  ");
  fs.writeFileSync(path.join(dir, "notes.json"), "{}");
  fs.writeFileSync(path.join(dir, ".hidden.txt"), "no");
  fs.writeFileSync(path.join(dir, "empty.txt"), "   ");
  fs.writeFileSync(path.join(dir, "big.txt"), "x".repeat(MAX_PROMPT_BYTES + 1));
  fs.mkdirSync(path.join(dir, "folder.txt"));
  const p = listPrompts(dir)!;
  assert.deepEqual(p.map((x) => x.name), ["1 Framework", "2 Ask why", "10 Later"]);
  assert.deepEqual(p.map((x) => x.label), ["Framework", "Ask why", "Later"]);
  assert.equal(p[0].text, "frame\n\tit");
  assert.equal(p[1].text, "why?\nreally[31m");
  assert.ok(hasPrompts(dir));
});

test("prompts: a symlinked folder works, a missing one is null", () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), "prompts-real-"));
  fs.writeFileSync(path.join(real, "Handoff.txt"), "hand it off");
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "prompts-home-")), "prompts");
  fs.symlinkSync(real, link);
  assert.deepEqual(listPrompts(link), [{ name: "Handoff", label: "Handoff", text: "hand it off" }]);
  assert.equal(listPrompts(path.join(real, "nope")), null);
  assert.equal(hasPrompts(path.join(real, "nope")), false);
});
