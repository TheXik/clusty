import type { RoomDO } from "./room.ts";

export interface Env {
  ROOMS: DurableObjectNamespace<RoomDO>;
  /** Service binding to the push worker. Missing = push off (E_PUSH_OFF). */
  PUSH?: Fetcher;
  /** Per-IP connect limiter (limiter.ts). Missing = no per-IP limit. */
  LIMITER?: DurableObjectNamespace<import("./limiter.ts").ConnectLimiter>;
  /** Quotas, all optional strings (wrangler vars). Defaults in limits(). */
  FRAMES_PER_SEC?: string;
  FRAMES_BURST?: string;
  BYTES_PER_DAY?: string;
  IDLE_DAYS?: string;
  PUSH_PER_MIN?: string;
  PUSH_PER_DAY?: string;
}

export interface Limits {
  framesPerSec: number;
  framesBurst: number;
  bytesPerDay: number;
  idleMs: number;
  pushPerMin: number;
  pushPerDay: number;
  /** Fixed, not configurable. */
  maxPhoneVerifiers: number;
  maxPhoneSockets: number;
  maxPending: number;
  admitTimeoutMs: number;
  maxPairTtlS: number;
}

function num(v: string | undefined, d: number): number {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) && n > 0 ? n : d;
}

export function limits(env: Env): Limits {
  return {
    framesPerSec: num(env.FRAMES_PER_SEC, 100),
    framesBurst: num(env.FRAMES_BURST, 300),
    bytesPerDay: num(env.BYTES_PER_DAY, 1024 * 1024 * 1024),
    idleMs: num(env.IDLE_DAYS, 30) * 86_400_000,
    pushPerMin: num(env.PUSH_PER_MIN, 6),
    pushPerDay: num(env.PUSH_PER_DAY, 300),
    maxPhoneVerifiers: 4,
    maxPhoneSockets: 8,
    maxPending: 8,
    admitTimeoutMs: 10_000,
    maxPairTtlS: 600,
  };
}
