// Clusty push worker. Holds the APNs and FCM credentials. No public route (workers_dev false, no routes):
// only the relay reaches it, through a service binding. It sends one push per request and never sees
// content: the payload is the bridge's ciphertext, the visible alert text is fixed.
import { COLLAPSE_RE, PUSH_CT_MAX, PUSH_CT_MIN, isApnsToken, isFcmToken } from "../../client/src/protocol.ts";
import { sendApns } from "./apns.ts";
import { sendFcm } from "./fcm.ts";

export interface PushEnv {
  /** APNs auth key (.p8 file contents, PKCS#8 PEM). Secret. */
  APNS_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_BUNDLE_ID?: string;
  /** Google service account JSON with project_id, client_email, private_key. Secret. */
  FCM_SERVICE_ACCOUNT?: string;
}

export interface SendRequest {
  platform: "apns" | "fcm";
  env: "sandbox" | "production";
  token: string;
  ct: string;
  collapseId?: string;
}

export interface SendResult {
  /** 200 = accepted by Apple or Google. 0 = network error. 400 = bad request to this worker. 503 = not configured. */
  status: number;
  reason?: string;
  /** The token is dead (APNs 410 / Unregistered / BadDeviceToken, FCM 404 / UNREGISTERED). The relay deletes it. */
  dead: boolean;
}

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

function json(r: SendResult, status = 200): Response {
  return new Response(JSON.stringify(r), { status, headers: { "content-type": "application/json" } });
}

export function parseSend(j: unknown): SendRequest | null {
  if (!j || typeof j !== "object") return null;
  const o = j as Record<string, unknown>;
  if (o.platform !== "apns" && o.platform !== "fcm") return null;
  if (o.env !== "sandbox" && o.env !== "production") return null;
  if (o.platform === "apns" ? !isApnsToken(o.token) : !isFcmToken(o.token)) return null;
  if (typeof o.ct !== "string" || o.ct.length < PUSH_CT_MIN || o.ct.length > PUSH_CT_MAX || !/^[A-Za-z0-9_-]+$/.test(o.ct)) return null;
  if (o.collapseId !== undefined && (typeof o.collapseId !== "string" || !COLLAPSE_RE.test(o.collapseId))) return null;
  return { platform: o.platform, env: o.env, token: o.token as string, ct: o.ct, ...(o.collapseId ? { collapseId: o.collapseId as string } : {}) };
}

export async function handlePush(req: Request, env: PushEnv, fetchFn: FetchFn = (i, init) => fetch(i, init)): Promise<Response> {
  const url = new URL(req.url);
  if (req.method !== "POST" || url.pathname !== "/v2/send") return new Response("not found\n", { status: 404 });
  let body: unknown;
  try { body = await req.json(); } catch { return json({ status: 400, reason: "bad json", dead: false }, 400); }
  const s = parseSend(body);
  if (!s) return json({ status: 400, reason: "bad request", dead: false }, 400);
  try {
    return json(s.platform === "apns" ? await sendApns(env, fetchFn, s) : await sendFcm(env, fetchFn, s));
  } catch (e) {
    return json({ status: 0, reason: String((e as Error).message).slice(0, 100), dead: false });
  }
}

export default {
  fetch(req: Request, env: PushEnv): Promise<Response> {
    return handlePush(req, env);
  },
} satisfies ExportedHandler<PushEnv>;
