// JWT signing with WebCrypto: ES256 for the APNs provider token, RS256 for the Google OAuth assertion.
import { fromB64, toB64url, utf8 } from "../../client/src/bytes.ts";

export function pemToDer(pem: string): Uint8Array {
  const body = pem.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "").replace(/\s+/g, "");
  return fromB64(body);
}

function b64json(o: unknown): string {
  return toB64url(utf8(JSON.stringify(o)));
}

const keyCache = new Map<string, CryptoKey>();

async function importKey(pem: string, alg: "ES256" | "RS256"): Promise<CryptoKey> {
  const k = `${alg}:${pem}`;
  const hit = keyCache.get(k);
  if (hit) return hit;
  const params = alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", pemToDer(pem), params, false, ["sign"]);
  keyCache.set(k, key);
  return key;
}

/** Signs header.claims. ES256 output from WebCrypto is already raw r||s, which is what JWS wants. */
export async function signJwt(pem: string, alg: "ES256" | "RS256", header: Record<string, unknown>, claims: Record<string, unknown>): Promise<string> {
  const key = await importKey(pem, alg);
  const input = `${b64json({ ...header, alg })}.${b64json(claims)}`;
  const params = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  const sig = new Uint8Array(await crypto.subtle.sign(params, key, utf8(input)));
  return `${input}.${toB64url(sig)}`;
}
