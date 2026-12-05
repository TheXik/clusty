import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_AUDIO_BYTES, STT_FALLBACK, STT_MODEL, STT_PROMPT, STT_PROMPT_AUTO, sttLanguage, sttPrompt, transcribe } from "../src/voice/stt.ts";

const KEY = "sk-test-0123456789abcdefghij";
const key = () => ({ ok: true as const, key: KEY });
/** The founder's speech, set explicitly as config.json `speechLanguages` would. */
const SK_EN = ["sk", "en"];

function fakeFetch(answers: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ model: string; auth: string; prompt: string; language: FormDataEntryValue | null; file: Blob }> = [];
  const f = (async (_url: string, init: RequestInit) => {
    const form = init.body as FormData;
    calls.push({ model: String(form.get("model")), auth: String((init.headers as Record<string, string>).Authorization), prompt: String(form.get("prompt")), language: form.get("language"), file: form.get("file") as Blob });
    const a = answers.shift()!;
    return new Response(JSON.stringify(a.body), { status: a.status });
  }) as unknown as typeof fetch;
  return { f, calls };
}

test("stt: sends the clip with the key and the mixed-language prompt, returns clean text", async () => {
  const { f, calls } = fakeFetch([{ status: 200, body: { text: "  spusti testy a commitni to\u0007 " } }]);
  const text = await transcribe(Buffer.from("aac"), "m4a", { key, fetch: f, languages: SK_EN });
  assert.equal(text, "spusti testy a commitni to");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, STT_MODEL);
  assert.equal(calls[0].auth, `Bearer ${KEY}`);
  assert.match(calls[0].prompt, /Slovak/);
  assert.equal(calls[0].language, null, "two languages: OpenAI detects, nothing forced");
  assert.equal(calls[0].file.type, "audio/mp4");
});

test("stt: sk+en keeps the exact prompt it had before languages were configurable", () => {
  const before = "Slovak speech mixed with English developer words (commit, push, deploy, branch, merge, test, terminal, Claude, Codex, bridge). " +
    "Write Slovak words in Slovak with diacritics and English words in English, exactly as spoken. Never translate.";
  assert.equal(sttPrompt(SK_EN), before);
  assert.equal(sttPrompt(["en", "sk"]), before);
  assert.equal(STT_PROMPT, before);
  assert.equal(sttLanguage(SK_EN), null);
});

test("stt: no language configured (the default) auto detects, no language forced, no Slovak", async () => {
  const { f, calls } = fakeFetch([{ status: 200, body: { text: "run the tests" } }]);
  assert.equal(await transcribe(Buffer.from("aac"), "m4a", { key, fetch: f }), "run the tests");
  assert.equal(calls[0].prompt, STT_PROMPT_AUTO);
  assert.equal(calls[0].language, null);
  assert.doesNotMatch(calls[0].prompt, /Slovak/);
  assert.equal(sttPrompt([]), STT_PROMPT_AUTO);
});

test("stt: one configured language is sent as language", async () => {
  const { f, calls } = fakeFetch([{ status: 200, body: { text: "ok" } }]);
  await transcribe(Buffer.from("aac"), "m4a", { key, fetch: f, languages: ["de"] });
  assert.equal(calls[0].language, "de");
  assert.match(calls[0].prompt, /^German speech/);
  assert.match(sttPrompt(["de", "en"]), /^German speech mixed with English developer words/);
});

test("stt: falls back to the second model on a server error, not on a bad key", async () => {
  const a = fakeFetch([{ status: 500, body: {} }, { status: 200, body: { text: "ok" } }]);
  assert.equal(await transcribe(Buffer.from("x"), "wav", { key, fetch: a.f }), "ok");
  assert.deepEqual(a.calls.map((c) => c.model), [STT_MODEL, STT_FALLBACK]);

  const b = fakeFetch([{ status: 401, body: { error: { message: `Incorrect API key provided: ${KEY}` } } }]);
  await assert.rejects(transcribe(Buffer.from("x"), "m4a", { key, fetch: b.f }), (e: Error) => {
    assert.match(e.message, /http 401/);
    assert.ok(!e.message.includes(KEY), "the key never reaches the error");
    return true;
  });
  assert.equal(b.calls.length, 1);
});

test("stt: refuses bad input before any network call", async () => {
  const { f, calls } = fakeFetch([]);
  await assert.rejects(transcribe(Buffer.from("x"), "mp3", { key, fetch: f }), /m4a or wav/);
  await assert.rejects(transcribe(Buffer.alloc(0), "m4a", { key, fetch: f }), /no audio/);
  await assert.rejects(transcribe(Buffer.alloc(MAX_AUDIO_BYTES + 1), "m4a", { key, fetch: f }), /too long/);
  await assert.rejects(transcribe(Buffer.from("x"), "m4a", { key: () => ({ ok: false, reason: "missing" }), fetch: f }), /key missing/);
  assert.equal(calls.length, 0);
});
