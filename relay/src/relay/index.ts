// Clusty relay worker. One route: GET /v2/connect with a WebSocket upgrade. Everything else, and every
// malformed or Origin-carrying request, gets the same 404. The room id travels in a header, never in the URL.
import { CONNECT_PATH, ROLE_HEADER, ROOM_HEADER, isRoomHex } from "../../client/src/protocol.ts";
import type { Env } from "./env.ts";

export { RoomDO } from "./room.ts";
export { ConnectLimiter } from "./limiter.ts";
import { limiterKey } from "./limiter.ts";

export function notFound(): Response {
  return new Response("not found\n", { status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
}

// Networks the limiter refused, and until when. Kept in memory so that a refused network costs no further
// Durable Object request. Best effort: every Worker instance has its own, and it is dropped when it grows.
const refused = new Map<string, number>();
const REFUSED_MAX = 10_000;

function slowDown(ms: number): Response {
  return new Response("slow down\n", { status: 429, headers: { "content-type": "text/plain", "cache-control": "no-store", "retry-after": String(Math.ceil(ms / 1000)) } });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const room = req.headers.get(ROOM_HEADER);
    const role = req.headers.get(ROLE_HEADER);
    const ok = req.method === "GET" &&
      url.pathname === CONNECT_PATH &&
      url.search === "" &&
      (req.headers.get("upgrade") ?? "").toLowerCase() === "websocket" &&
      !req.headers.has("origin") &&
      isRoomHex(room) &&
      (role === "bridge" || role === "phone");
    if (!ok) return notFound();
    // Exact connect limit and daily budget per client network, before a room is touched (limiter.ts).
    const ip = req.headers.get("cf-connecting-ip");
    if (ip && env.LIMITER) {
      const key = limiterKey(ip);
      const now = Date.now();
      const until = refused.get(key) ?? 0;
      if (until > now) return slowDown(until - now);
      const wait = await env.LIMITER.get(env.LIMITER.idFromName(key)).hit();
      if (wait > 0) {
        if (refused.size >= REFUSED_MAX) refused.clear();
        refused.set(key, now + wait);
        return slowDown(wait);
      }
      if (until) refused.delete(key);
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;
