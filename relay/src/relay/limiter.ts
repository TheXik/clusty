// Exact per-IP connect limiter: one Durable Object per client IP, counting new connections in memory.
// Cloudflare's zone rate limiting cannot count WebSocket upgrades and the Workers rate limit binding is
// approximate, so this is the limit that holds. Memory only: no storage writes, an evicted object simply
// starts counting again.
import { DurableObject } from "cloudflare:workers";

// High enough for many real users behind one shared address (office NAT, mobile carrier NAT) reconnecting,
// low enough that one machine cannot fill the relay with rooms.
export const CONNECTS_PER_MINUTE = 60;

/** Limiter key: IPv4 as is, IPv6 by its /64 (one host usually owns a whole /64, so per address is no limit). */
export function limiterKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head] = ip.split("%");
  const parts = head.split("::");
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const full = parts.length > 1 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return full.slice(0, 4).map((h) => (h || "0").toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/64";
}

export class ConnectLimiter extends DurableObject {
  private hits: number[] = [];

  /** Records one connect attempt. False once this IP made CONNECTS_PER_MINUTE attempts in the last 60 s. */
  async hit(now = Date.now()): Promise<boolean> {
    this.hits = this.hits.filter((t) => now - t < 60_000);
    if (this.hits.length >= CONNECTS_PER_MINUTE) return false;
    this.hits.push(now);
    return true;
  }
}
