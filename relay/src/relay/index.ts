// Clusty relay worker. One route: GET /v2/connect with a WebSocket upgrade. Everything else, and every
// malformed or Origin-carrying request, gets the same 404. The room id travels in a header, never in the URL.
import { CONNECT_PATH, ROLE_HEADER, ROOM_HEADER, isRoomHex } from "../../client/src/protocol.ts";
import type { Env } from "./env.ts";

export { RoomDO } from "./room.ts";

export function notFound(): Response {
  return new Response("not found\n", { status: 404, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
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
    const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
    return stub.fetch(req);
  },
} satisfies ExportedHandler<Env>;
