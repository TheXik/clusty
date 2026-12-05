// Binary WS frame with speech for the phone, the same layout as takeover frames: uint32 big-endian
// header length, the header JSON (UTF-8), then raw PCM (16-bit signed little-endian, 24 kHz, mono).

export const TTS_RATE = 24_000;
/** Longest header either side accepts (takeover frames use the same bound). */
export const MAX_HEADER = 4096;

export interface TtsHeader {
  t: "tts";
  /** Matches `tts` on the agent.msg this audio speaks. */
  id: string;
  /** 0, 1, 2 … per id. */
  seq: number;
  /** The final frame of this id. It may carry no PCM. */
  last: boolean;
  /** Only on a last frame that ended early: "failed", "stopped", "limit". The phone then speaks the text itself if nothing played. */
  error?: string;
}

export function encodeTts(header: TtsHeader, pcm: Buffer = Buffer.alloc(0)): Buffer {
  const h = Buffer.from(JSON.stringify(header), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(h.length);
  return Buffer.concat([len, h, pcm]);
}

export function decodeTts(b: Buffer): { header: TtsHeader; pcm: Buffer } | null {
  if (b.length < 4) return null;
  const n = b.readUInt32BE(0);
  if (n < 2 || n > MAX_HEADER || b.length < 4 + n) return null;
  try {
    const header = JSON.parse(b.subarray(4, 4 + n).toString("utf8")) as TtsHeader;
    if (header?.t !== "tts" || typeof header.id !== "string") return null;
    return { header, pcm: b.subarray(4 + n) };
  } catch {
    return null;
  }
}

/** Splits a PCM16 stream into whole samples: returns the even part and keeps an odd trailing byte for the next chunk. */
export class SampleAligner {
  private carry: Buffer | null = null;
  push(chunk: Buffer): Buffer {
    let b = this.carry ? Buffer.concat([this.carry, chunk]) : chunk;
    this.carry = null;
    if (b.length % 2) {
      this.carry = Buffer.from(b.subarray(b.length - 1));
      b = b.subarray(0, b.length - 1);
    }
    return b;
  }
}
