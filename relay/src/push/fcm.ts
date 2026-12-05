// FCM HTTP v1, data-only messages (the app decrypts and shows the notification itself).
// OAuth: service account JWT (RS256) exchanged for an access token, cached until 5 minutes before expiry.
import type { FetchFn, PushEnv, SendRequest, SendResult } from "./index.ts";
import { signJwt } from "./jwt.ts";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

interface ServiceAccount { project_id: string; client_email: string; private_key: string }

let cached: { email: string; token: string; exp: number } | null = null;

/** Tests only. */
export function resetFcmCache(): void { cached = null; }

function account(env: PushEnv): ServiceAccount | null {
  if (!env.FCM_SERVICE_ACCOUNT) return null;
  try {
    const j = JSON.parse(env.FCM_SERVICE_ACCOUNT);
    if (typeof j.project_id === "string" && typeof j.client_email === "string" && typeof j.private_key === "string") return j;
  } catch { /* invalid */ }
  return null;
}

async function accessToken(sa: ServiceAccount, fetchFn: FetchFn, nowS: number): Promise<string> {
  if (cached && cached.email === sa.client_email && nowS < cached.exp - 300) return cached.token;
  const assertion = await signJwt(sa.private_key, "RS256", { typ: "JWT" },
    { iss: sa.client_email, scope: FCM_SCOPE, aud: GOOGLE_TOKEN_URL, iat: nowS, exp: nowS + 3600 });
  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
  });
  if (res.status !== 200) throw new Error(`google oauth ${res.status}`);
  const j = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!j.access_token) throw new Error("google oauth: no access_token");
  cached = { email: sa.client_email, token: j.access_token, exp: nowS + (j.expires_in ?? 3600) };
  return j.access_token;
}

export function fcmMessage(s: SendRequest): Record<string, unknown> {
  return {
    message: {
      token: s.token,
      data: { c: s.ct, v: "2", ...(s.collapseId ? { cid: s.collapseId } : {}) },
      android: { priority: "HIGH", ttl: "3600s", ...(s.collapseId ? { collapse_key: s.collapseId } : {}) },
    },
  };
}

export async function sendFcm(env: PushEnv, fetchFn: FetchFn, s: SendRequest): Promise<SendResult> {
  const sa = account(env);
  if (!sa) return { status: 503, reason: "fcm not configured", dead: false };
  const nowS = Math.floor(Date.now() / 1000);
  const token = await accessToken(sa, fetchFn, nowS);
  const res = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(fcmMessage(s)),
  });
  if (res.status === 200) return { status: 200, dead: false };
  let code: string | undefined;
  try {
    const j = (await res.json()) as { error?: { status?: string; details?: { errorCode?: string }[] } };
    code = j.error?.details?.find((d) => d.errorCode)?.errorCode ?? j.error?.status;
  } catch { /* empty body */ }
  if (res.status === 401) cached = null;
  return { status: res.status, ...(code ? { reason: code } : {}), dead: res.status === 404 || code === "UNREGISTERED" };
}
