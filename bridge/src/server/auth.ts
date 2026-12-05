// Pure auth primitives: P-256 signature checks, pairing HMAC, rate limiting, session tokens.
import crypto from "node:crypto";

export const AUTH_PREFIX = "pajama-auth-v1";
export const APPROVE_PREFIX = "pajama-approve-v1";
/** Auth signed with the watch key: a background iPhone serving its watch, limited to watch actions (watchscope.ts). */
export const WATCH_AUTH_PREFIX = "pajama-watch-auth-v1";
export const SAS_PREFIX = "pajama-sas-v1";
export const TOKEN_TTL_MS = 10 * 60 * 1000;

export function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

/** Decodes standard or url-safe base64. */
export function fromB64(s: string): Buffer {
  if (typeof s !== "string" || !/^[A-Za-z0-9+/_=-]*$/.test(s)) throw new Error("bad base64");
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

export function sha256hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Uncompressed X9.63 P-256 public key (0x04 || X || Y, 65 bytes) to a KeyObject. Throws if invalid. */
export function x963ToKey(pub: Buffer): crypto.KeyObject {
  if (pub.length !== 65 || pub[0] !== 0x04) throw new Error("pubkey must be 65-byte uncompressed X9.63 P-256");
  return crypto.createPublicKey({
    key: { kty: "EC", crv: "P-256", x: b64url(pub.subarray(1, 33)), y: b64url(pub.subarray(33, 65)) },
    format: "jwk",
  });
}

/**
 * ECDSA P-256 SHA-256 verify. Accepts DER (SecKeyCreateSignature, CryptoKit derRepresentation)
 * or raw 64-byte r||s (CryptoKit rawRepresentation).
 */
export function verifyP256(pubX963: Buffer, message: string | Buffer, sigB64: string): boolean {
  try {
    const key = x963ToKey(pubX963);
    const sig = fromB64(sigB64);
    const dsaEncoding = sig.length === 64 ? "ieee-p1363" : "der";
    return crypto.verify("sha256", Buffer.from(message), { key, dsaEncoding }, sig);
  } catch {
    return false;
  }
}

export function authMessage(nonce: string, fp: string, deviceId: string): string {
  return `${AUTH_PREFIX}|${nonce}|${fp}|${deviceId}`;
}

export function watchAuthMessage(nonce: string, fp: string, deviceId: string): string {
  return `${WATCH_AUTH_PREFIX}|${nonce}|${fp}|${deviceId}`;
}

export function approveMessage(approvalId: string, actionBytes: Buffer, allow: boolean): string {
  return `${APPROVE_PREFIX}|${approvalId}|${sha256hex(actionBytes)}|${allow ? "true" : "false"}`;
}

/** The three Secure Enclave public keys a phone registers at pairing (raw X9.63, 65 bytes each). */
export interface PairKeys { pubkey: Buffer; approvalPubkey: Buffer; watchApprovalPubkey: Buffer }

/**
 * mac = HMAC-SHA256(key = pairing secret bytes, msg = pubkey || approvalPubkey || watchApprovalPubkey),
 * 3 x 65 = 195 raw bytes. Constant-time compare.
 */
export function pairMac(secret: Buffer, k: PairKeys): Buffer {
  return crypto.createHmac("sha256", secret).update(Buffer.concat([k.pubkey, k.approvalPubkey, k.watchApprovalPubkey])).digest();
}

export function checkPairMac(secret: Buffer, k: PairKeys, macB64: string): boolean {
  try {
    const want = pairMac(secret, k);
    const got = fromB64(macB64);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

export function newNonce(): string {
  return b64url(crypto.randomBytes(32));
}

/** Sliding window: `limit` failures per key per `windowMs`. */
export class RateLimiter {
  private fails = new Map<string, number[]>();
  private limit: number;
  private windowMs: number;
  private now: () => number;

  constructor(limit = 5, windowMs = 60_000, now: () => number = Date.now) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }

  private recent(key: string): number[] {
    const t = this.now();
    const arr = (this.fails.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (arr.length) this.fails.set(key, arr); else this.fails.delete(key);
    return arr;
  }

  blocked(key: string): boolean { return this.recent(key).length >= this.limit; }

  fail(key: string): void {
    const arr = this.recent(key);
    arr.push(this.now());
    this.fails.set(key, arr);
  }
}

export interface TokenInfo { deviceId: string; expiresAt: number }

/** 10-minute bearer tokens for HTTPS upload. In memory only. */
export class TokenStore {
  private tokens = new Map<string, TokenInfo>();
  private now: () => number;
  private ttl: number;

  constructor(ttl = TOKEN_TTL_MS, now: () => number = Date.now) {
    this.ttl = ttl;
    this.now = now;
  }

  issue(deviceId: string): { token: string; expiresAt: number } {
    this.sweep();
    const token = b64url(crypto.randomBytes(32));
    const expiresAt = this.now() + this.ttl;
    this.tokens.set(sha256hex(token), { deviceId, expiresAt });
    return { token, expiresAt };
  }

  check(token: string | undefined | null): TokenInfo | null {
    if (!token) return null;
    const info = this.tokens.get(sha256hex(token));
    if (!info) return null;
    if (info.expiresAt <= this.now()) { this.tokens.delete(sha256hex(token)); return null; }
    return info;
  }

  /** Drops one token (the old one after token.refresh), at once or after `graceMs`. */
  revoke(token: string | null | undefined, graceMs = 0): void {
    if (!token) return;
    const k = sha256hex(token);
    const info = this.tokens.get(k);
    if (!info) return;
    if (graceMs <= 0) this.tokens.delete(k);
    else info.expiresAt = Math.min(info.expiresAt, this.now() + graceMs);
  }

  get size(): number { return this.tokens.size; }

  revokeDevice(deviceId: string): void {
    for (const [k, v] of this.tokens) if (v.deviceId === deviceId) this.tokens.delete(k);
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, v] of this.tokens) if (v.expiresAt <= t) this.tokens.delete(k);
  }
}

/**
 * 6-digit short authentication string shown on the Mac and on the phone before a device is stored.
 * SHA-256 over UTF-8 "pajama-sas-v1|<fp>|<pubkey>|<approvalPubkey>|<watchApprovalPubkey>|<s from the QR>"
 * (keys as standard base64), first 4 bytes as big-endian uint32, mod 1_000_000, zero-padded.
 */
export function pairingSas(fp: string, k: PairKeys, secret: Buffer): string {
  const msg = `${SAS_PREFIX}|${fp}|${k.pubkey.toString("base64")}|${k.approvalPubkey.toString("base64")}|${k.watchApprovalPubkey.toString("base64")}|${b64url(secret)}`;
  const h = crypto.createHash("sha256").update(msg, "utf8").digest();
  return String(h.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}

export type ApprovalKeyKind = "approval" | "watch";
/** Highest tier the watch key may approve (PLAN "Approvals v1"). Tier 3 needs Face ID on the phone. */
export const WATCH_MAX_TIER = 2;

/**
 * Verifies an `agent.approve` signature. Never uses the auth key. The watch key is accepted only for a
 * known tier <= 2, so an approval without a tier is phone-only.
 */
export function verifyApproval(
  device: { approvalPubkey?: string; watchApprovalPubkey?: string },
  keyKind: ApprovalKeyKind, tier: number | undefined,
  approvalId: string, actionBytes: Buffer, allow: boolean, sig: unknown,
): boolean {
  if (typeof sig !== "string") return false;
  let pub: string | undefined;
  if (keyKind === "approval") pub = device.approvalPubkey;
  else if (keyKind === "watch" && typeof tier === "number" && tier >= 1 && tier <= WATCH_MAX_TIER) pub = device.watchApprovalPubkey;
  if (!pub) return false;
  return verifyP256(Buffer.from(pub, "base64"), approveMessage(approvalId, actionBytes, allow), sig);
}

// ---------- mac.* challenges (Face ID gate for reading the Mac's clipboard or screen) ----------

export const MAC_PREFIX = "pajama-mac-v1";
export const MAC_ACTIONS = ["clipboard.get", "screenshot"] as const;
export type MacAction = (typeof MAC_ACTIONS)[number];
export const MAC_CHALLENGE_TTL_MS = 30_000;

export function isMacAction(a: unknown): a is MacAction {
  return typeof a === "string" && (MAC_ACTIONS as readonly string[]).includes(a);
}

export function macMessage(challengeId: string, nonce: string, action: MacAction): string {
  return `${MAC_PREFIX}|${challengeId}|${nonce}|${action}`;
}

/** One-time, 30 s, device- and action-bound challenges. At most 4 open per device. */
export class MacChallenges {
  private open = new Map<string, { deviceId: string; action: MacAction; nonce: string; exp: number }>();
  private now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  issue(deviceId: string, action: MacAction): { challengeId: string; nonce: string; expiresAt: number } {
    const t = this.now();
    for (const [id, c] of this.open) if (c.exp <= t) this.open.delete(id);
    const mine = [...this.open.entries()].filter(([, c]) => c.deviceId === deviceId);
    if (mine.length >= 4) this.open.delete(mine[0][0]);
    const challengeId = b64url(crypto.randomBytes(16));
    const nonce = newNonce();
    const exp = t + MAC_CHALLENGE_TTL_MS;
    this.open.set(challengeId, { deviceId, action, nonce, exp });
    return { challengeId, nonce, expiresAt: exp };
  }

  /**
   * Consumes the challenge (single use, even when the signature turns out bad) and verifies the
   * approval-key signature. The watch key and the auth key are never accepted.
   */
  verify(device: { approvalPubkey?: string }, deviceId: string, action: MacAction, challengeId: unknown, sig: unknown): boolean {
    if (typeof challengeId !== "string" || typeof sig !== "string" || !device.approvalPubkey) return false;
    const c = this.open.get(challengeId);
    this.open.delete(challengeId);
    if (!c || c.deviceId !== deviceId || c.action !== action || c.exp <= this.now()) return false;
    return verifyP256(Buffer.from(device.approvalPubkey, "base64"), macMessage(challengeId, c.nonce, action), sig);
  }

  revokeDevice(deviceId: string): void {
    for (const [id, c] of this.open) if (c.deviceId === deviceId) this.open.delete(id);
  }
}

// ---------- pending agent approvals ----------

export interface PendingApproval { bytes: Buffer; expiresAt: number; tier?: number }

/** Pending approvals: single use, expire at `expiresAt`, cancelled by the agent. */
export class ApprovalBook {
  private open = new Map<string, PendingApproval>();
  private now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  add(approvalId: string, a: PendingApproval): void { this.open.set(approvalId, a); }

  /** The pending approval if it exists and has not expired (an expired one is dropped). */
  peek(approvalId: string): PendingApproval | null {
    const a = this.open.get(approvalId);
    if (!a) return null;
    if (a.expiresAt < this.now()) { this.open.delete(approvalId); return null; }
    return a;
  }

  /** Marks it used. A second approve for the same id then finds nothing. */
  consume(approvalId: string): void { this.open.delete(approvalId); }
  cancel(approvalId: string): void { this.open.delete(approvalId); }

  sweep(): void {
    const t = this.now();
    for (const [id, a] of this.open) if (a.expiresAt < t) this.open.delete(id);
  }

  get size(): number { return this.open.size; }
}
