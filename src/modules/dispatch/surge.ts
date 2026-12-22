import type { Redis } from "ioredis";
import type { LatLng } from "../tracking/eta.js";
import { PRESENCE_TTL_SEC } from "../riders/presence.js";

/**
 * Surge multipliers for dispatch.
 *
 * A cell is a deterministic ~1 km grid square: coordinates rounded to two
 * decimal places. 0.01 degrees of latitude is ~1.11 km; longitude shrinks by
 * cos(latitude), so a cell is ~1.1 km north-south and narrower east-west away
 * from the equator. No geohash dependency is needed for that.
 *
 * Demand is a sorted set of order timestamps per cell (member = order id),
 * written when an order is created; its score is the creation time, so the
 * last 5 minutes are a score range. Supply is a sorted set of rider ids per
 * cell scored by last ping time, written on every location ping and trimmed
 * to the presence window. Surge is demand / supply, clamped to [1, 2.5] and
 * cached for 30 seconds.
 */

/** Lowest multiplier: an oversupplied cell never gets cheaper than base fare. */
export const SURGE_MIN = 1;
/** Highest multiplier, so one busy cell cannot price an order arbitrarily. */
export const SURGE_MAX = 2.5;
/** Demand window in seconds: orders created in the last 5 minutes. */
export const SURGE_WINDOW_SEC = 300;
/** How long a computed multiplier is cached in Redis. */
export const SURGE_CACHE_TTL_SEC = 30;
/** Decimal places of the grid cell key (~1 km cells). */
export const CELL_DECIMALS = 2;

/** What computing a multiplier needs: Redis for the counters and the cache. */
export type SurgeDeps = { redis: Redis };

const CELL_FACTOR = 10 ** CELL_DECIMALS;

/** Round one coordinate to its cell edge; `+ 0` normalizes `-0` to `0`. */
function roundToCell(value: number): number {
  return Math.round(value * CELL_FACTOR) / CELL_FACTOR + 0;
}

/** The grid cell a point belongs to (its lower-left corner, to 2 dp). */
export function cellFor(point: LatLng): LatLng {
  return { lat: roundToCell(point.lat), lng: roundToCell(point.lng) };
}

/** Stable cell key, e.g. `12.97:77.59`; the prefix distinguishes the uses. */
export function cellKey(point: LatLng): string {
  const cell = cellFor(point);
  return `${cell.lat.toFixed(CELL_DECIMALS)}:${cell.lng.toFixed(CELL_DECIMALS)}`;
}

/** Sorted set of order timestamps waiting in this cell. */
export function surgeDemandKey(point: LatLng): string {
  return `surge:demand:${cellKey(point)}`;
}

/** Sorted set of online rider ids in this cell, scored by last ping. */
export function surgeSupplyKey(point: LatLng): string {
  return `surge:supply:${cellKey(point)}`;
}

/** Cached multiplier for this cell. */
export function surgeCacheKey(point: LatLng): string {
  return `surge:cache:${cellKey(point)}`;
}

/**
 * Record one created order as demand in its cell.
 *
 * The order id is the member, so a retried write cannot double count, and the
 * entry falls out of the 5-minute window by score. The key outlives one window
 * so a quiet cell keeps its counters until the last order ages out.
 */
export async function recordOrderDemand(
  redis: Redis,
  point: LatLng,
  orderId: string,
  now: Date,
): Promise<void> {
  const key = surgeDemandKey(point);
  const at = now.getTime();
  const results = await redis
    .pipeline()
    .zadd(key, at, orderId)
    .zremrangebyscore(key, "-inf", at - SURGE_WINDOW_SEC * 1000)
    .expire(key, SURGE_WINDOW_SEC + 60)
    .exec();
  if (results) {
    for (const [error] of results) {
      if (error) throw error;
    }
  }
}

/**
 * Queue one rider ping as supply in its cell on an existing pipeline.
 *
 * Trimming here keeps the set small: entries older than the presence window
 * are offline riders and must not count. The caller owns the pipeline, so a
 * ping stays one round trip.
 */
export function queueRiderSupply(
  pipeline: ReturnType<Redis["pipeline"]>,
  point: LatLng,
  riderId: string,
  now: Date,
): void {
  const key = surgeSupplyKey(point);
  const at = now.getTime();
  pipeline
    .zadd(key, at, riderId)
    .zremrangebyscore(key, "-inf", at - PRESENCE_TTL_SEC * 1000)
    // Outlive the window by one presence period: a cell nobody pings in any
    // more can forget its last entries instead of keeping them forever.
    .expire(key, PRESENCE_TTL_SEC * 2);
}

/** Clamp a raw ratio to the contractual multiplier range. */
export function clampSurge(value: number): number {
  if (!Number.isFinite(value)) return SURGE_MIN;
  return Math.min(SURGE_MAX, Math.max(SURGE_MIN, value));
}

/**
 * Current multiplier for a cell: demand (orders in the last 5 minutes) over
 * supply (riders online in the cell), clamped to [1, 2.5], cached 30 s.
 *
 * With no supply the ratio is undefined: demand means everything is scarce
 * (the maximum), no demand means the base multiplier.
 */
export async function computeSurge(
  deps: SurgeDeps,
  cell: LatLng,
  now: Date,
): Promise<number> {
  const cacheKey = surgeCacheKey(cell);
  const cached = await deps.redis.get(cacheKey);
  if (cached !== null) {
    const value = Number(cached);
    if (Number.isFinite(value)) return clampSurge(value);
  }

  const at = now.getTime();
  const demandKey = surgeDemandKey(cell);
  const supplyKey = surgeSupplyKey(cell);
  // Both sets are trimmed on write, but a cell can sit idle for a while;
  // drop everything outside the windows before counting.
  await deps.redis.zremrangebyscore(demandKey, "-inf", at - SURGE_WINDOW_SEC * 1000);
  await deps.redis.zremrangebyscore(supplyKey, "-inf", at - PRESENCE_TTL_SEC * 1000);
  const [demand, supply] = await Promise.all([
    deps.redis.zcard(demandKey),
    deps.redis.zcard(supplyKey),
  ]);

  const surge = clampSurge(supply > 0 ? demand / supply : demand > 0 ? SURGE_MAX : SURGE_MIN);
  await deps.redis.set(cacheKey, String(surge), "EX", SURGE_CACHE_TTL_SEC);
  return surge;
}

/**
 * Effective distance of a candidate: `distanceMeters / surge`, lower is
 * better. A rider in a higher-surge cell is scarcer there, so its distance
 * counts less; a surge at or below zero is treated as the base multiplier
 * rather than inflating the distance.
 */
export function rankCandidate(distanceMeters: number, surge: number): number {
  const multiplier = Number.isFinite(surge) && surge > 0 ? surge : SURGE_MIN;
  return distanceMeters / multiplier;
}

/** Anything with the two facts ranking needs. */
export type RankableCandidate = { distanceMeters: number; surge: number };

/**
 * Sort candidates by effective distance, best first.
 *
 * `Array.prototype.sort` is stable (ECMA 2019), so equal ranks keep their
 * input order - the GEO index's nearest-first order - and the same input
 * always produces the same output.
 */
export function rankCandidates<T extends RankableCandidate>(candidates: readonly T[]): T[] {
  return [...candidates].sort(
    (a, b) => rankCandidate(a.distanceMeters, a.surge) - rankCandidate(b.distanceMeters, b.surge),
  );
}
