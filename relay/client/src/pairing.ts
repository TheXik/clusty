// QR v2, pairing message 3 payload, SAS, and the v2 auth strings bound to the Noise handshake hash.
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, equalBytes, fromB64, fromUtf8, lp, readU32be, toB64, toB64url, toHex, utf8 } from "./bytes.ts";

export const QR_SCHEME = "clusty:";
export const PAIR_TTL_S = 300;
export const MAX_NAME_BYTES = 100;

export interface PairQr {
  /** Relay base URL, wss:// (ws:// only for localhost development). */
  relay: string;
  /** Bridge static X25519 public key. */
  rs: Uint8Array;
  /** Pairing id, 16 random bytes. */
  pid: Uint8Array;
  /** One-time pairing secret, 32 random bytes. */
  s: Uint8Array;
  /** Unix seconds after which the QR is dead. */
  exp: number;
}

function checkRelayUrl(u: string): void {
  let url: URL;
  try { url = new URL(u); } catch { throw new Error("relay: not a URL"); }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) throw new Error("relay must be wss://");
  if (url.username || url.password || url.search || url.hash) throw new Error("relay URL must not carry credentials, query or fragment");
}

export function buildPairUrl(q: PairQr): string {
  checkRelayUrl(q.relay);
  const p = new URLSearchParams({
    v: "2",
    relay: q.relay,
    rs: toB64url(q.rs),
    pid: toB64url(q.pid),
    s: toB64url(q.s),
    exp: String(q.exp),
  });
  return `clusty://pair?${p.toString()}`;
}

export function parsePairUrl(text: string, nowS = Math.floor(Date.now() / 1000)): PairQr {
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("not a URL"); }
  if (url.protocol !== QR_SCHEME || url.host !== "pair") throw new Error("not a clusty pairing URL");
  const g = (k: string) => {
    const all = url.searchParams.getAll(k);
    if (all.length !== 1) throw new Error(`missing or repeated ${k}`);
    return all[0];
  };
  if (g("v") !== "2") throw new Error("unsupported QR version");
  const relay = g("relay");
  checkRelayUrl(relay);
  const strictB64url = (k: string, n: number) => {
    const v = g(k);
    if (!/^[A-Za-z0-9_-]+$/.test(v)) throw new Error(`${k} must be base64url without padding`);
    const b = fromB64(v);
    if (b.length !== n) throw new Error(`${k} must be ${n} bytes`);
    return b;
  };
  const rs = strictB64url("rs", 32);
  const pid = strictB64url("pid", 16);
  const s = strictB64url("s", 32);
  const expS = g("exp");
  if (!/^\d{1,12}$/.test(expS)) throw new Error("bad exp");
  const exp = Number(expS);
  if (exp < nowS) throw new Error("pairing QR expired");
  if (exp > nowS + 600) throw new Error("pairing QR expiry too far in the future");
  return { relay, rs, pid, s, exp };
}

/** What the phone puts into Noise message 3 when pairing (JSON, UTF-8). */
export interface PairPayload {
  t: "pair";
  v: 2;
  name: string;
  /** Secure Enclave P-256 keys, 65-byte X9.63, standard base64 (as in v1). */
  pubkey: string;
  approvalPubkey: string;
  watchApprovalPubkey: string;
  /** 32 random bytes from the phone, base64url. */
  roomSecret: string;
  /** HMAC-SHA256 under the QR secret, standard base64. See pairMac. */
  mac: string;
}

export interface PairInputs {
  name: string;
  pubkey: Uint8Array;
  approvalPubkey: Uint8Array;
  watchApprovalPubkey: Uint8Array;
  roomSecret: Uint8Array;
}

/**
 * mac = HMAC-SHA256(key = s, lp("clusty/v2 pair-mac") || lp(pid) || lp(rs) || lp(phoneStatic) ||
 *   lp(pubkey) || lp(approvalPubkey) || lp(watchApprovalPubkey) || lp(roomSecret) || lp(utf8(name)))
 * phoneStatic = the phone's X25519 static public key, the one it sends in message 3.
 */
export function pairMac(s: Uint8Array, pid: Uint8Array, rs: Uint8Array, phoneStatic: Uint8Array, k: PairInputs): Uint8Array {
  return hmac(sha256, s, concat(
    lp("clusty/v2 pair-mac"), lp(pid), lp(rs), lp(phoneStatic),
    lp(k.pubkey), lp(k.approvalPubkey), lp(k.watchApprovalPubkey), lp(k.roomSecret), lp(utf8(k.name)),
  ));
}

function checkInputs(k: PairInputs): void {
  for (const [n, v] of [["pubkey", k.pubkey], ["approvalPubkey", k.approvalPubkey], ["watchApprovalPubkey", k.watchApprovalPubkey]] as const) {
    if (v.length !== 65 || v[0] !== 0x04) throw new Error(`${n} must be a 65-byte X9.63 P-256 key`);
  }
  if (equalBytes(k.pubkey, k.approvalPubkey) || equalBytes(k.pubkey, k.watchApprovalPubkey) || equalBytes(k.approvalPubkey, k.watchApprovalPubkey)) {
    throw new Error("the three keys must differ");
  }
  if (k.roomSecret.length !== 32) throw new Error("roomSecret must be 32 bytes");
  const nb = utf8(k.name).length;
  if (nb < 1 || nb > MAX_NAME_BYTES) throw new Error("name must be 1 to 100 UTF-8 bytes");
}

/** Phone side: the message 3 payload bytes. */
export function buildPairPayload(qr: PairQr, phoneStatic: Uint8Array, k: PairInputs): Uint8Array {
  checkInputs(k);
  const p: PairPayload = {
    t: "pair", v: 2, name: k.name,
    pubkey: toB64(k.pubkey), approvalPubkey: toB64(k.approvalPubkey), watchApprovalPubkey: toB64(k.watchApprovalPubkey),
    roomSecret: toB64url(k.roomSecret),
    mac: toB64(pairMac(qr.s, qr.pid, qr.rs, phoneStatic, k)),
  };
  return utf8(JSON.stringify(p));
}

/**
 * Bridge side: parses and checks a message 3 payload. Returns the inputs on success, throws otherwise.
 * `phoneStatic` is HandshakeResult.remoteStatic.
 */
export function openPairPayload(payload: Uint8Array, s: Uint8Array, pid: Uint8Array, rs: Uint8Array, phoneStatic: Uint8Array): PairInputs {
  let j: Record<string, unknown>;
  try { j = JSON.parse(fromUtf8(payload)); } catch { throw new Error("pair payload is not JSON"); }
  if (!j || typeof j !== "object" || j.t !== "pair" || j.v !== 2) throw new Error("not a v2 pair payload");
  for (const f of ["name", "pubkey", "approvalPubkey", "watchApprovalPubkey", "roomSecret", "mac"]) {
    if (typeof j[f] !== "string") throw new Error(`missing ${f}`);
  }
  const k: PairInputs = {
    name: j.name as string,
    pubkey: fromB64(j.pubkey as string),
    approvalPubkey: fromB64(j.approvalPubkey as string),
    watchApprovalPubkey: fromB64(j.watchApprovalPubkey as string),
    roomSecret: fromB64(j.roomSecret as string),
  };
  checkInputs(k);
  const want = pairMac(s, pid, rs, phoneStatic, k);
  if (!equalBytes(want, fromB64(j.mac as string))) throw new Error("pair mac mismatch");
  return k;
}

/**
 * 6-digit SAS from the final Noise handshake hash: SHA-256(lp("clusty/v2 sas") || lp(h)), first 4 bytes as
 * big-endian uint32, mod 1 000 000, zero padded. Phone shows it, the user types it on the Mac.
 */
export function sas(handshakeHash: Uint8Array): string {
  const d = sha256(concat(lp("clusty/v2 sas"), lp(handshakeHash)));
  return String(readU32be(d, 0) % 1_000_000).padStart(6, "0");
}

export const AUTH_V2_PREFIX = "clusty-auth-v2";
export const WATCH_AUTH_V2_PREFIX = "clusty-watch-auth-v2";

/** v1 auth string with the cert fingerprint replaced by hex(handshake hash). Signed with the SE auth key. */
export function authMessageV2(nonce: string, handshakeHash: Uint8Array, deviceId: string): string {
  return `${AUTH_V2_PREFIX}|${nonce}|${toHex(handshakeHash)}|${deviceId}`;
}

export function watchAuthMessageV2(nonce: string, handshakeHash: Uint8Array, deviceId: string): string {
  return `${WATCH_AUTH_V2_PREFIX}|${nonce}|${toHex(handshakeHash)}|${deviceId}`;
}
