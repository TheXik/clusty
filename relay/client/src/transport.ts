// Noise transport framing for Clusty v2.
// One WebSocket binary message = one Noise transport message = one chunk.
// Chunk plaintext: [header u8][data]. header bit 0x80 = MORE (another chunk of the same message follows),
// low 7 bits = type. Type 0x01 = one v1 protocol JSON message (UTF-8). Other types are reserved: a
// receiver closes the session on any unknown type.
// Each direction calls Noise Rekey() after every REKEY_INTERVAL messages, counted on both sides, so no
// signalling is needed.
import { fromUtf8, utf8 } from "./bytes.ts";
import { CipherState, MAX_NOISE_MESSAGE, TAGLEN, type HandshakeResult } from "./noise.ts";

export const TYPE_JSON = 0x01;
export const FLAG_MORE = 0x80;
/** Largest plaintext data in one chunk: 65535 - 16 (tag) - 1 (header). */
export const MAX_CHUNK_DATA = MAX_NOISE_MESSAGE - TAGLEN - 1;
/** Largest reassembled message. */
export const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
export const REKEY_INTERVAL = 4096;

export class TransportError extends Error {}

export class NoiseTransport {
  readonly handshakeHash: Uint8Array;
  readonly remoteStatic: Uint8Array;
  private send: CipherState;
  private recv: CipherState;
  private sent = 0;
  private received = 0;
  private parts: Uint8Array[] = [];
  private partBytes = 0;
  private partType = 0;
  private chunkSize: number;

  constructor(r: HandshakeResult, opts: { chunkSize?: number } = {}) {
    this.send = r.send;
    this.recv = r.recv;
    this.handshakeHash = r.handshakeHash;
    this.remoteStatic = r.remoteStatic;
    this.chunkSize = Math.min(opts.chunkSize ?? MAX_CHUNK_DATA, MAX_CHUNK_DATA);
    if (this.chunkSize < 1) throw new Error("chunkSize must be positive");
  }

  private encryptChunk(pt: Uint8Array): Uint8Array {
    const ct = this.send.encryptWithAd(new Uint8Array(0), pt);
    this.sent++;
    if (this.sent % REKEY_INTERVAL === 0) this.send.rekey();
    return ct;
  }

  /** Encrypts one JSON message (string) into one or more ciphertexts, each sent as its own WS binary message. */
  encodeJson(text: string): Uint8Array[] {
    return this.encode(TYPE_JSON, utf8(text));
  }

  encode(type: number, data: Uint8Array): Uint8Array[] {
    if (type < 1 || type > 0x7f) throw new Error("bad frame type");
    if (data.length > MAX_MESSAGE_BYTES) throw new TransportError("message too large");
    const out: Uint8Array[] = [];
    let off = 0;
    do {
      const n = Math.min(this.chunkSize, data.length - off);
      const more = off + n < data.length;
      const pt = new Uint8Array(1 + n);
      pt[0] = type | (more ? FLAG_MORE : 0);
      pt.set(data.subarray(off, off + n), 1);
      out.push(this.encryptChunk(pt));
      off += n;
    } while (off < data.length);
    return out;
  }

  /**
   * Decrypts one ciphertext. Returns the complete message once its last chunk arrived, else null.
   * Throws TransportError on a bad tag, an unknown type, a type change mid-message or an oversize message:
   * the caller must then close the session.
   */
  decode(ct: Uint8Array): { type: number; data: Uint8Array } | null {
    if (ct.length > MAX_NOISE_MESSAGE) throw new TransportError("ciphertext too long");
    let pt: Uint8Array;
    try {
      pt = this.recv.decryptWithAd(new Uint8Array(0), ct);
    } catch {
      throw new TransportError("decryption failed");
    }
    this.received++;
    if (this.received % REKEY_INTERVAL === 0) this.recv.rekey();
    if (pt.length < 1) throw new TransportError("empty chunk");
    const type = pt[0] & 0x7f;
    const more = (pt[0] & FLAG_MORE) !== 0;
    if (type !== TYPE_JSON) throw new TransportError("unknown frame type");
    if (this.parts.length && type !== this.partType) throw new TransportError("type changed mid-message");
    this.partType = type;
    this.partBytes += pt.length - 1;
    if (this.partBytes > MAX_MESSAGE_BYTES) throw new TransportError("message too large");
    this.parts.push(pt.subarray(1));
    if (more) return null;
    const data = new Uint8Array(this.partBytes);
    let o = 0;
    for (const p of this.parts) { data.set(p, o); o += p.length; }
    this.parts = [];
    this.partBytes = 0;
    return { type, data };
  }

  /** decode() for JSON messages: returns the parsed object, or null while chunks are pending. */
  decodeJson(ct: Uint8Array): unknown | null {
    const m = this.decode(ct);
    if (!m) return null;
    let text: string;
    try {
      text = fromUtf8(m.data);
    } catch {
      throw new TransportError("invalid utf-8");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new TransportError("invalid json");
    }
  }
}
