// Exact per-IP connect limiter: one Durable Object per client IP, counting new connections in memory.
// Cloudflare's zone rate limiting cannot count WebSocket upgrades and the Workers rate limit binding is
// approximate, so this is the limit that holds. Memory only: no storage writes, an evicted object simply
// starts counting again.
import { DurableObject } from "cloudflare:workers";

export const CONNECTS_PER_MINUTE = 20;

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
