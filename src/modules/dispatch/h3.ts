import {
  cellToBoundary,
  cellToLatLng,
  gridDisk,
  gridRing,
  isValidCell,
  latLngToCell,
} from "h3-js";
import type { Redis } from "ioredis";
import type { LatLng } from "../tracking/eta.js";
import { PRESENCE_TTL_SEC } from "../riders/presence.js";

/**
 * H3 hexagonal spatial brain.
 *
 * Every rider ping and every order is indexed into an H3 cell (resolution 8
 * by default: hexagons ~460 m across). Surge is a live O(1) ratio of demand
 * (orders in the cell + its ring-1 neighbours, last 5 minutes) over supply
 * (online riders in the same ring), clamped to [1, 2.5] and cached 30 s.
 * Dispatch expands outward by H3 rings instead of one fixed radius circle.
 *
 * Redis keys:
 *   h3:cell:<cell>:riders   ZSET riderId -> last ping ms (supply)
 *   h3:cell:<cell>:demand   ZSET orderId -> created ms (demand)
 *   h3:cell:<cell>:surge    cached multiplier (EX 30)
 *   rider:h3:<riderId>      the rider's current cell
 */

/** Default H3 resolution: 8 (~460 m hexagons). */
export const DEFAULT_H3_RESOLUTION = 8;
/** Lowest multiplier: an oversupplied cell never gets cheaper than base fare. */
export const H3_SURGE_MIN = 1;
/** Highest multiplier, so one busy cell cannot price an order arbitrarily. */
export const H3_SURGE_MAX = 2.5;
/** Demand window in seconds: orders created in the last 5 minutes. */
export const H3_SURGE_WINDOW_SEC = 300;
/** How long a computed multiplier is cached in Redis. */
export const H3_SURGE_CACHE_TTL_SEC = 30;
/** Default alpha in `1 + alpha * demand / max(supply, 1)`. */
export const H3_SURGE_ALPHA = 0.5;
/** Approximate centre-to-centre distance between adjacent res-8 cells (km). */
export const H3_RING_RADIUS_KM_RES8 = 0.8;

/** The H3 cell containing a point at the given resolution. */
export function h3CellFor(point: LatLng, resolution: number = DEFAULT_H3_RESOLUTION): string {
  return latLngToCell(point.lat, point.lng, resolution);
}

/** The centre point of a cell. */
export function h3Center(cell: string): LatLng {
  const [lat, lng] = cellToLatLng(cell);
  return { lat, lng };
}

/** Cells at exactly ring `k` around `cell` (k >= 1). */
export function h3Ring(cell: string, k: number): string[] {
  return gridRing(cell, k);
}

/** Cells within `k` rings of `cell` (includes the origin). */
export function h3Disk(cell: string, k: number): string[] {
  return gridDisk(cell, k);
}

/** The six corner points of a cell's hexagon, for the /ops map overlay. */
export function h3Boundary(cell: string): LatLng[] {
  return cellToBoundary(cell).map(([lat, lng]) => ({ lat, lng }));
}

/** Whether a string is a valid H3 cell index. */
export function isH3Cell(value: string): boolean {
  return isValidCell(value);
}

/** Approximate ring radius in km for a resolution (res 8 -> 0.8 km). */
export function h3RingRadiusKm(resolution: number = DEFAULT_H3_RESOLUTION): number {
  return H3_RING_RADIUS_KM_RES8 * 2 ** (DEFAULT_H3_RESOLUTION - resolution);
}

/** ZSET of online riders in this cell, scored by last ping ms. */
export function h3RidersKey(cell: string): string {
  return `h3:cell:${cell}:riders`;
}

/** ZSET of orders created in this cell, scored by creation ms. */
export function h3DemandKey(cell: string): string {
  return `h3:cell:${cell}:demand`;
}

/** Cached surge multiplier for this cell. */
export function h3SurgeCacheKey(cell: string): string {
  return `h3:cell:${cell}:surge`;
}

/** The rider's current H3 cell. */
export function riderH3Key(riderId: string): string {
  return `rider:h3:${riderId}`;
}

/**
 * Queue one rider ping as supply in its H3 cell on an existing pipeline.
 *
 * Trims entries older than the presence window so offline riders never count.
 */
export function queueH3Supply(
  pipeline: ReturnType<Redis["pipeline"]>,
  cell: string,
  riderId: string,
  now: Date,
  ttlSec: number = PRESENCE_TTL_SEC,
): void {
  const key = h3RidersKey(cell);
  const at = now.getTime();
  pipeline
    .zadd(key, at, riderId)
    .zremrangebyscore(key, "-inf", at - ttlSec * 1000)
    .expire(key, ttlSec * 2);
}

/**
 * Record one created order as demand in its H3 cell (5 minute window).
 * The order id is the member, so a retried write cannot double count.
 */
export async function recordH3Demand(
  redis: Redis,
  cell: string,
  orderId: string,
  now: Date,
): Promise<void> {
  const key = h3DemandKey(cell);
  const at = now.getTime();
  const results = await redis
    .pipeline()
    .zadd(key, at, orderId)
    .zremrangebyscore(key, "-inf", at - H3_SURGE_WINDOW_SEC * 1000)
    .expire(key, H3_SURGE_WINDOW_SEC + 60)
    .exec();
  if (results) {
    for (const [error] of results) {
      if (error) throw error;
    }
  }
}

/** Clamp a raw multiplier to the contractual [1, 2.5] range. */
export function clampH3Surge(value: number): number {
  if (!Number.isFinite(value)) return H3_SURGE_MIN;
  return Math.min(H3_SURGE_MAX, Math.max(H3_SURGE_MIN, value));
}

/** `clamp(1 + alpha * demand / max(supply, 1), 1, 2.5)`. */
export function h3SurgeFormula(
  demand: number,
  supply: number,
  alpha: number = H3_SURGE_ALPHA,
): number {
  return clampH3Surge(1 + alpha * (demand / Math.max(supply, 1)));
}

/** Live demand/supply/surge for a cell and its ring-1 neighbours. */
export type H3RingStats = {
  cell: string;
  cells: string[];
  demand: number;
  supply: number;
  surge: number;
};

/**
 * Read the ring-1 demand and supply counters for a cell in one pipeline.
 * Counters are trimmed on write; the score ranges here make an idle cell
 * honest without needing a sweeper.
 */
export async function h3RingStats(
  redis: Redis,
  cell: string,
  now: Date,
  alpha: number = H3_SURGE_ALPHA,
): Promise<H3RingStats> {
  const cells = gridDisk(cell, 1);
  const at = now.getTime();
  const demandFloor = at - H3_SURGE_WINDOW_SEC * 1000;
  const supplyFloor = at - PRESENCE_TTL_SEC * 1000;
  const pipeline = redis.pipeline();
  for (const c of cells) {
    pipeline.zcount(h3DemandKey(c), demandFloor, "+inf");
    pipeline.zcount(h3RidersKey(c), supplyFloor, "+inf");
  }
  const results = await pipeline.exec();
  let demand = 0;
  let supply = 0;
  if (results) {
    for (let index = 0; index < cells.length; index += 1) {
      const d = results[index * 2];
      const s = results[index * 2 + 1];
      if (d && d[0] === null) demand += Number(d[1] ?? 0);
      if (s && s[0] === null) supply += Number(s[1] ?? 0);
    }
  }
  return { cell, cells, demand, supply, surge: h3SurgeFormula(demand, supply, alpha) };
}

/**
 * Current H3 surge for a cell: ring-1 demand over ring-1 supply, clamped to
 * [1, 2.5], cached 30 s. One computation per cell per 30 s.
 */
export async function computeH3Surge(
  redis: Redis,
  cell: string,
  now: Date,
  alpha: number = H3_SURGE_ALPHA,
): Promise<number> {
  const cacheKey = h3SurgeCacheKey(cell);
  const cached = await redis.get(cacheKey);
  if (cached !== null) {
    const value = Number(cached);
    if (Number.isFinite(value)) return clampH3Surge(value);
  }
  const stats = await h3RingStats(redis, cell, now, alpha);
  await redis.set(cacheKey, String(stats.surge), "EX", H3_SURGE_CACHE_TTL_SEC);
  return stats.surge;
}

/**
 * Rider ids with a fresh ping in any of `cells`, in one pipeline.
 * Entries older than the presence window are ignored.
 */
export async function h3RidersInCells(
  redis: Redis,
  cells: string[],
  now: Date,
  ttlSec: number = PRESENCE_TTL_SEC,
): Promise<string[]> {
  if (cells.length === 0) return [];
  const floor = now.getTime() - ttlSec * 1000;
  const pipeline = redis.pipeline();
  for (const cell of cells) pipeline.zrangebyscore(h3RidersKey(cell), floor, "+inf");
  const results = await pipeline.exec();
  const ids = new Set<string>();
  if (results) {
    for (const [error, value] of results) {
      if (error === null && Array.isArray(value)) {
        for (const id of value) ids.add(String(id));
      }
    }
  }
  return [...ids];
}
