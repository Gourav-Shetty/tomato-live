import type { Redis } from "ioredis";
import {
  AVG_SPEED_MPS,
  BATCH_STOP_PENALTY_SEC,
  estimateEtaBreakdown,
  HANDOFF_BUFFER_SEC,
  haversineMeters,
  PREP_BUFFER_SEC,
  type EtaBreakdown,
  type EtaInput,
  type LatLng,
} from "./eta.js";

/**
 * Optional OSRM road-network ETA provider.
 *
 * When `OSRM_URL` is configured, the first-mile (rider -> restaurant) and
 * last-mile (restaurant/rider -> customer) travel legs are replaced by real
 * road durations from OSRM; every other leg keeps the pure model. Results are
 * cached in Redis (`ETA_CACHE_TTL_SEC`) and concurrent identical lookups share
 * one in-flight fetch. Any failure (timeout, non-2xx, non-Ok, empty routes)
 * returns `null` and the caller falls back to haversine - the ETA never fails
 * because a routing server is slow.
 */

/** OSRM settings; `url` empty disables the provider. */
export type OsrmConfig = {
  url: string;
  timeoutMs: number;
  cacheTtlSec: number;
};

/** Disabled OSRM config (straight-line haversine only). */
export const OSRM_DISABLED: OsrmConfig = { url: "", timeoutMs: 1500, cacheTtlSec: 60 };

/** Build the OSRM config from the app configuration. */
export function osrmConfigFrom(config: {
  osrmUrl: string;
  osrmTimeoutMs: number;
  etaCacheTtlSec: number;
}): OsrmConfig {
  return { url: config.osrmUrl, timeoutMs: config.osrmTimeoutMs, cacheTtlSec: config.etaCacheTtlSec };
}

/** In-flight fetches keyed by cache key so concurrent callers share one request. */
const inflight = new Map<string, Promise<number | null>>();

/** Cache key for one origin -> destination lookup. */
export function osrmCacheKey(profile: string, from: LatLng, to: LatLng): string {
  return `eta:osrm:${profile}:${from.lat.toFixed(4)},${from.lng.toFixed(4)}:${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
}

/**
 * Fetch one road duration (seconds) from OSRM.
 *
 * `GET {baseUrl}/route/v1/{profile}/{from.lng},{from.lat};{to.lng},{to.lat}?overview=false`
 * - OSRM takes longitude before latitude. Returns `null` on any failure.
 */
export async function fetchOsrmDuration(
  profile: string,
  from: LatLng,
  to: LatLng,
  timeoutMs: number,
  baseUrl: string,
): Promise<number | null> {
  if (baseUrl === "") return null;
  const url = `${baseUrl.replace(/\/+$/, "")}/route/v1/${profile}/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      code?: unknown;
      routes?: Array<{ duration?: unknown }>;
    };
    if (body.code !== "Ok" || !Array.isArray(body.routes) || body.routes.length === 0) return null;
    const duration = body.routes[0]?.duration;
    return typeof duration === "number" && Number.isFinite(duration) ? duration : null;
  } catch {
    return null;
  }
}

/**
 * Cached road duration: Redis cache first, then one shared in-flight fetch.
 * Returns `null` when OSRM is disabled or the lookup fails.
 */
export async function getRoadDuration(
  redis: Redis | undefined,
  profile: string,
  from: LatLng,
  to: LatLng,
  config: OsrmConfig,
): Promise<number | null> {
  if (config.url === "") return null;
  const key = osrmCacheKey(profile, from, to);
  if (redis) {
    try {
      const cached = await redis.get(key);
      if (cached !== null) {
        const value = Number(cached);
        if (Number.isFinite(value)) return value;
      }
    } catch {
      // Cache is best effort; fall through to the fetch.
    }
  }
  const existing = inflight.get(key);
  if (existing !== undefined) return existing;

  const pending = (async (): Promise<number | null> => {
    const duration = await fetchOsrmDuration(profile, from, to, config.timeoutMs, config.url);
    if (duration !== null && redis) {
      try {
        await redis.set(key, String(duration), "EX", config.cacheTtlSec);
      } catch {
        // A cache write failure never fails the ETA.
      }
    }
    return duration;
  })().finally(() => inflight.delete(key));
  inflight.set(key, pending);
  return pending;
}

/** What the OSRM-aware estimate needs: Redis for the cache and the OSRM config. */
export type EtaOsrmDeps = { redis?: Redis; osrm: OsrmConfig };

/**
 * Decomposed ETA with OSRM road durations for the travel legs when configured.
 *
 * The FM leg (rider -> restaurant) and the LM travel leg (restaurant -> customer
 * before pickup, rider -> customer after pickup) use OSRM; the prep/handoff
 * buffers and batch penalties are unchanged. Falls back to haversine per leg.
 */
export async function estimateEtaWithOsrm(
  deps: EtaOsrmDeps,
  input: EtaInput,
): Promise<{ eta_seconds: number | null; breakdown: EtaBreakdown }> {
  const base = estimateEtaBreakdown(input);
  if (deps.osrm.url === "" || base.total_seconds === null) {
    return { eta_seconds: base.total_seconds, breakdown: base };
  }
  const { order, rider, restaurant, customer, batchStops = 0 } = input;
  if (rider === null) return { eta_seconds: base.total_seconds, breakdown: base };

  const pickedUp = order.status === "PICKED_UP";
  const stops = Math.max(0, Math.trunc(batchStops));
  let source: "osrm" | "haversine" = "haversine";

  let fm = pickedUp ? 0 : haversineMeters(rider, restaurant) / AVG_SPEED_MPS;
  let lmTravel = pickedUp
    ? haversineMeters(rider, customer) / AVG_SPEED_MPS
    : haversineMeters(restaurant, customer) / AVG_SPEED_MPS;

  if (!pickedUp) {
    const fmRoad = await getRoadDuration(deps.redis, "driving", rider, restaurant, deps.osrm);
    if (fmRoad !== null) {
      fm = fmRoad;
      source = "osrm";
    }
    const lmRoad = await getRoadDuration(deps.redis, "driving", restaurant, customer, deps.osrm);
    if (lmRoad !== null) {
      lmTravel = lmRoad;
      source = "osrm";
    }
  } else {
    const lmRoad = await getRoadDuration(deps.redis, "driving", rider, customer, deps.osrm);
    if (lmRoad !== null) {
      lmTravel = lmRoad;
      source = "osrm";
    }
  }

  const o2a = 0;
  const wt = pickedUp ? 0 : Math.max(0, PREP_BUFFER_SEC - (o2a + fm));
  const lm = lmTravel + HANDOFF_BUFFER_SEC + stops * BATCH_STOP_PENALTY_SEC;
  const total = pickedUp ? lm : Math.max(o2a + fm, PREP_BUFFER_SEC) + lm;
  const breakdown: EtaBreakdown = {
    o2a_seconds: Math.round(o2a),
    fm_seconds: Math.round(fm),
    wt_seconds: Math.round(wt),
    lm_seconds: Math.round(lm),
    total_seconds: Math.round(total),
    source,
  };
  return { eta_seconds: breakdown.total_seconds, breakdown };
}
