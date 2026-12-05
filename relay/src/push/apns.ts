// APNs over HTTPS with a provider token (ES256 JWT, refreshed every 40 minutes, Apple allows 20 to 60).
// The visible alert is fixed and generic. mutable-content lets the Notification Service Extension decrypt
// `c` with the room's push key and replace title and body before the user sees anything.
import type { FetchFn, PushEnv, SendRequest, SendResult } from "./index.ts";
import { signJwt } from "./jwt.ts";

export const APNS_HOSTS = { sandbox: "https://api.sandbox.push.apple.com", production: "https://api.push.apple.com" } as const;
export const GENERIC_ALERT = { title: "Clusty", body: "New activity" } as const;
const JWT_TTL_S = 40 * 60;

let cached: { kid: string; token: string; at: number } | null = null;

/** Tests only. */
export function resetApnsCache(): void { cached = null; }

async function providerToken(env: PushEnv, nowS: number): Promise<string> {
  if (cached && cached.kid === env.APNS_KEY_ID && nowS - cached.at < JWT_TTL_S) return cached.token;
  const token = await signJwt(env.APNS_KEY_P8!, "ES256", { kid: env.APNS_KEY_ID }, { iss: env.APNS_TEAM_ID, iat: nowS });
  cached = { kid: env.APNS_KEY_ID!, token, at: nowS };
  return token;
}

export function apnsPayload(ct: string): Record<string, unknown> {
  return { aps: { alert: { ...GENERIC_ALERT }, "mutable-content": 1, sound: "default" }, c: ct, v: 2 };
}

const DEAD_REASONS = new Set(["Unregistered", "BadDeviceToken"]);

export async function sendApns(env: PushEnv, fetchFn: FetchFn, s: SendRequest): Promise<SendResult> {
  if (!env.APNS_KEY_P8 || !env.APNS_KEY_ID || !env.APNS_TEAM_ID || !env.APNS_BUNDLE_ID) return { status: 503, reason: "apns not configured", dead: false };
  const nowS = Math.floor(Date.now() / 1000);
  const res = await fetchFn(`${APNS_HOSTS[s.env]}/3/device/${s.token}`, {
    method: "POST",
    headers: {
      authorization: `bearer ${await providerToken(env, nowS)}`,
      "apns-push-type": "alert",
      "apns-topic": env.APNS_BUNDLE_ID,
      "apns-priority": "10",
      "apns-expiration": String(nowS + 3600),
      ...(s.collapseId ? { "apns-collapse-id": s.collapseId } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify(apnsPayload(s.ct)),
  });
  let reason: string | undefined;
  if (res.status !== 200) {
    try { reason = ((await res.json()) as { reason?: string }).reason; } catch { /* empty body */ }
    // An expired or rejected provider token is regenerated on the next send.
    if (res.status === 403) cached = null;
  }
  return { status: res.status, ...(reason ? { reason } : {}), dead: res.status === 410 || (!!reason && DEAD_REASONS.has(reason)) };
}
