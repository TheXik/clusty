// Noise_XK_25519_ChaChaPoly_SHA256 (Noise spec rev 34), both roles.
// Initiator = phone, responder = bridge. The responder's static key is known in advance (pairing QR `rs`).
//   <- s
//   ...
//   -> e, es
//   <- e, ee
//   -> s, se
// Only the pieces XK needs. Pure JS through @noble, so it runs in Node 24 and in workerd unchanged.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, randomBytes, utf8 } from "./bytes.ts";

export const PROTOCOL_NAME = "Noise_XK_25519_ChaChaPoly_SHA256";
export const DHLEN = 32;
export const HASHLEN = 32;
export const TAGLEN = 16;
/** Noise hard limit for one message, handshake or transport. */
export const MAX_NOISE_MESSAGE = 65535;

export interface KeyPair { publicKey: Uint8Array; secretKey: Uint8Array }

export function generateKeyPair(): KeyPair {
  const secretKey = randomBytes(32);
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

export function keyPairFromSecret(secretKey: Uint8Array): KeyPair {
  if (secretKey.length !== 32) throw new Error("x25519 secret must be 32 bytes");
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) };
}

/** X25519 with the all-zero output (low-order peer key) rejected. */
export function dh(kp: KeyPair, pub: Uint8Array): Uint8Array {
  if (pub.length !== DHLEN) throw new Error("bad x25519 public key length");
  let out: Uint8Array;
  try {
    out = x25519.getSharedSecret(kp.secretKey, pub);
  } catch {
    throw new Error("x25519 rejected the peer key");
  }
  let acc = 0;
  for (const b of out) acc |= b;
  if (acc === 0) throw new Error("x25519 produced the zero point");
  return out;
}

/** Noise HKDF with two outputs: HMAC-SHA256 based, as in section 4.3 of the spec. */
export function hkdf2(ck: Uint8Array, ikm: Uint8Array): [Uint8Array, Uint8Array] {
  const temp = hmac(sha256, ck, ikm);
  const o1 = hmac(sha256, temp, Uint8Array.of(1));
  const o2 = hmac(sha256, temp, concat(o1, Uint8Array.of(2)));
  return [o1, o2];
}

function nonceBytes(n: bigint): Uint8Array {
  const out = new Uint8Array(12);
  new DataView(out.buffer).setBigUint64(4, n, true);
  return out;
}

const MAX_NONCE = (1n << 64n) - 1n;

export class CipherState {
  private k: Uint8Array | null;
  private n = 0n;

  constructor(k: Uint8Array | null = null) {
    this.k = k ? Uint8Array.from(k) : null;
  }

  hasKey(): boolean { return this.k !== null; }
  get nonce(): bigint { return this.n; }

  encryptWithAd(ad: Uint8Array, pt: Uint8Array): Uint8Array {
    if (!this.k) return Uint8Array.from(pt);
    if (this.n >= MAX_NONCE) throw new Error("nonce exhausted");
    const ct = chacha20poly1305(this.k, nonceBytes(this.n), ad).encrypt(pt);
    this.n++;
    return ct;
  }

  /** Throws on a bad tag. The nonce only advances on success. */
  decryptWithAd(ad: Uint8Array, ct: Uint8Array): Uint8Array {
    if (!this.k) return Uint8Array.from(ct);
    if (this.n >= MAX_NONCE) throw new Error("nonce exhausted");
    let pt: Uint8Array;
    try {
      pt = chacha20poly1305(this.k, nonceBytes(this.n), ad).decrypt(ct);
    } catch {
      throw new Error("noise: decryption failed");
    }
    this.n++;
    return pt;
  }

  /** Noise Rekey(): k = first 32 bytes of ENCRYPT(k, 2^64-1, empty, 32 zero bytes). The nonce is kept. */
  rekey(): void {
    if (!this.k) throw new Error("rekey without key");
    this.k = chacha20poly1305(this.k, nonceBytes(MAX_NONCE), new Uint8Array(0)).encrypt(new Uint8Array(32)).slice(0, 32);
  }
}

class SymmetricState {
  ck: Uint8Array;
  h: Uint8Array;
  cs = new CipherState();

  constructor(protocolName: string) {
    const name = utf8(protocolName);
    if (name.length <= HASHLEN) {
      this.h = new Uint8Array(HASHLEN);
      this.h.set(name);
    } else {
      this.h = sha256(name);
    }
    this.ck = Uint8Array.from(this.h);
  }

  mixKey(ikm: Uint8Array): void {
    const [ck, k] = hkdf2(this.ck, ikm);
    this.ck = ck;
    this.cs = new CipherState(k);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concat(this.h, data));
  }

  encryptAndHash(pt: Uint8Array): Uint8Array {
    const ct = this.cs.encryptWithAd(this.h, pt);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ct: Uint8Array): Uint8Array {
    const pt = this.cs.decryptWithAd(this.h, ct);
    this.mixHash(ct);
    return pt;
  }

  split(): [CipherState, CipherState] {
    const [k1, k2] = hkdf2(this.ck, new Uint8Array(0));
    return [new CipherState(k1), new CipherState(k2)];
  }
}

export interface HandshakeOptions {
  initiator: boolean;
  prologue: Uint8Array;
  /** Own static key pair. */
  s: KeyPair;
  /** Responder's static public key. Required for the initiator (XK pre-message). */
  rs?: Uint8Array;
  /** Fixed ephemeral, for test vectors only. Never set in production. */
  e?: KeyPair;
}

export interface HandshakeResult {
  /** Cipher for messages this side sends. */
  send: CipherState;
  /** Cipher for messages this side receives. */
  recv: CipherState;
  /** Final handshake hash h (32 bytes). Channel binding for auth signatures and the SAS. */
  handshakeHash: Uint8Array;
  /** Peer static public key (initiator: rs from the QR, responder: the phone key learned in message 3). */
  remoteStatic: Uint8Array;
}

/** One XK handshake. Call writeMessage/readMessage in turn: msg 1 (i->r), msg 2 (r->i), msg 3 (i->r). */
export class XKHandshake {
  private ss: SymmetricState;
  private initiator: boolean;
  private s: KeyPair;
  private e: KeyPair | null = null;
  private fixedE: KeyPair | null;
  private rs: Uint8Array | null;
  private re: Uint8Array | null = null;
  private step = 0;
  private result: HandshakeResult | null = null;

  constructor(o: HandshakeOptions) {
    this.initiator = o.initiator;
    this.s = o.s;
    this.fixedE = o.e ?? null;
    this.rs = o.rs ?? null;
    if (o.initiator && (!o.rs || o.rs.length !== DHLEN)) throw new Error("XK initiator needs the responder static key");
    this.ss = new SymmetricState(PROTOCOL_NAME);
    this.ss.mixHash(o.prologue);
    // Pre-message: <- s
    this.ss.mixHash(o.initiator ? this.rs! : this.s.publicKey);
  }

  get done(): boolean { return this.result !== null; }

  /** True when it is this side's turn to write. */
  get myTurn(): boolean {
    if (this.done) return false;
    return this.initiator ? this.step !== 1 : this.step === 1;
  }

  /** Handshake hash so far. After completion, equals result.handshakeHash. */
  get h(): Uint8Array { return Uint8Array.from(this.ss.h); }

  private newE(): KeyPair {
    return this.fixedE ?? generateKeyPair();
  }

  writeMessage(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (!this.myTurn) throw new Error("noise: not our turn to write");
    let out: Uint8Array;
    if (this.step === 0) {
      // -> e, es
      this.e = this.newE();
      this.ss.mixHash(this.e.publicKey);
      this.ss.mixKey(dh(this.e, this.rs!));
      out = concat(this.e.publicKey, this.ss.encryptAndHash(payload));
    } else if (this.step === 1) {
      // <- e, ee
      this.e = this.newE();
      this.ss.mixHash(this.e.publicKey);
      this.ss.mixKey(dh(this.e, this.re!));
      out = concat(this.e.publicKey, this.ss.encryptAndHash(payload));
    } else {
      // -> s, se
      const encS = this.ss.encryptAndHash(this.s.publicKey);
      this.ss.mixKey(dh(this.s, this.re!));
      out = concat(encS, this.ss.encryptAndHash(payload));
    }
    if (out.length > MAX_NOISE_MESSAGE) throw new Error("noise: message too long");
    this.advance();
    return out;
  }

  readMessage(msg: Uint8Array): Uint8Array {
    if (this.done || this.myTurn) throw new Error("noise: not our turn to read");
    if (msg.length > MAX_NOISE_MESSAGE) throw new Error("noise: message too long");
    let payload: Uint8Array;
    if (this.step === 0) {
      // responder reads: e, es
      if (msg.length < DHLEN + TAGLEN) throw new Error("noise: message 1 too short");
      this.re = msg.slice(0, DHLEN);
      this.ss.mixHash(this.re);
      this.ss.mixKey(dh(this.s, this.re));
      payload = this.ss.decryptAndHash(msg.slice(DHLEN));
    } else if (this.step === 1) {
      // initiator reads: e, ee
      if (msg.length < DHLEN + TAGLEN) throw new Error("noise: message 2 too short");
      this.re = msg.slice(0, DHLEN);
      this.ss.mixHash(this.re);
      this.ss.mixKey(dh(this.e!, this.re));
      payload = this.ss.decryptAndHash(msg.slice(DHLEN));
    } else {
      // responder reads: s, se
      if (msg.length < DHLEN + TAGLEN + TAGLEN) throw new Error("noise: message 3 too short");
      const rs = this.ss.decryptAndHash(msg.slice(0, DHLEN + TAGLEN));
      this.rs = rs;
      this.ss.mixKey(dh(this.e!, rs));
      payload = this.ss.decryptAndHash(msg.slice(DHLEN + TAGLEN));
    }
    this.advance();
    return payload;
  }

  private advance(): void {
    this.step++;
    if (this.step === 3) {
      const [c1, c2] = this.ss.split();
      this.result = {
        send: this.initiator ? c1 : c2,
        recv: this.initiator ? c2 : c1,
        handshakeHash: Uint8Array.from(this.ss.h),
        remoteStatic: Uint8Array.from(this.rs!),
      };
    }
  }

  finish(): HandshakeResult {
    if (!this.result) throw new Error("noise: handshake not complete");
    return this.result;
  }
}

/** Prologue for every Clusty v2 handshake: UTF-8 "clusty/v2|" followed by the raw 16 pid bytes. */
export function clustyPrologue(pid: Uint8Array): Uint8Array {
  if (pid.length !== 16) throw new Error("pid must be 16 bytes");
  return concat(utf8("clusty/v2|"), pid);
}
