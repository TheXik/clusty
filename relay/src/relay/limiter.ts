// Per-network limiter: one Durable Object per client network. It counts new connections per minute in
// memory, and keeps a small daily budget in storage. Every Cloudflare quota is shared by the whole
// account, so without the budget one network could use it up and stop the relay for everyone.
// Storage holds four numbers, never the address, and is deleted after the day.
import { DurableObject } from "cloudflare:workers";
import { limits, type Env } from "./env.ts";

// High enough for many real users behind one shared address (office NAT, mobile carrier NAT) reconnecting,
// low enough that one machine cannot fill the relay with rooms.
export const CONNECTS_PER_MINUTE = 60;
/** Connects are written to storage in steps, so counting them costs few rows. */
const CONNECT_STEP = 20;

/** Limiter key: IPv4 as is, IPv6 by its /48 (one customer can own a whole /48, so a /64 is no limit). */
export function limiterKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head] = ip.split("%");
  const parts = head.split("::");
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length > 1 && parts[1] ? parts[1].split(":") : [];
  const full = parts.length > 1 ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] : left;
  return full.slice(0, 3).map((h) => (h || "0").toLowerCase().replace(/^0+(?=.)/, "")).join(":") + "::/48";
}

interface Used { day: number; connects: number; frames: number; rows: number }

export class ConnectLimiter extends DurableObject<Env> {
  private hits: number[] = [];
  private used: Used | undefined;

  /** Today's use, loaded once per wake. A new day starts at zero. */
  private today(now: number): Used {
    const day = Math.floor(now / 86_400_000);
    this.used ??= this.ctx.storage.kv.get<Used>("used");
    if (this.used?.day !== day) this.used = { day, connects: 0, frames: 0, rows: 0 };
    return this.used;
  }

  private async save(u: Used): Promise<void> {
    this.ctx.storage.kv.put("used", u);
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm((u.day + 1) * 86_400_000);
  }

  /**
   * Records one connect attempt. 0 = go ahead, else the milliseconds until this network may try again:
   * it made CONNECTS_PER_MINUTE attempts in the last 60 s, or used up its connects or frames for the day.
   */
  async hit(now = Date.now()): Promise<number> {
    this.hits = this.hits.filter((t) => now - t < 60_000);
    const u = this.today(now);
    const lim = limits(this.env);
    if (u.connects >= lim.netConnectsPerDay || u.frames >= lim.netFramesPerDay) return (u.day + 1) * 86_400_000 - now;
    if (this.hits.length >= CONNECTS_PER_MINUTE) return this.hits[0] + 60_000 - now;
    this.hits.push(now);
    if (++u.connects % CONNECT_STEP === 0) await this.save(u);
    return 0;
  }

  /** Takes `n` frames or storage rows from today's budget. False when they do not fit (rows are then not taken). */
  async spend(kind: "frames" | "rows", n: number, now = Date.now()): Promise<boolean> {
    const u = this.today(now);
    const lim = limits(this.env);
    const max = kind === "frames" ? lim.netFramesPerDay : lim.netRowsPerDay;
    if (u[kind] >= max || (kind === "rows" && u.rows + n > max)) return false;
    u[kind] += n; // frames were already forwarded, so they always count
    await this.save(u);
    return true;
  }

  async alarm(): Promise<void> {
    if (this.today(Date.now()).connects + this.used!.frames + this.used!.rows === 0) await this.ctx.storage.deleteAll();
    else await this.save(this.used!);
  }
}
