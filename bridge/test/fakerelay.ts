// Minimal in-process relay for tests: the routing, admission and control ops of docs/relay-protocol.md
// sections 4 to 7 and 11 on a local `ws` server. No quotas, no storage, no push worker: pushes are
// recorded so a test can open them like the phone's extension would.
import http from "node:http";
import type net from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import {
  CH_BYTES, CLOSE, CONNECT_PATH, fromB64, isApnsToken, isRoomHex, randomBytes, readU32be, toB64url, toHex, u32be, verifyAdmission, concat,
  fromHex, type Role,
} from "../../relay/client/src/index.ts";

interface Sock { ws: WebSocket; role: Role; room: string; nonce: Uint8Array; st: 0 | 1 | 2; ch: number; vk: string; pair: boolean }
interface Room { bridgeVk: string; pairVk: string | null; pairExp: number; phones: Set<string>; tokens: Map<string, string> }

export interface FakeRelay {
  url: string;
  rooms: Map<string, Room>;
  /** Every control op the relay accepted, in order (bridge and phone). */
  ops: { role: Role; room: string; m: Record<string, unknown> }[];
  pushes: { room: string; ct: string; collapseId?: string }[];
  /** Live sockets per room and role. */
  sockets(room: string, role: Role): Sock[];
  close(): Promise<void>;
}

export async function startFakeRelay(): Promise<FakeRelay> {
  const rooms = new Map<string, Room>();
  const socks = new Set<Sock>();
  const ops: FakeRelay["ops"] = [];
  const pushes: FakeRelay["pushes"] = [];
  const wss = new WebSocketServer({ noServer: true, maxPayload: 70 * 1024 });
  const srv = http.createServer((_req, res) => { res.writeHead(404); res.end("not found"); });
  const notFound = (sock: net.Socket) => { sock.end("HTTP/1.1 404 Not Found\r\ncontent-length: 9\r\n\r\nnot found"); };

  const open = (room: string, role: Role) => [...socks].filter((s) => s.room === room && s.role === role && s.st === 1);
  const send = (s: Sock, m: Record<string, unknown>) => { if (s.ws.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify(m)); };
  const closeSock = (s: Sock, code: number, reason: string) => {
    const was = s.st === 1;
    s.st = 2;
    try { s.ws.close(code, reason); } catch { /* gone */ }
    if (was) gone(s);
  };
  const gone = (s: Sock) => {
    socks.delete(s);
    if (s.role === "phone") for (const b of open(s.room, "bridge")) send(b, { t: "peer", ch: s.ch, up: false });
    else if (!open(s.room, "bridge").length) for (const p of open(s.room, "phone")) send(p, { t: "bridge", up: false });
  };

  srv.on("upgrade", (req, sock, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    const room = String(req.headers["x-clusty-room"] ?? "");
    const role = String(req.headers["x-clusty-role"] ?? "");
    if (url.pathname !== CONNECT_PATH || url.search || req.method !== "GET" || req.headers.origin || !isRoomHex(room) || (role !== "bridge" && role !== "phone")) {
      return notFound(sock as net.Socket);
    }
    wss.handleUpgrade(req, sock, head, (ws) => {
      let ch = 0;
      while (!ch || [...socks].some((x) => x.room === room && x.ch === ch)) ch = readU32be(randomBytes(4));
      const s: Sock = { ws, role: role as Role, room, nonce: randomBytes(32), st: 0, ch, vk: "", pair: false };
      socks.add(s);
      ws.on("message", (data, isBinary) => onMessage(s, data as Buffer, isBinary));
      ws.on("close", () => { if (s.st === 1) gone(s); s.st = 2; socks.delete(s); });
      ws.on("error", () => {});
      send(s, { t: "challenge", v: 2, nonce: toB64url(s.nonce) });
    });
  });

  function admit(s: Sock, text: string): void {
    const deny = () => closeSock(s, CLOSE.DENIED, "denied");
    let j: Record<string, any>;
    try { j = JSON.parse(text); } catch { return deny(); }
    if (!j || j.t !== "auth" || j.v !== 2 || typeof j.sig !== "string") return deny();
    const sig = fromB64(j.sig);
    const r = rooms.get(s.room);
    const nowS = Math.floor(Date.now() / 1000);
    let cands: { vk: string; pair: boolean }[] = [];
    let claim: Room | null = null;
    if (s.role === "bridge") {
      if (r) cands = [{ vk: r.bridgeVk, pair: false }];
      else if (j.claim && Number.isInteger(j.claim.pairExp) && j.claim.pairExp > nowS && j.claim.pairExp <= nowS + 600) {
        claim = { bridgeVk: toHex(fromB64(j.claim.bridge)), pairVk: toHex(fromB64(j.claim.pair)), pairExp: j.claim.pairExp, phones: new Set(), tokens: new Map() };
        cands = [{ vk: claim.bridgeVk, pair: false }];
      }
    } else if (r) {
      cands = [...r.phones].map((vk) => ({ vk, pair: false }));
      if (r.pairVk && r.pairExp > nowS) cands.push({ vk: r.pairVk, pair: true });
    }
    const match = cands.find((c) => verifyAdmission(fromHex(c.vk), s.role, s.nonce, fromHex(s.room), sig));
    if (!match) return deny();
    if (claim) rooms.set(s.room, claim);
    s.st = 1;
    s.vk = match.vk;
    s.pair = match.pair;
    if (s.role === "bridge") {
      for (const old of open(s.room, "bridge")) if (old !== s) closeSock(old, CLOSE.REPLACED, "replaced");
      send(s, { t: "ready", v: 2, role: "bridge", phones: open(s.room, "phone").map((p) => ({ ch: p.ch, pairing: p.pair })) });
      for (const p of open(s.room, "phone")) send(p, { t: "bridge", up: true });
    } else {
      send(s, { t: "ready", v: 2, role: "phone", ch: s.ch, bridge: open(s.room, "bridge").length > 0 });
      for (const b of open(s.room, "bridge")) send(b, { t: "peer", ch: s.ch, up: true, pairing: s.pair });
    }
  }

  function onMessage(s: Sock, data: Buffer, isBinary: boolean): void {
    if (s.st === 2) return;
    if (s.st === 0) {
      if (isBinary) return closeSock(s, CLOSE.DENIED, "denied");
      return admit(s, String(data));
    }
    if (isBinary) {
      const b = new Uint8Array(data);
      if (s.role === "phone") {
        const bridge = open(s.room, "bridge")[0];
        if (bridge) bridge.ws.send(concat(u32be(s.ch), b));
        return;
      }
      const ch = readU32be(b, 0);
      const phone = open(s.room, "phone").find((p) => p.ch === ch);
      if (phone) phone.ws.send(b.slice(CH_BYTES));
      else send(s, { t: "peer", ch, up: false });
      return;
    }
    let j: Record<string, any>;
    try { j = JSON.parse(String(data)); } catch { return closeSock(s, CLOSE.PROTOCOL, "bad control"); }
    const id = j.id;
    const ok = (extra: Record<string, unknown> = {}) => send(s, { t: "ok", id, ...extra });
    const err = (code: string) => send(s, { t: "err", id, code });
    if (j.t === "ping") return send(s, { t: "pong", id });
    ops.push({ role: s.role, room: s.room, m: j });
    const r = rooms.get(s.room)!;
    const bridgeOps = ["pairDone", "phoneAdd", "phoneRemove", "kick", "push", "deleteRoom"];
    if (!bridgeOps.includes(j.t) && j.t !== "pushToken" && j.t !== "pushTokenClear") return err("E_UNKNOWN_OP");
    if ((s.role === "bridge") !== bridgeOps.includes(j.t)) return err("E_ROLE");
    switch (j.t) {
      case "pairDone": {
        const target = open(s.room, "phone").find((p) => p.ch === j.ch);
        if (!r.pairVk || !target || !target.pair) return err("E_STATE");
        const vk = toHex(fromB64(String(j.verifier)));
        r.phones.add(vk);
        r.pairVk = null;
        target.vk = vk;
        target.pair = false;
        for (const p of open(s.room, "phone")) if (p !== target && p.pair) closeSock(p, CLOSE.DENIED, "pairing closed");
        return ok();
      }
      case "phoneRemove": {
        const vk = toHex(fromB64(String(j.verifier)));
        r.phones.delete(vk);
        r.tokens.delete(vk);
        for (const p of open(s.room, "phone")) if (p.vk === vk) closeSock(p, CLOSE.REVOKED, "revoked");
        return ok();
      }
      case "kick": {
        const p = open(s.room, "phone").find((x) => x.ch === j.ch);
        if (p) closeSock(p, CLOSE.PROTOCOL, "kicked");
        return ok();
      }
      case "deleteRoom": {
        ok();
        rooms.delete(s.room);
        for (const x of [...socks]) if (x.room === s.room) closeSock(x, CLOSE.ROOM_GONE, "room deleted");
        return;
      }
      case "push": {
        if (typeof j.ct !== "string" || j.ct.length < 40 || j.ct.length > 3072) return err("E_BAD_REQUEST");
        if (!r.tokens.size) return err("E_NO_TOKENS");
        pushes.push({ room: s.room, ct: j.ct, ...(j.collapseId ? { collapseId: j.collapseId } : {}) });
        return send(s, { t: "pushResult", id, sent: r.tokens.size, failed: 0, pruned: 0 });
      }
      case "pushToken": {
        if (s.pair) return err("E_STATE");
        if (j.platform !== "apns" || !isApnsToken(j.token)) return err("E_BAD_REQUEST");
        r.tokens.set(s.vk, String(j.token).toLowerCase());
        return ok();
      }
      default: return err("E_UNKNOWN_OP");
    }
  }

  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", () => res()));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    url: `ws://127.0.0.1:${port}`,
    rooms, ops, pushes,
    sockets: (room, role) => open(room, role),
    close: () => new Promise<void>((res) => {
      for (const s of socks) s.ws.terminate();
      wss.close();
      srv.close(() => res());
    }),
  };
}
