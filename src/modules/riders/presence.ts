import type { Redis } from "ioredis";

/** GEO index of the latest rider positions (members are `riders.id`). */
export const RIDERS_GEO_KEY = "riders:geo";
/** ZSET of the last ping time per rider, used to prune stale riders. */
export const RIDERS_LAST_PING_KEY = "riders:last_ping";
/** The presence TTL in seconds, exported for tests and callers. */
export const PRESENCE_TTL_SEC = 60;

/** Redis GEO indexes latitudes only within the Web-Mercator limit. */
export const GEO_MAX_LAT = 85.05112878;

/** Presence key for one rider; its TTL is the rider's online window. */
export function onlineKey(riderId: string): string {
  return `riders:online:${riderId}`;
}

/** Recent position samples for one rider (newest first, capped at 60). */
export function riderTrackKey(riderId: string): string {
  return `rider:track:${riderId}`;
}

/** How many recent position samples are kept per rider. */
export const RIDER_TRACK_SAMPLES = 60;

/**
 * Whether the rider pinged within the presence window. Presence lives in Redis
 * with a TTL, so an expired key means offline even if the rider is still in the
 * GEO index.
 */
export async function isOnline(redis: Redis, riderId: string): Promise<boolean> {
  return (await redis.exists(onlineKey(riderId))) === 1;
}
