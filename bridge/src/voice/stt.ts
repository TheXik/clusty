// Speech to text for the phone's microphone and the watch's clips. The phone sends the recorded clip
// (AAC m4a, or WAV) in an `stt` request, the bridge hands it to OpenAI's /v1/audio/transcriptions
// with the key from ~/.pajama/keys/openai and returns the text. The key never leaves this Mac.
// The spoken languages come from config.json `speechLanguages`. None (the default) = OpenAI detects
// the language itself and nothing is forced. One language is sent as `language`. A language plus
// English (e.g. ["sk", "en"]) asks for both as spoken, for speech mixed with English developer words.
import { readOpenAIKey, redact, type KeyRead } from "./key.ts";

/** Best on mixed-language speech (tried 2026-11-29 against gpt-4o-transcribe). */
export const STT_MODEL = "gpt-transcribe";
export const STT_FALLBACK = "gpt-4o-transcribe";
/** Decoded audio limit. The WebSocket frame cap is 1 MiB, so base64 m4a stays under it (about 3 min). */
export const MAX_AUDIO_BYTES = 760 * 1024;

const DEV_WORDS = "commit, push, deploy, branch, merge, test, terminal, Claude, Codex, bridge";

/** No language configured: auto detect, never translate. */
export const STT_PROMPT_AUTO =
  `Speech that may mix languages and English developer words (${DEV_WORDS}). ` +
  "Write every word in the language it was spoken, exactly as spoken. Never translate.";

/** The prompt for ["sk", "en"]: Slovak speech mixed with English developer words. */
export const STT_PROMPT = sttPrompt(["sk", "en"]);

function languageName(code: string): string {
  try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code; } catch { return code; }
}

/** The transcription prompt for the configured languages (ISO 639 codes). */
export function sttPrompt(languages: readonly string[] = []): string {
  const langs = [...new Set(languages.map((l) => l.toLowerCase()))];
  if (!langs.length) return STT_PROMPT_AUTO;
  const others = langs.filter((l) => l !== "en");
  if (!others.length) return `English speech with developer words (${DEV_WORDS}), exactly as spoken.`;
  const names = others.map(languageName);
  const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  if (langs.length === 1) {
    return `${joined} speech, it may contain English developer words (${DEV_WORDS}). Write it exactly as spoken. Never translate.`;
  }
  const words = names.length === 1 ? `${joined} words in ${joined}` : `${joined} words each in their own language`;
  return `${joined} speech mixed with English developer words (${DEV_WORDS}). ` +
    `Write ${words} with diacritics and English words in English, exactly as spoken. Never translate.`;
}

/** The `language` field: only when exactly one language is configured, else OpenAI detects it. */
export function sttLanguage(languages: readonly string[] = []): string | null {
  const langs = [...new Set(languages.map((l) => l.toLowerCase()))];
  return langs.length === 1 ? langs[0] : null;
}

const MIME: Record<string, string> = { m4a: "audio/mp4", wav: "audio/wav" };

export class SttError extends Error {}

export interface SttOptions {
  key?: () => KeyRead;
  fetch?: typeof fetch;
  url?: string;
  timeoutMs?: number;
  /** Spoken languages (config.json `speechLanguages`). Default none: auto detect. */
  languages?: readonly string[];
}

/** Rejects with SttError (a short, key-free message) on any failure. */
export async function transcribe(audio: Buffer, format: string, o: SttOptions = {}): Promise<string> {
  const mime = MIME[format];
  if (!mime) throw new SttError("format must be m4a or wav");
  if (audio.length === 0) throw new SttError("no audio");
  if (audio.length > MAX_AUDIO_BYTES) throw new SttError("clip too long");
  const k = (o.key ?? readOpenAIKey)();
  if (!k.ok) throw new SttError(`OpenAI key ${k.reason}`);
  let last: SttError | null = null;
  for (const model of [STT_MODEL, STT_FALLBACK]) {
    try {
      return await once(audio, format, mime, model, k.key, o);
    } catch (e) {
      last = e instanceof SttError ? e : new SttError(redact((e as Error)?.message ?? e, k.key));
      // A bad key or a clip OpenAI refuses fails the same way on the other model.
      if (/http (400|401|403|413)/.test(last.message)) break;
    }
  }
  throw last ?? new SttError("transcription failed");
}

async function once(audio: Buffer, format: string, mime: string, model: string, key: string, o: SttOptions): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(audio)], { type: mime }), `clip.${format}`);
  form.append("model", model);
  form.append("prompt", sttPrompt(o.languages));
  const language = sttLanguage(o.languages);
  if (language) form.append("language", language);
  form.append("response_format", "json");
  const res = await (o.fetch ?? fetch)(o.url ?? "https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
    signal: AbortSignal.timeout(o.timeoutMs ?? 18_000),
  });
  const body = await res.text();
  if (!res.ok) {
    let msg = "";
    try { msg = String(JSON.parse(body)?.error?.message ?? ""); } catch { /* not json */ }
    throw new SttError(`openai http ${res.status}${msg ? `: ${redact(msg, key)}` : ""}`);
  }
  let text: unknown;
  try { text = JSON.parse(body)?.text; } catch { throw new SttError("openai sent no text"); }
  if (typeof text !== "string") throw new SttError("openai sent no text");
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, 20_000);
}
