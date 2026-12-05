// Push worker with a stub fetch in place of Apple and Google. No request leaves the test.
import { beforeEach, describe, expect, it } from "vitest";
import { fromB64, randomBytes, toB64, toB64url, utf8 } from "../client/src/index.ts";
import { resetApnsCache } from "../src/push/apns.ts";
import { resetFcmCache } from "../src/push/fcm.ts";
import { handlePush, type FetchFn, type PushEnv } from "../src/push/index.ts";

interface Seen { url: string; init: RequestInit }

function stub(reply: (url: string, init: RequestInit) => Response): { fetchFn: FetchFn; seen: Seen[] } {
  const seen: Seen[] = [];
  return { seen, fetchFn: async (url, init) => { seen.push({ url, init }); return reply(url, init); } };
}

function pem(der: ArrayBuffer): string {
  const b = toB64(new Uint8Array(der));
  return `-----BEGIN PRIVATE KEY-----\n${b.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

const TOKEN = "cd".repeat(32);
const CT = toB64url(randomBytes(120));

function send(body: Record<string, unknown>, env: PushEnv, fetchFn: FetchFn): Promise<Response> {
  return handlePush(new Request("https://push.internal/v2/send", { method: "POST", body: JSON.stringify(body) }), env, fetchFn);
}

describe("APNs", () => {
  let env: PushEnv;
  let pub: CryptoKey;

  beforeEach(async () => {
    resetApnsCache();
    const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    pub = kp.publicKey;
    env = {
      APNS_KEY_P8: pem((await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer),
      APNS_KEY_ID: "ABCDE12345", APNS_TEAM_ID: "Y2JC2VK9VP", APNS_BUNDLE_ID: "com.example.clusty",
    };
  });

  it("sends a generic mutable alert with the ciphertext, collapse id and a valid ES256 provider token", async () => {
    const s = stub(() => new Response(null, { status: 200 }));
    const res = await send({ platform: "apns", env: "sandbox", token: TOKEN, ct: CT, collapseId: "abc_DEF-1" }, env, s.fetchFn);
    expect(await res.json()).toEqual({ status: 200, dead: false });
    expect(s.seen).toHaveLength(1);
    const { url, init } = s.seen[0];
    expect(url).toBe(`https://api.sandbox.push.apple.com/3/device/${TOKEN}`);
    const h = init.headers as Record<string, string>;
    expect(h["apns-push-type"]).toBe("alert");
    expect(h["apns-topic"]).toBe("com.example.clusty");
    expect(h["apns-collapse-id"]).toBe("abc_DEF-1");
    expect(h["apns-priority"]).toBe("10");
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({ aps: { alert: { title: "Clusty", body: "New activity" }, "mutable-content": 1, sound: "default" }, c: CT, v: 2 });
    const jwt = h.authorization.replace(/^bearer /, "");
    const [hd, cl, sig] = jwt.split(".");
    expect(JSON.parse(new TextDecoder().decode(fromB64(hd)))).toEqual({ kid: "ABCDE12345", alg: "ES256" });
    const claims = JSON.parse(new TextDecoder().decode(fromB64(cl)));
    expect(claims.iss).toBe("Y2JC2VK9VP");
    expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(5);
    const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pub, fromB64(sig), utf8(`${hd}.${cl}`));
    expect(ok).toBe(true);
  });

  it("uses the production host and reuses the provider token", async () => {
    const s = stub(() => new Response(null, { status: 200 }));
    await send({ platform: "apns", env: "production", token: TOKEN, ct: CT }, env, s.fetchFn);
    await send({ platform: "apns", env: "production", token: TOKEN, ct: CT }, env, s.fetchFn);
    expect(s.seen[0].url.startsWith("https://api.push.apple.com/3/device/")).toBe(true);
    const a = (s.seen[0].init.headers as Record<string, string>).authorization;
    const b = (s.seen[1].init.headers as Record<string, string>).authorization;
    expect(a).toBe(b);
    expect((s.seen[0].init.headers as Record<string, string>)["apns-collapse-id"]).toBeUndefined();
  });

  it("marks 410, Unregistered and BadDeviceToken dead, other errors not", async () => {
    const cases: [number, string | null, boolean][] = [
      [410, "Unregistered", true], [400, "BadDeviceToken", true], [400, "BadCollapseId", false],
      [429, "TooManyRequests", false], [500, null, false],
    ];
    for (const [status, reason, dead] of cases) {
      const s = stub(() => new Response(reason ? JSON.stringify({ reason }) : null, { status }));
      const r = (await (await send({ platform: "apns", env: "sandbox", token: TOKEN, ct: CT }, env, s.fetchFn)).json()) as Record<string, unknown>;
      expect(r).toEqual({ status, ...(reason ? { reason } : {}), dead });
    }
  });

  it("drops a rejected provider token (403) so the next send signs a new one", async () => {
    let n = 0;
    const s = stub(() => new Response(JSON.stringify({ reason: "ExpiredProviderToken" }), { status: n++ === 0 ? 403 : 200 }));
    await send({ platform: "apns", env: "sandbox", token: TOKEN, ct: CT }, env, s.fetchFn);
    // ECDSA signatures are randomized, so a freshly signed token differs even within the same second.
    await send({ platform: "apns", env: "sandbox", token: TOKEN, ct: CT }, env, s.fetchFn);
    const a = (s.seen[0].init.headers as Record<string, string>).authorization;
    const b = (s.seen[1].init.headers as Record<string, string>).authorization;
    expect(a).not.toBe(b);
  });

  it("answers 503 when APNs is not configured, without calling out", async () => {
    const s = stub(() => new Response(null, { status: 200 }));
    const r = await (await send({ platform: "apns", env: "sandbox", token: TOKEN, ct: CT }, {}, s.fetchFn)).json();
    expect(r).toEqual({ status: 503, reason: "apns not configured", dead: false });
    expect(s.seen).toHaveLength(0);
  });
});

describe("FCM", () => {
  let env: PushEnv;

  beforeEach(async () => {
    resetFcmCache();
    const kp = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"],
    )) as CryptoKeyPair;
    env = {
      FCM_SERVICE_ACCOUNT: JSON.stringify({
        project_id: "clusty-test", client_email: "push@clusty-test.iam.gserviceaccount.com",
        private_key: pem((await crypto.subtle.exportKey("pkcs8", kp.privateKey)) as ArrayBuffer),
      }),
    };
  });

  const google = (send: (init: RequestInit) => Response) => stub((url, init) => {
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "ya29.test", expires_in: 3600 });
    return send(init);
  });

  it("gets one access token and sends data-only messages with the ciphertext", async () => {
    const s = google(() => Response.json({ name: "projects/clusty-test/messages/1" }));
    const fcmToken = "fcm_token-ABC:" + "x".repeat(40);
    for (let i = 0; i < 2; i++) {
      const r = await (await send({ platform: "fcm", env: "production", token: fcmToken, ct: CT, collapseId: "cid1" }, env, s.fetchFn)).json();
      expect(r).toEqual({ status: 200, dead: false });
    }
    expect(s.seen.map((x) => x.url)).toEqual([
      "https://oauth2.googleapis.com/token",
      "https://fcm.googleapis.com/v1/projects/clusty-test/messages:send",
      "https://fcm.googleapis.com/v1/projects/clusty-test/messages:send",
    ]);
    const form = new URLSearchParams(String(s.seen[0].init.body));
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const claims = JSON.parse(new TextDecoder().decode(fromB64(form.get("assertion")!.split(".")[1])));
    expect(claims.scope).toBe("https://www.googleapis.com/auth/firebase.messaging");
    expect(claims.aud).toBe("https://oauth2.googleapis.com/token");
    const msg = JSON.parse(String(s.seen[1].init.body));
    expect(msg).toEqual({ message: { token: fcmToken, data: { c: CT, v: "2", cid: "cid1" }, android: { priority: "HIGH", ttl: "3600s", collapse_key: "cid1" } } });
    expect(msg.message.notification).toBeUndefined();
    expect((s.seen[1].init.headers as Record<string, string>).authorization).toBe("Bearer ya29.test");
  });

  it("marks UNREGISTERED dead", async () => {
    const s = google(() => Response.json({ error: { code: 404, status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } }, { status: 404 }));
    const r = await (await send({ platform: "fcm", env: "production", token: "t".repeat(30), ct: CT }, env, s.fetchFn)).json();
    expect(r).toEqual({ status: 404, reason: "UNREGISTERED", dead: true });
  });

  it("a quota error is not a dead token", async () => {
    const s = google(() => Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ errorCode: "QUOTA_EXCEEDED" }] } }, { status: 429 }));
    const r = await (await send({ platform: "fcm", env: "production", token: "t".repeat(30), ct: CT }, env, s.fetchFn)).json();
    expect(r).toEqual({ status: 429, reason: "QUOTA_EXCEEDED", dead: false });
  });
});

describe("request validation", () => {
  it("404 for anything but POST /v2/send, 400 for bad bodies", async () => {
    const s = stub(() => new Response(null, { status: 200 }));
    expect((await handlePush(new Request("https://push.internal/v2/send"), {}, s.fetchFn)).status).toBe(404);
    expect((await handlePush(new Request("https://push.internal/", { method: "POST", body: "{}" }), {}, s.fetchFn)).status).toBe(404);
    const bad = [
      { platform: "apns", env: "sandbox", token: "zz", ct: CT },
      { platform: "apns", env: "staging", token: TOKEN, ct: CT },
      { platform: "mail", env: "sandbox", token: TOKEN, ct: CT },
      { platform: "apns", env: "sandbox", token: TOKEN, ct: "short" },
      { platform: "apns", env: "sandbox", token: TOKEN, ct: CT, collapseId: "x".repeat(65) },
    ];
    for (const b of bad) expect((await send(b, {}, s.fetchFn)).status).toBe(400);
    expect(s.seen).toHaveLength(0);
  });
});
