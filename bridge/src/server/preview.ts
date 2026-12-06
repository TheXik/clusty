// Localhost preview: proxies <tailscale ip>:<port> to 127.0.0.1:<port>.
// Access needs a one-time token (60 s) that is swapped for an HttpOnly cookie. Every request also needs
// a whois-allowed peer whose node is the one the cookie's device was paired from, and that device must
// still be paired. Plain HTTP inside the tailnet (WireGuard encrypts it), so dev servers with HMR work.
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import { log } from "../log.ts";
import { listenerPids } from "./ports.ts";
import { normalizeIp, type WhoIs, type WhoisChecker } from "./tailscale.ts";

const TOKEN_TTL_MS = 60_000;
export const COOKIE_TTL_S = 3600;
const IDLE_CLOSE_MS = 60 * 60_000;
const TARGET_CHECK_MS = 1000;
const COOKIE_PREFIX = "pajama_preview_";

/** True if `deviceId` is still paired and `peer` is its paired Tailscale node. */
export type DeviceCheck = (deviceId: string, peer: WhoIs) => boolean;

interface Proxy {
  target: number;
  /** Loopback address the checked listener is on ("127.0.0.1" or "::1"). */
  dialHost: string;
  listenPort: number;
  server: http.Server;
  cookies: Map<string, { exp: number; deviceId: string }>;
  /** Listener pids checked at ports.open. Every upstream dial re-checks the port and must find exactly these. */
  pids: number[];
  /** Last listener check, shared by all dials for up to 1 s. */
  targetCheck: { at: number; ok: Promise<boolean> } | null;
  /** Set on the first failed check: every dial is refused until ports.open re-pins the port. */
  broken: boolean;
  /** Every client socket that passed the cookie check (HTTP keep-alive, SSE, websocket) -> owner + cookie expiry. */
  sockets: Map<net.Socket, { deviceId: string; exp: number }>;
  lastUsed: number;
}

// RFC 9110 7.6.1 hop-by-hop headers, plus the ones named in Connection.
const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
/** Framing and routing headers a Connection list may never remove (else bodies go upstream unframed). */
const KEEP = new Set(["content-length", "host"]);

export function stripHopByHop(h: http.IncomingHttpHeaders | http.OutgoingHttpHeaders, keepUpgrade = false): Record<string, string | string[] | number> {
  const named = String(h.connection ?? "").split(",").map((s) => s.trim().toLowerCase()).filter((n) => n && !KEEP.has(n));
  const out: Record<string, string | string[] | number> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    const key = k.toLowerCase();
    if (keepUpgrade && (key === "connection" || key === "upgrade")) { out[key] = v as string; continue; }
    if (HOP.includes(key) || named.includes(key)) continue;
    out[key] = v as string | string[] | number;
  }
  return out;
}

/** True when `origin` is exactly http://<ip>:<port>, the origin of the proxy's own pages. A missing Origin is refused. */
export function sameOrigin(origin: string | string[] | undefined, ip: string, port: number): boolean {
  if (typeof origin !== "string" || !origin) return false;
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  const host = ip.includes(":") ? `[${ip}]` : ip;
  let want: URL;
  try { want = new URL(`http://${host}:${port}`); } catch { return false; }
  return u.origin === want.origin && origin.replace(/\/$/, "") === u.origin;
}

/** Upstream Set-Cookie headers, minus any that would set or overwrite a pajama_preview_* cookie. */
export function filterSetCookie(v: string | string[] | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  const out = (Array.isArray(v) ? v : [v]).filter((c) => !c.trim().toLowerCase().startsWith(COOKIE_PREFIX));
  return out.length ? out : undefined;
}

function parseUrl(raw: string | undefined): URL | null {
  try { return new URL(raw ?? "/", "http://x"); } catch { return null; }
}

/** Methods for which Node does not chunk by default: a body of unknown length would go upstream unframed. */
const NO_CHUNK = new Set(["GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);

/** Drops every pajama_preview_* cookie (any port) before a request goes upstream. */
export function stripPreviewCookies(h: string | undefined): string {
  return String(h ?? "").split(";").map((s) => s.trim()).filter((s) => s && !s.startsWith(COOKIE_PREFIX)).join("; ");
}

export class PreviewManager {
  private proxies = new Map<number, Proxy>();
  private tokens = new Map<string, { target: number; exp: number; deviceId: string }>();
  private ip: string;
  private whois: WhoisChecker;
  private check: DeviceCheck;
  private listeners: (port: number) => Promise<number[]>;
  private sweepTimer: NodeJS.Timeout;

  constructor(ip: string, whois: WhoisChecker, check: DeviceCheck, listeners: (port: number) => Promise<number[]> = listenerPids) {
    this.ip = ip;
    this.whois = whois;
    this.check = check;
    this.listeners = listeners;
    this.sweepTimer = setInterval(() => this.sweep(), 60_000);
    this.sweepTimer.unref();
  }

  ownPorts(): Set<number> {
    return new Set([...this.proxies.values()].map((p) => p.listenPort));
  }

  /** Returns the one-time URL for a target port, starting a proxy listener if needed. */
  /** `pids`: the listener pids ports.open just checked (terminal or forced). */
  async open(target: number, deviceId: string, dialHost: string, pids: number[]): Promise<string> {
    let p = this.proxies.get(target);
    if (p && p.dialHost !== dialHost) { this.closeProxy(target, p); p = undefined; }
    if (!p) p = await this.start(target, dialHost);
    const sorted = [...new Set(pids)].sort((a, b) => a - b);
    p.pids = sorted;
    p.targetCheck = null;
    p.broken = false;
    const token = crypto.randomBytes(24).toString("base64url");
    this.tokens.set(token, { target, exp: Date.now() + TOKEN_TTL_MS, deviceId });
    return `http://${this.ip}:${p.listenPort}/__pajama/auth?t=${token}`;
  }

  /** Drops every token, cookie and live connection that belongs to a revoked device. */
  revokeDevice(deviceId: string): void {
    for (const [t, r] of this.tokens) if (r.deviceId === deviceId) this.tokens.delete(t);
    for (const p of this.proxies.values()) {
      for (const [v, c] of p.cookies) if (c.deviceId === deviceId) p.cookies.delete(v);
      // Keep-alive, SSE and websockets do not re-check, so cut every socket this device authorized.
      for (const [s, o] of p.sockets) if (o.deviceId === deviceId) { s.destroy(); p.sockets.delete(s); }
    }
  }

  private start(target: number, dialHost: string): Promise<Proxy> {
    const cookieName = `${COOKIE_PREFIX}${target}`;
    const p: Proxy = {
      target, dialHost, listenPort: 0, server: null as unknown as http.Server, cookies: new Map(), sockets: new Map(),
      lastUsed: Date.now(), pids: [], targetCheck: null, broken: false,
    };

    /**
     * Before EVERY upstream dial (each proxied request, each websocket upgrade): the port must still be
     * served by exactly the pids checked at open. One lsof per second per proxy at most. The first
     * mismatch cuts every client socket of this proxy and refuses all dials until the port is reopened.
     */
    const sameTarget = async (current: net.Socket): Promise<boolean> => {
      if (p.broken) return false;
      const now = Date.now();
      if (!p.targetCheck || now - p.targetCheck.at >= TARGET_CHECK_MS) {
        const pinned = p.pids.join();
        p.targetCheck = { at: now, ok: this.listeners(target).then((l) => pinned !== "" && l.join() === pinned, () => false) };
      }
      const ok = await p.targetCheck.ok;
      if (!ok && !p.broken) {
        p.broken = true;
        log.warn("preview target changed, proxy closed until reopened", { target });
        for (const s of p.sockets.keys()) if (s !== current) s.destroy();
        p.sockets.clear();
      }
      return ok && !p.broken;
    };

    /** The cookie's deviceId if this request may pass (and its socket is then tracked), else null. */
    const authorized = (req: http.IncomingMessage, sock: net.Socket, peer: WhoIs): string | null => {
      const v = parseCookies(req.headers.cookie)[cookieName];
      const rec = v ? p.cookies.get(v) : undefined;
      if (!rec || rec.exp <= Date.now()) { if (v) p.cookies.delete(v); return null; }
      if (!this.check(rec.deviceId, peer)) return null;
      const prev = p.sockets.get(sock);
      if (prev && prev.deviceId !== rec.deviceId) { sock.destroy(); return null; } // one device per connection
      if (!prev) sock.once("close", () => p.sockets.delete(sock));
      p.sockets.set(sock, { deviceId: rec.deviceId, exp: rec.exp });
      return rec.deviceId;
    };

    const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
      p.lastUsed = Date.now();
      const peer = await this.whois.allowed(normalizeIp(req.socket.remoteAddress));
      if (!peer) { res.writeHead(403).end(); return; }
      const url = parseUrl(req.url);
      if (!url) { res.writeHead(400, { connection: "close" }).end(); return; }
      if (url.pathname === "/__pajama/auth") {
        const t = url.searchParams.get("t") ?? "";
        const rec = this.tokens.get(t);
        this.tokens.delete(t);
        if (!rec || rec.exp < Date.now() || rec.target !== target || !this.check(rec.deviceId, peer)) { res.writeHead(403).end("expired"); return; }
        const value = crypto.randomBytes(24).toString("base64url");
        p.cookies.set(value, { exp: Date.now() + COOKIE_TTL_S * 1000, deviceId: rec.deviceId });
        res.writeHead(302, {
          "set-cookie": `${cookieName}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${COOKIE_TTL_S}`,
          location: "/", "cache-control": "no-store",
        });
        res.end();
        return;
      }
      if (!authorized(req, req.socket, peer)) { res.writeHead(401, { "content-type": "text/plain" }).end("pajama: open this preview from the app"); return; }
      if (!(await sameTarget(req.socket))) {
        res.writeHead(502, { "content-type": "text/plain", connection: "close" }).end("pajama: a different process now listens on this port, reopen it from the app");
        res.once("finish", () => req.socket.destroy());
        return;
      }
      const chunked = String(req.headers["transfer-encoding"] ?? "").toLowerCase().includes("chunked");
      if (chunked && NO_CHUNK.has(String(req.method))) { res.writeHead(400, { connection: "close" }).end("chunked body not allowed"); return; }
      const headers = stripHopByHop(req.headers);
      headers.host = `localhost:${target}`;
      const cookie = stripPreviewCookies(req.headers.cookie);
      if (cookie) headers.cookie = cookie; else delete headers.cookie;
      // agent:false: a fresh upstream socket per request, nothing is ever pipelined onto a shared one.
      const up = http.request({ host: dialHost, port: target, method: req.method, path: req.url, headers, agent: false }, (ur) => {
        const rh = stripHopByHop(ur.headers);
        const sc = filterSetCookie(ur.headers["set-cookie"]);
        if (sc) rh["set-cookie"] = sc; else delete rh["set-cookie"];
        res.writeHead(ur.statusCode ?? 502, rh);
        ur.pipe(res);
      });
      up.on("error", () => { if (!res.headersSent) res.writeHead(502).end("upstream down"); else res.destroy(); });
      res.on("close", () => up.destroy());
      req.pipe(up);
    };
    // A malformed request must never take the bridge down (an unhandled rejection would).
    const server = http.createServer((req, res) => {
      handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(400, { connection: "close" }).end(); else res.destroy(); });
    });
    server.on("clientError", (_e, sock) => sock.destroy());

    const onUpgrade = async (req: http.IncomingMessage, sock: net.Socket, head: Buffer) => {
      p.lastUsed = Date.now();
      sock.on("error", () => {});
      const peer = await this.whois.allowed(normalizeIp(sock.remoteAddress));
      // A page of another site in the phone's browser could open this socket with the cookie
      // (SameSite=Lax does not cover WebSockets): only the proxy's own pages may.
      if (!sameOrigin(req.headers.origin, this.ip, p.listenPort)) { sock.destroy(); return; }
      const deviceId = peer && parseUrl(req.url) ? authorized(req, sock, peer) : null;
      if (!deviceId || !(await sameTarget(sock))) { sock.destroy(); return; }
      const up = net.connect(target, dialHost, () => {
        const hdrs = stripHopByHop(req.headers, true);
        hdrs.host = `localhost:${target}`;
        const cookie = stripPreviewCookies(req.headers.cookie);
        if (cookie) hdrs.cookie = cookie; else delete hdrs.cookie;
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
        for (const [k, v] of Object.entries(hdrs)) {
          for (const vv of Array.isArray(v) ? v : [v]) {
            const s = String(vv);
            if (s !== "" && !/[\r\n]/.test(s)) raw += `${k}: ${s}\r\n`;
          }
        }
        up.write(raw + "\r\n");
        if (head?.length) up.write(head);
        sock.pipe(up).pipe(sock);
      });
      up.on("error", () => sock.destroy());
      sock.on("close", () => up.destroy());
    };
    server.on("upgrade", (req, sock: net.Socket, head) => { onUpgrade(req, sock, head).catch(() => sock.destroy()); });

    p.server = server;
    return new Promise((resolve, reject) => {
      const tryListen = (port: number) => {
        server.once("error", (e: NodeJS.ErrnoException) => {
          if (e.code === "EADDRINUSE" && port !== 0) return tryListen(0);
          reject(e);
        });
        server.listen(port, this.ip, () => {
          p.listenPort = (server.address() as net.AddressInfo).port;
          this.proxies.set(target, p);
          log.info("preview proxy up", { target, listen: p.listenPort });
          resolve(p);
        });
      };
      tryListen(target);
    });
  }

  private closeProxy(target: number, p: Proxy): void {
    p.server.close();
    p.server.closeAllConnections();
    for (const s of p.sockets.keys()) s.destroy();
    p.sockets.clear();
    p.cookies.clear();
    this.proxies.delete(target);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [t, r] of this.tokens) if (r.exp < now) this.tokens.delete(t);
    for (const [target, p] of this.proxies) {
      for (const [v, c] of p.cookies) if (c.exp <= now) p.cookies.delete(v);
      // A stream opened just before its cookie expired dies with the cookie.
      for (const [sk, o] of p.sockets) if (o.exp <= now) { sk.destroy(); p.sockets.delete(sk); }
      if (now - p.lastUsed > IDLE_CLOSE_MS) this.closeProxy(target, p);
    }
  }

  stop(): void {
    clearInterval(this.sweepTimer);
    for (const [target, p] of this.proxies) this.closeProxy(target, p);
  }
}

export function parseCookies(h: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(h ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
