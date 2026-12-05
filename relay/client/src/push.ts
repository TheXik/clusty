// End-to-end encrypted push content. The bridge seals, the phone's Notification Service Extension (iOS)
// or data-message handler (Android) opens. Relay, push worker, Apple and Google see only ciphertext.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, fromB64, fromUtf8, lp, randomBytes, toB64url, utf8 } from "./bytes.ts";
import { PUSH_CT_MAX } from "./protocol.ts";

export const PUSH_VERSION = 0x02;
export const PUSH_LABEL = "clusty/v2 push";
/** Largest plaintext that still fits PUSH_CT_MAX base64url characters. */
export const PUSH_PT_MAX = Math.floor((PUSH_CT_MAX * 3) / 4) - 1 - 12 - 16;

export interface PushContent {
  title: string;
  body: string;
  /** Opaque ids the app uses to open the right screen, e.g. {sessionId, tabId, machineId}. */
  ids?: Record<string, string>;
  /** iOS notification category, e.g. "CLAUDE_PROMPT". */
  category?: string;
  /** Lock screen grouping. */
  thread?: string;
  /** Deliver silently (interruption-level passive). */
  quiet?: boolean;
}

function pushAd(room: Uint8Array): Uint8Array {
  return concat(lp(PUSH_LABEL), lp(room));
}

/** Returns base64url(0x02 || nonce(12) || ciphertext || tag(16)). */
export function sealPush(pushEncKey: Uint8Array, room: Uint8Array, content: PushContent, nonce: Uint8Array = randomBytes(12)): string {
  const pt = utf8(JSON.stringify(content));
  if (pt.length > PUSH_PT_MAX) throw new Error(`push content too large (${pt.length} > ${PUSH_PT_MAX} bytes)`);
  if (nonce.length !== 12) throw new Error("nonce must be 12 bytes");
  const ct = chacha20poly1305(pushEncKey, nonce, pushAd(room)).encrypt(pt);
  return toB64url(concat(Uint8Array.of(PUSH_VERSION), nonce, ct));
}

export function openPush(pushEncKey: Uint8Array, room: Uint8Array, sealed: string): PushContent {
  const b = fromB64(sealed);
  if (b.length < 1 + 12 + 16 || b[0] !== PUSH_VERSION) throw new Error("bad push ciphertext");
  const pt = chacha20poly1305(pushEncKey, b.subarray(1, 13), pushAd(room)).decrypt(b.subarray(13));
  return JSON.parse(fromUtf8(pt)) as PushContent;
}

/** collapseId = base64url(first 16 bytes of HMAC-SHA256(collapseKey, utf8(key))), 22 characters. */
export function collapseId(collapseKey: Uint8Array, key: string): string {
  return toB64url(hmac(sha256, collapseKey, utf8(key)).slice(0, 16));
}

export interface PushRequest {
  t: "push";
  id: string;
  ct: string;
  collapseId?: string;
}

/** The control message the bridge sends on its relay socket (a text frame). */
export function buildPushRequest(id: string, pushEncKey: Uint8Array, collapseKey: Uint8Array, room: Uint8Array,
  content: PushContent, collapseKeyName?: string): PushRequest {
  return {
    t: "push", id,
    ct: sealPush(pushEncKey, room, content),
    ...(collapseKeyName ? { collapseId: collapseId(collapseKey, collapseKeyName) } : {}),
  };
}
