// Live check of Yap Lord's voice against the real OpenAI API (docs/ROUND8.md D): every bridge brief
// line goes through the Realtime engine, the transcript must equal the text sent (verbatim), and the
// time to first audio is measured, cold (new socket) and warm. The /v1/audio/speech fallback is timed
// too while it still exists. Needs ~/.pajama/keys/openai (0600, written by Lukáš). Without it, it skips.
// Run: node scripts/voice-live.ts [--wav <dir>]
import fs from "node:fs";
import path from "node:path";
import { spokenBriefing, type BriefItem } from "../../agent/src/brief.ts";
import { RealtimeTts, sameWords, SpeechTts } from "../src/voice/engine.ts";
import { keyFileProblem, openaiKeyFile, readOpenAIKey } from "../src/voice/key.ts";

const file = openaiKeyFile();
const problem = keyFileProblem(file);
if (problem) {
  console.log(`# SKIP: ${file} ${problem}. Lukáš writes the key himself (chmod 600), then run this again.`);
  process.exit(0);
}
const wavDir = process.argv.includes("--wav") ? process.argv[process.argv.indexOf("--wav") + 1] : null;

const item = (p: Partial<BriefItem>): BriefItem => ({
  tabId: "t", sessionId: Math.random().toString(36), title: "Claude", folder: "~/code/web", status: "working",
  task: null, needs: null, doing: null, updatedAt: Date.now(), ...p,
});
const b = spokenBriefing({
  generatedAt: Date.now(), headline: "",
  items: [
    item({ folder: "~/code/web", status: "waiting", reason: "permission", needs: "Approval to run npm test" }),
    item({ folder: "~/code/personal/phone-agent", status: "working", doing: "Fixing the header layout" }),
    item({ folder: "~/code/thesis", status: "done", doing: "Wrote the results table" }),
    item({ folder: "~/code/api", status: "working", doing: "Running the migrations" }),
  ],
});
const lines = [
  ...b.spoken,
  "Check your phone to approve starting Fix header in WEB.",
  "I could not reach Claude. Try again in a moment.",
  "Should I start it?",
];

function wav(pcm: Buffer): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + pcm.length, 4); h.write("WAVE", 8); h.write("fmt ", 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24);
  h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const key = () => readOpenAIKey(file);
const rt = new RealtimeTts({ key });
let fails = 0;
const ttfa: number[] = [];
for (const [i, text] of lines.entries()) {
  const t0 = performance.now();
  let first = 0;
  const chunks: Buffer[] = [];
  try {
    const r = await rt.synth(text, (c) => { if (!first) first = performance.now(); chunks.push(c); }, new AbortController().signal);
    const pcm = Buffer.concat(chunks);
    const ok = sameWords(r.transcript ?? "", text);
    if (!ok) fails++;
    const ms = Math.round(first - t0);
    ttfa.push(ms);
    console.log(`${ok ? "PASS" : "FAIL"} ${i === 0 ? "cold" : "warm"} ttfa=${ms}ms audio=${(pcm.length / 48000).toFixed(2)}s\n  sent: ${text}\n  said: ${r.transcript ?? "(no transcript)"}`);
    if (wavDir) { fs.mkdirSync(wavDir, { recursive: true }); fs.writeFileSync(path.join(wavDir, `realtime-${i}.wav`), wav(pcm)); }
  } catch (e) {
    fails++;
    console.log(`FAIL ${text}: ${(e as Error).message}`);
  }
}
rt.close();

const sp = new SpeechTts({ key });
if (sp.usable()) {
  const t0 = performance.now();
  let first = 0;
  let n = 0;
  try {
    await sp.synth(lines[0], (c) => { if (!first) first = performance.now(); n += c.length; }, new AbortController().signal);
    console.log(`INFO speech fallback ttfa=${Math.round(first - t0)}ms audio=${(n / 48000).toFixed(2)}s`);
  } catch (e) {
    console.log(`INFO speech fallback failed: ${(e as Error).message}`);
  }
}
const warm = ttfa.slice(1).sort((a, z) => a - z);
console.log(`# realtime ttfa cold=${ttfa[0] ?? "?"}ms warm median=${warm[Math.floor(warm.length / 2)] ?? "?"}ms, ${lines.length - fails}/${lines.length} verbatim`);
process.exit(fails ? 1 : 0);
