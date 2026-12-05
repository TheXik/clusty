// One-time pairing. `pajama pair` writes the secret to ~/.pajama/pairing.json (0600) and the running
// server consumes it on the first valid `pair` message. Valid 5 minutes.
// Before the device is stored, the server writes pairing-pending.json (name, node, SAS, no secrets),
// `pajama pair` shows the SAS and asks y/n, and writes pairing-decision.json bound to that SAS.
import crypto from "node:crypto";
import fs from "node:fs";
import { paths, writeSecretFile } from "../config.ts";
import { b64url } from "./auth.ts";

export const PAIR_TTL_S = 300;

export interface PairTarget { host: string; ip: string; port: number; fp: string }

export function pairUrl(t: PairTarget, secret: string, exp: number): string {
  const q = new URLSearchParams({ h: t.host, ip: t.ip, p: String(t.port), fp: t.fp, s: secret, exp: String(exp) });
  return `pajama://pair?${q.toString()}`;
}

export function createPairing(t: PairTarget, file = paths.pairing, nowS = Math.floor(Date.now() / 1000)): { url: string; exp: number } {
  clearPending();
  const secret = b64url(crypto.randomBytes(32));
  const exp = nowS + PAIR_TTL_S;
  writeSecretFile(file, JSON.stringify({ secret, exp }));
  return { url: pairUrl(t, secret, exp), exp };
}

/** The active v1 secret and its expiry, or null if none, expired (expired files are removed) or a v2 pairing. */
export function activePairing(file = paths.pairing, nowS = Math.floor(Date.now() / 1000)): { secret: Buffer; exp: number } | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j.v === 2 || typeof j.secret !== "string" || typeof j.exp !== "number") return null;
    if (j.exp < nowS) { fs.rmSync(file, { force: true }); return null; }
    const secret = Buffer.from(j.secret, "base64url");
    return secret.length === 32 ? { secret, exp: j.exp } : null;
  } catch {
    return null;
  }
}

/** Returns the active secret bytes, or null if none or expired. */
export function activePairingSecret(file = paths.pairing, nowS = Math.floor(Date.now() / 1000)): Buffer | null {
  return activePairing(file, nowS)?.secret ?? null;
}

export function consumePairing(file = paths.pairing): void {
  fs.rmSync(file, { force: true });
}

// ---------- relay pairing (v2, docs/relay-protocol.md section 7) ----------

/** One relay pairing: `pair` writes it (0600) into the same pairing.json, the server claims the room. */
export interface RelayPairing { url: string; pid: Buffer; s: Buffer; exp: number }

/** Writes a fresh v2 pairing (pid, one-time secret s, exp at most 300 s ahead) for the running server. */
export function createRelayPairing(url: string, file = paths.pairing, nowS = Math.floor(Date.now() / 1000)): RelayPairing {
  clearPending();
  fs.rmSync(paths.pairingRelay, { force: true });
  const p: RelayPairing = { url, pid: crypto.randomBytes(16), s: crypto.randomBytes(32), exp: nowS + PAIR_TTL_S };
  writeSecretFile(file, JSON.stringify({ v: 2, relay: url, pid: b64url(p.pid), s: b64url(p.s), exp: p.exp }));
  return p;
}

/** The active v2 pairing, or null if none, expired, malformed or a v1 pairing. */
export function activeRelayPairing(file = paths.pairing, nowS = Math.floor(Date.now() / 1000)): RelayPairing | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j.v !== 2 || typeof j.relay !== "string" || typeof j.pid !== "string" || typeof j.s !== "string" || typeof j.exp !== "number") return null;
    if (j.exp < nowS) { fs.rmSync(file, { force: true }); return null; }
    const pid = Buffer.from(j.pid, "base64url");
    const s = Buffer.from(j.s, "base64url");
    return pid.length === 16 && s.length === 32 ? { url: j.relay, pid, s, exp: j.exp } : null;
  } catch {
    return null;
  }
}

/** Server -> `pair`: the room for this pid is claimed (QR may be shown) or could not be. No secrets. */
export function writeRelayStatus(pid: Buffer, state: "ready" | "error", error?: string): void {
  writeSecretFile(paths.pairingRelay, JSON.stringify({ pid: b64url(pid), state, ...(error ? { error } : {}) }));
}

export function readRelayStatus(pid: Buffer): { state: "ready" | "error"; error?: string } | null {
  const j = readJson(paths.pairingRelay);
  if (!j || j.pid !== b64url(pid) || (j.state !== "ready" && j.state !== "error")) return null;
  return { state: j.state, ...(typeof j.error === "string" ? { error: j.error } : {}) };
}

// ---------- confirmation on the Mac ----------

export interface PendingPair { name: string; node: string; sas: string; exp: number; via?: "relay" }

function readJson(file: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

/** Server side: a validated pairing request waits for the Mac user. */
export function writePending(p: PendingPair): void {
  fs.rmSync(paths.pairingDecision, { force: true });
  writeSecretFile(paths.pairingPending, JSON.stringify(p));
}

/** CLI side: the request waiting for a decision, or null. */
export function readPending(nowS = Math.floor(Date.now() / 1000)): PendingPair | null {
  const j = readJson(paths.pairingPending);
  if (!j || typeof j.sas !== "string" || typeof j.exp !== "number" || j.exp < nowS) return null;
  return { name: String(j.name ?? ""), node: String(j.node ?? ""), sas: j.sas, exp: j.exp, ...(j.via === "relay" ? { via: "relay" as const } : {}) };
}

/** CLI side: the Mac user's answer for the request showing this SAS. */
export function writeDecision(sas: string, allow: boolean): void {
  writeSecretFile(paths.pairingDecision, JSON.stringify({ sas, allow }));
}

/** Server side: true/false once the user answered for exactly this SAS, null while waiting. */
export function readDecision(sas: string): boolean | null {
  const j = readJson(paths.pairingDecision);
  if (!j || j.sas !== sas || typeof j.allow !== "boolean") return null;
  return j.allow;
}

export function clearPending(): void {
  fs.rmSync(paths.pairingPending, { force: true });
  fs.rmSync(paths.pairingDecision, { force: true });
}

/** `pajama pair`: true only if the code typed on the Mac equals the SAS (spaces ignored, exactly 6 digits). */
export function codeMatches(typed: string, sas: string): boolean {
  const t = String(typed).replace(/\s+/g, "");
  return /^\d{6}$/.test(t) && /^\d{6}$/.test(sas) && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(sas));
}
