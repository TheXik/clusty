// Room id and every key Clusty v2 derives. All HKDF here is RFC 5869 HKDF-SHA256 (not the Noise HKDF).
import { ed25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, lp, utf8 } from "./bytes.ts";
import { admitMessage, type Role } from "./protocol.ts";

export const ROOM_LABEL = "clusty-room";

/** roomId = SHA-256(lp("clusty-room") || lp(rs) || lp(pid)), 32 bytes. Sent as lowercase hex in X-Clusty-Room. */
export function roomId(rs: Uint8Array, pid: Uint8Array): Uint8Array {
  if (rs.length !== 32) throw new Error("rs must be 32 bytes");
  if (pid.length !== 16) throw new Error("pid must be 16 bytes");
  return sha256(concat(lp(ROOM_LABEL), lp(rs), lp(pid)));
}

export function derive(ikm: Uint8Array, salt: Uint8Array, info: string, len = 32): Uint8Array {
  return hkdf(sha256, ikm, salt, utf8(info), len);
}

export interface AdmitKey { seed: Uint8Array; publicKey: Uint8Array }

export function admitKeyFromSeed(seed: Uint8Array): AdmitKey {
  return { seed, publicKey: ed25519.getPublicKey(seed) };
}

/** The bridge's admission key for one room, from its X25519 static secret. Nothing extra to store. */
export function bridgeAdmitKey(bridgeStaticSecret: Uint8Array, room: Uint8Array): AdmitKey {
  return admitKeyFromSeed(derive(bridgeStaticSecret, room, "clusty/v2 bridge-admit"));
}

/** The one-time pairing admission key, from the QR secret `s`. Valid until the QR `exp`. */
export function pairAdmitKey(s: Uint8Array, room: Uint8Array): AdmitKey {
  return admitKeyFromSeed(derive(s, room, "clusty/v2 pair-admit"));
}

/** Everything derived from the phone's 32-byte roomSecret (sent to the bridge in pairing message 3). */
export interface RoomKeys {
  /** Phone admission key (Ed25519). The relay stores only its public key, the verifier. */
  phoneAdmit: AdmitKey;
  /** ChaCha20-Poly1305 key for push payloads. */
  pushEncKey: Uint8Array;
  /** HMAC-SHA256 key for collapse ids. */
  collapseKey: Uint8Array;
}

export function roomKeys(roomSecret: Uint8Array, room: Uint8Array): RoomKeys {
  if (roomSecret.length !== 32) throw new Error("roomSecret must be 32 bytes");
  return {
    phoneAdmit: admitKeyFromSeed(derive(roomSecret, room, "clusty/v2 phone-admit")),
    pushEncKey: derive(roomSecret, room, "clusty/v2 push-enc"),
    collapseKey: derive(roomSecret, room, "clusty/v2 push-collapse"),
  };
}

/** Ed25519 signature over admitMessage(role, nonce, room). 64 bytes. */
export function signAdmission(key: AdmitKey, role: Role, nonce: Uint8Array, room: Uint8Array): Uint8Array {
  return ed25519.sign(admitMessage(role, nonce, room), key.seed);
}

export function verifyAdmission(verifier: Uint8Array, role: Role, nonce: Uint8Array, room: Uint8Array, sig: Uint8Array): boolean {
  try {
    return ed25519.verify(sig, admitMessage(role, nonce, room), verifier);
  } catch {
    return false;
  }
}
