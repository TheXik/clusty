// Relay wire constants shared by the relay worker and the clients. No crypto imports here, so the
// worker can import this file without pulling in @noble.
import { concat, lp } from "./bytes.ts";

export const RELAY_VERSION = 2;
export const ADMIT_LABEL = "clusty/v2 admit";

/**
 * The bytes an Ed25519 admission signature covers:
 * lp("clusty/v2 admit") || lp(role) || lp(nonce 32 bytes) || lp(roomId 32 bytes).
 */
export function admitMessage(role: Role, nonce: Uint8Array, room: Uint8Array): Uint8Array {
  return concat(lp(ADMIT_LABEL), lp(role), lp(nonce), lp(room));
}
export const CONNECT_PATH = "/v2/connect";
export const ROOM_HEADER = "x-clusty-room";
export const ROLE_HEADER = "x-clusty-role";

export type Role = "bridge" | "phone";

/** Bytes of the channel id the relay puts in front of every binary frame to and from the bridge. */
export const CH_BYTES = 4;
/** Largest binary WS message from a phone (one Noise message). */
export const MAX_PHONE_FRAME = 65535;
/** Largest binary WS message from the bridge (channel id + one Noise message). */
export const MAX_BRIDGE_FRAME = CH_BYTES + 65535;
/** Largest text (control) message in either direction. */
export const MAX_CONTROL_BYTES = 8192;

/** Push ciphertext, base64url string length bounds. 3072 chars = 2304 raw bytes. */
export const PUSH_CT_MIN = 40;
export const PUSH_CT_MAX = 3072;
export const COLLAPSE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Close codes. 4401 is the one uniform "no" for anything that fails before admission. */
export const CLOSE = {
  PROTOCOL: 4400,
  DENIED: 4401,
  REVOKED: 4403,
  TIMEOUT: 4408,
  REPLACED: 4409,
  ROOM_GONE: 4410,
  TOO_BIG: 4413,
  QUOTA: 4429,
} as const;

/** Error codes in {t:"err", id, code} replies to control ops. */
export const ERR = {
  BAD_REQUEST: "E_BAD_REQUEST",
  ROLE: "E_ROLE",
  STATE: "E_STATE",
  LIMIT: "E_LIMIT",
  RATE: "E_RATE",
  PUSH_OFF: "E_PUSH_OFF",
  NO_TOKENS: "E_NO_TOKENS",
  UNKNOWN_OP: "E_UNKNOWN_OP",
} as const;

export type ErrCode = (typeof ERR)[keyof typeof ERR];

export const PUSH_PLATFORMS = ["apns", "fcm"] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];
export const PUSH_ENVS = ["sandbox", "production"] as const;
export type PushEnv = (typeof PUSH_ENVS)[number];

export function isRoomHex(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
}

export function isApnsToken(t: unknown): t is string {
  return typeof t === "string" && /^[0-9a-fA-F]{64,200}$/.test(t);
}

export function isFcmToken(t: unknown): t is string {
  return typeof t === "string" && /^[A-Za-z0-9:_-]{20,4096}$/.test(t);
}
