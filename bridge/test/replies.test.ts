import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findTranscript, parseReplies, readReplies } from "../src/server/replies.ts";
import { projectSlug } from "../src/server/lastclaude.ts";

const ID = "11111111-2222-3333-4444-555555555555";
const L = (o: unknown) => JSON.stringify(o);
const user = (content: unknown, extra = {}) => L({ type: "user", message: { role: "user", content }, ...extra });
const said = (...content: unknown[]) => L({ type: "assistant", message: { role: "assistant", content } });

const jsonl = [
  L({ type: "permission-mode" }),
  user("co mam napisat"),
  said({ type: "thinking", thinking: "hidden" }),
  said({ type: "text", text: "Do poľa vlož:\n\n> Od 24. 11. 2026 som poistený\n> vo VZP ČR." }),
  said({ type: "tool_use", name: "Read", input: {} }),
  user([{ type: "tool_result", content: "file body" }]),
  said({ type: "text", text: "Hotovo.\u001b[31m" }),
  user("<command-name>/clear</command-name>"),
  user("meta", { isMeta: true }),
  user([{ type: "text", text: "je to moc dlhe" }]),
  said({ type: "text", text: "Kratšie:" }, { type: "text", text: "```\nOd 24. 11.\n```" }),
  user("sidechain q", { isSidechain: true }),
  user("<command-message>ram</command-message>\n<command-name>/ram</command-name>"),
  said({ type: "text", text: "Swap is 91% full." }),
  user("<local-command-stdout>ok</local-command-stdout>"),
  user("no answer yet"),
].join("\n");

test("turns keep the source text: prompt, all text blocks, no tools, thinking or meta", () => {
  const r = parseReplies(jsonl).slice(0, 2);
  assert.equal(r.length, 2);
  assert.ok(!r.some((t) => t.prompt === "/clear"), "a command without an answer is no turn");
  assert.equal(r[0].prompt, "co mam napisat");
  assert.equal(r[0].text, "Do poľa vlož:\n\n> Od 24. 11. 2026 som poistený\n> vo VZP ČR.\n\nHotovo.[31m".replace("[31m", ""));
  assert.equal(r[1].prompt, "je to moc dlhe");
  assert.equal(r[1].text, "Kratšie:\n\n```\nOd 24. 11.\n```");
  assert.equal(r[1].final, "```\nOd 24. 11.\n```", "final is the last text block, without the narration");
  assert.equal(r.length, 2);
  const all = parseReplies(jsonl);
  assert.deepEqual(all.at(-1), { prompt: "/ram", text: "Swap is 91% full.", final: "Swap is 91% full." });
  assert.equal(parseReplies(jsonl, 1).length, 1);
});

test("reads the transcript of the named conversation only, tail-safe", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replies-"));
  const cwd = "/Users/x/code/a b";
  const pdir = path.join(dir, "projects", projectSlug(cwd));
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, `${ID}.jsonl`), jsonl);
  const f = findTranscript(ID, cwd, ["/nope", dir]);
  assert.equal(f, path.join(pdir, `${ID}.jsonl`));
  assert.equal(readReplies(f!).length, 3);
  assert.equal(findTranscript("../../etc/passwd", cwd, [dir]), null);
  assert.equal(findTranscript(ID, "/other", [dir]), f, "found by its unique id under another folder");
});

test("prompt headers read like a person wrote them, emoji copy intact", async () => {
  const { promptLabel, cleanCopy } = await import("../src/server/replies.ts");
  assert.equal(promptLabel("<task-notification><task-id>x</task-id><summary>Agent done</summary></task-notification>"), "Background task finished: Agent done");
  assert.equal(promptLabel("<bash-stdout>hi</bash-stdout>"), null);
  assert.equal(promptLabel("<bash-input>ls -la</bash-input>"), "! ls -la");
  assert.equal(promptLabel("fix this <pasted_content id=\"1\">long log</pasted_content> please"), "fix this [pasted text] please");
  assert.equal(cleanCopy("❤️ 👨‍👩‍👧 a\u202eb\u0007c\tok", 100), "❤️ 👨‍👩‍👧 abc\tok");
});

test("reads further back when the tail holds too few answers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "replies-"));
  const f = path.join(dir, "t.jsonl");
  const big = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(300_000) }] } });
  fs.writeFileSync(f, [user("q1"), said({ type: "text", text: "a1" }), big, big, user("q2"), said({ type: "text", text: "a2" })].join("\n"));
  assert.equal(readReplies(f, 20, 1024).length, 2);
});
