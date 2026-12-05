// Yap Lord's voice on the bridge (docs/ROUND8.md D). Every spoken agent.msg goes out as before. To a
// phone that sent `voice.subscribe {enabled: true}` it also carries `tts: <id>`, and that phone then
// gets the sentence as binary frames {t:"tts", id, seq, last} plus PCM16 24 kHz mono, in order, one
// sentence after the other. A sentence that cannot be voiced (no key, over the limit, every engine
// failed) ends with `last: true, error`, or goes out without `tts`, and the phone speaks it with an
// Apple voice. The key stays on the Mac: it is read right before a connection and never logged.
import crypto from "node:crypto";
import { log } from "../log.ts";
import { RealtimeTts, sameWords, SpeechTts, stripAngles, TtsError, type TtsEngine } from "./engine.ts";
import { encodeTts, SampleAligner, TTS_RATE } from "./frame.ts";
import { keyFileProblem, openaiKeyFile, readOpenAIKey, redact } from "./key.ts";

/** At most this many characters are voiced per rolling minute (cost guard). About 90 s of speech. */
export const CHARS_PER_MIN = 1500;
/** Longest sentence voiced. Longer ones are spoken by the phone. */
export const MAX_CHARS = 600;
/** PCM bytes per binary frame (about 0.33 s), well under the phone's 1 MB message limit. */
export const FRAME_BYTES = 16_000;
/** After a Realtime sentence that was not read verbatim, the next sentences use /v1/audio/speech this long (review H6). */
export const VERBATIM_COOLDOWN_MS = 10 * 60_000;
/** Sentences waiting behind the one being voiced. More are spoken by the phone. */
export const MAX_QUEUE = 8;
/** A phone this far behind on its socket gets no more audio for the sentence. */
const HIGH_WATER = 4 * 1024 * 1024;

/** A phone connection, structurally the server's Conn. */
export interface VoiceViewer {
  authed: boolean;
  ws: { readyState: number; bufferedAmount: number; send(data: Buffer, opts: { binary: boolean }, cb?: (err?: Error) => void): void };
  send(obj: unknown): void;
}

export interface VoiceOptions {
  viewers: () => Iterable<VoiceViewer>;
  keyFile?: string;
  /** Engines in the order they are tried. Default: Realtime, then /v1/audio/speech. */
  engines?: TtsEngine[];
  charsPerMin?: number;
  now?: () => number;
}

interface Job {
  id: string;
  text: string;
  targets: Set<VoiceViewer>;
  /** Viewers that fell behind and get nothing more of this sentence. */
  dropped: Set<VoiceViewer>;
  seq: number;
  at: number;
  abort: AbortController;
  ended: boolean;
  /** May carry terminal-derived text: never the Realtime engine (an LLM), see onAgentMsg. */
  derived: boolean;
}

export class VoiceService {
  private o: VoiceOptions;
  private subs = new Set<VoiceViewer>();
  private engines: TtsEngine[];
  private queue: Job[] = [];
  private current: Job | null = null;
  private spent: Array<{ at: number; chars: number }> = [];
  private availCache: { at: number; ok: boolean } | null = null;
  private lastProblem: string | null = null;
  private limitLoggedAt = 0;
  /** Until then the Realtime engine is tried last (it changed the words of a sentence). */
  private verbatimMissUntil = 0;
  private now: () => number;
  private keyFile: string;

  constructor(o: VoiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.keyFile = o.keyFile ?? openaiKeyFile();
    const key = () => readOpenAIKey(this.keyFile);
    this.engines = o.engines ?? [
      new RealtimeTts({ key, log: (m, e) => log.warn(m, e) }),
      new SpeechTts({ key }),
    ];
  }

  /** The key file is there and safe (0600, ours). Re-checked at most every 5 s, never reads the key. */
  available(): boolean {
    const t = this.now();
    if (this.availCache && t - this.availCache.at < 5000) return this.availCache.ok;
    const problem = keyFileProblem(this.keyFile);
    if (problem && problem !== "missing" && problem !== this.lastProblem) log.warn("voice off: ~/.pajama/keys/openai refused", { why: problem });
    this.lastProblem = problem;
    const ok = problem === null;
    this.availCache = { at: t, ok };
    return ok;
  }

  /** `voice.subscribe {enabled}`. The reply says whether this bridge voices replies at all. */
  subscribe(v: VoiceViewer, enabled: boolean): { voice: boolean; rate: number; voiceName: string } {
    if (enabled) this.subs.add(v); else this.subs.delete(v);
    const on = this.available();
    if (enabled && on) this.engines.find((e) => e.usable())?.warm?.();
    if (!enabled) this.dropViewer(v);
    return { voice: on, rate: TTS_RATE, voiceName: "marin" };
  }

  subscribed(v: VoiceViewer): boolean { return this.subs.has(v); }

  onClose(v: VoiceViewer): void {
    this.subs.delete(v);
    this.dropViewer(v);
  }

  /**
   * An agent.msg for every authed phone. Subscribed phones get `tts: <id>` when this sentence will be
   * voiced. Returns the id, or null when it goes out plain.
   */
  onAgentMsg(full: { t: "agent.msg"; text: string; speak: boolean; [k: string]: unknown }): string | null {
    // Security review (Round 8 M): the Realtime engine is a conversational model and its words are
    // checked (sameWords) only after the audio played. A sentence that may carry terminal-derived
    // text (a briefing line, any line of a turn that read terminal output) goes only to the
    // non-conversational /v1/audio/speech engine, else the phone speaks it with its own voice.
    // The flag is bridge-internal and never reaches a phone.
    const { terminalDerived, ...msg } = full;
    const derived = terminalDerived === true;
    const all = [...this.o.viewers()].filter((v) => v.authed);
    const targets = new Set(all.filter((v) => this.subs.has(v) && v.ws.readyState === 1));
    const text = typeof msg.text === "string" ? msg.text.trim() : "";
    const voiced = msg.speak !== false && text.length > 0 && text.length <= MAX_CHARS && targets.size > 0
      && this.queue.length < MAX_QUEUE && this.available() && this.enginesFor(derived).some((e) => e.usable()) && this.allow(text.length);
    if (!voiced) {
      for (const v of all) v.send(msg);
      return null;
    }
    const id = crypto.randomBytes(12).toString("base64url");
    for (const v of all) v.send(targets.has(v) ? { ...msg, tts: id } : msg);
    this.queue.push({ id, text, targets, dropped: new Set(), seq: 0, at: this.now(), abort: new AbortController(), ended: false, derived });
    void this.pump();
    return id;
  }

  /** agent.reset and shutdown: stop voicing now for everyone and drop what waits. A barge-in uses stopViewer. */
  stop(reason = "stopped"): void {
    const jobs = [...(this.current ? [this.current] : []), ...this.queue];
    this.queue = [];
    for (const j of jobs) {
      j.abort.abort();
      this.end(j, reason);
    }
  }

  /**
   * `voice.stop` from one phone (barge-in, review H5): only that phone gets no more audio. Every
   * other phone keeps listening, and a sentence nobody listens to any more is cancelled.
   */
  stopViewer(v: VoiceViewer): void {
    this.dropViewer(v);
  }

  close(): void {
    this.stop("stopped");
    this.subs.clear();
    for (const e of this.engines) e.close();
  }

  /** Engines a sentence may use, in order. Terminal-derived text: never Realtime. */
  private enginesFor(derived: boolean): TtsEngine[] {
    if (derived) return this.engines.filter((e) => e.name !== "realtime");
    // Review H6: after a Realtime sentence that was not verbatim, /v1/audio/speech goes first for a while.
    return this.now() < this.verbatimMissUntil ? [...this.engines.filter((e) => e.name !== "realtime"), ...this.engines.filter((e) => e.name === "realtime")] : this.engines;
  }

  /** Rolling one-minute character budget. */
  private allow(chars: number): boolean {
    const t = this.now();
    this.spent = this.spent.filter((s) => t - s.at < 60_000);
    const used = this.spent.reduce((n, s) => n + s.chars, 0);
    const limit = this.o.charsPerMin ?? CHARS_PER_MIN;
    if (used + chars > limit) {
      if (t - this.limitLoggedAt > 60_000) { this.limitLoggedAt = t; log.info("voice limit reached, the phone speaks with its own voice", { limit }); }
      return false;
    }
    this.spent.push({ at: t, chars });
    return true;
  }

  private dropViewer(v: VoiceViewer): void {
    for (const j of [...(this.current ? [this.current] : []), ...this.queue]) {
      j.targets.delete(v);
      if (!j.targets.size) j.abort.abort();
    }
    this.queue = this.queue.filter((j) => j.targets.size > 0);
  }

  private send(j: Job, pcm: Buffer, last: boolean, error?: string): void {
    const frame = encodeTts({ t: "tts", id: j.id, seq: j.seq++, last, ...(error ? { error } : {}) }, pcm);
    for (const v of j.targets) {
      if (j.dropped.has(v) || v.ws.readyState !== 1) continue;
      if (!last && v.ws.bufferedAmount > HIGH_WATER) { j.dropped.add(v); continue; }
      v.ws.send(frame, { binary: true });
    }
  }

  /** The last frame, once per job. */
  private end(j: Job, error?: string): void {
    if (j.ended) return;
    j.ended = true;
    this.send(j, Buffer.alloc(0), true, error);
  }

  private pumping = false;

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        const j = this.queue.shift()!;
        if (j.abort.signal.aborted) continue;
        this.current = j;
        await this.voice(j);
        this.current = null;
      }
    } finally {
      this.pumping = false;
    }
  }

  private async voice(j: Job): Promise<void> {
    let pending: Buffer = Buffer.alloc(0);
    let any = false;
    let firstAt = 0;
    const flush = (force: boolean) => {
      while (pending.length >= FRAME_BYTES || (force && pending.length > 0)) {
        const n = Math.min(FRAME_BYTES, pending.length);
        this.send(j, pending.subarray(0, n), false);
        pending = pending.subarray(n);
      }
    };
    let lastErr = "";
    const order = this.enginesFor(j.derived);
    const text = stripAngles(j.text);
    for (const engine of order) {
      if (!engine.usable() || j.abort.signal.aborted) continue;
      const align = new SampleAligner();
      const started = this.now();
      try {
        const r = await engine.synth(text, (chunk) => {
          if (j.abort.signal.aborted) return;
          const b = align.push(chunk);
          if (!b.length) return;
          if (!any) { any = true; firstAt = this.now(); }
          // Audio goes out as it arrives (large chunks split), so the phone never waits on the bridge.
          pending = b;
          flush(true);
        }, j.abort.signal);
        if (j.abort.signal.aborted) return;
        flush(true);
        this.end(j);
        const verbatim = r.transcript === undefined ? undefined : sameWords(r.transcript, text);
        if (verbatim === false && engine.name === "realtime") {
          this.verbatimMissUntil = this.now() + VERBATIM_COOLDOWN_MS;
          log.warn("voice: Realtime changed the words, the next sentences use the speech endpoint", { minutes: VERBATIM_COOLDOWN_MS / 60_000 });
        }
        log.info("voice sentence", {
          engine: engine.name, chars: j.text.length, firstAudioMs: firstAt ? firstAt - j.at : null,
          engineMs: this.now() - started, ...(verbatim === undefined ? {} : { verbatim }),
        });
        return;
      } catch (e) {
        if (j.abort.signal.aborted) return;
        lastErr = redact(e instanceof TtsError ? e.message : (e as Error)?.message ?? e);
        // Audio already played: another engine would repeat the start, so end the sentence here.
        if (any) break;
        log.warn("voice engine failed", { engine: engine.name, err: lastErr });
      }
    }
    flush(true);
    if (any) log.warn("voice sentence cut short", { err: lastErr });
    this.end(j, "failed");
  }
}
