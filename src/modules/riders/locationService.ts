import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { AppError } from "../../errors.js";
import {
  DEFAULT_H3_RESOLUTION,
  h3CellFor,
  h3RidersKey,
  queueH3Supply,
  riderH3Key,
} from "../dispatch/h3.js";
import { queueRiderSupply } from "../dispatch/surge.js";
import type { OrderRow } from "../orders/serializer.js";
import type { LatLng } from "../tracking/eta.js";
import { estimateEtaWithOsrm, OSRM_DISABLED, type OsrmConfig } from "../tracking/osrm.js";
import { publishOrderEvent } from "../tracking/pubsub.js";
import {
  GEO_MAX_LAT,
  onlineKey,
  PRESENCE_TTL_SEC,
  RIDER_TRACK_SAMPLES,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
  riderTrackKey,
} from "./presence.js";

/** Accepted body spellings of a location ping. */
export type LocationBody = {
  lat?: number;
  lng?: number;
  latitude?: number;
  longitude?: number;
};

/**
 * Normalize `{lat,lng}` / `{latitude,longitude}` and enforce the coordinate
 * ranges. Anything outside the planet is a 400 VALIDATION_ERROR.
 */
export function parseCoordinates(body: LocationBody): { lat: number; lng: number } {
  const lat = body.lat ?? body.latitude;
  const lng = body.lng ?? body.longitude;
  if (
    typeof lat !== "number" ||
    !Number.isFinite(lat) ||
    lat < -90 ||
    lat > 90 ||
    typeof lng !== "number" ||
    !Number.isFinite(lng) ||
    lng < -180 ||
    lng > 180
  ) {
    throw new AppError(
      "VALIDATION_ERROR",
      400,
      "lat must be within [-90, 90] and lng within [-180, 180]",
    );
  }
  return { lat, lng };
}

/**
 * Record one rider ping in a single pipeline: its GEO position, a presence key
 * with the presence TTL, its last-ping score, and its H3 cell membership
 * (moving it out of the previous cell when it crossed a hex boundary). One
 * round trip on the hot path after the previous-cell lookup. `ttlSec` comes
 * from `PRESENCE_TTL_SEC`; 60 s is the default.
 */
export async function recordPing(
  redis: Redis,
  riderId: string,
  lat: number,
  lng: number,
  now: Date,
  ttlSec: number = PRESENCE_TTL_SEC,
  h3Resolution: number = DEFAULT_H3_RESOLUTION,
): Promise<void> {
  const at = now.getTime();
  // Redis GEO only indexes latitudes within the Web-Mercator limit; a ping at
  // the poles is still a valid ping, so clamp just the index value.
  const geoLat = Math.max(-GEO_MAX_LAT, Math.min(GEO_MAX_LAT, lat));
  const cell = h3CellFor({ lat, lng }, h3Resolution);
  const previousCell = await redis.get(riderH3Key(riderId));

  const pipeline = redis
    .pipeline()
    // GEOADD takes longitude before latitude.
    .geoadd(RIDERS_GEO_KEY, lng, geoLat, riderId)
    .set(onlineKey(riderId), String(at), "EX", ttlSec)
    .zadd(RIDERS_LAST_PING_KEY, at, riderId)
    .set(riderH3Key(riderId), cell)
    // Recent position history for telemetry (stalled-rider detection).
    .lpush(riderTrackKey(riderId), JSON.stringify({ lat, lng, at }))
    .ltrim(riderTrackKey(riderId), 0, RIDER_TRACK_SAMPLES - 1)
    .expire(riderTrackKey(riderId), 600);
  if (previousCell !== null && previousCell !== cell) {
    pipeline.zrem(h3RidersKey(previousCell), riderId);
  }
  // The ping is also the surge supply signal for the rider's grid cell and its
  // H3 hexagon (the spatial brain dispatch expands rings over).
  queueRiderSupply(pipeline, { lat, lng }, riderId, now);
  queueH3Supply(pipeline, cell, riderId, now, ttlSec);
  const results = await pipeline.exec();

  if (results) {
    for (const [error] of results) {
      if (error) throw error;
    }
  }
}

/** Minimum seconds between live tracking publishes for one order. */
export const ETA_THROTTLE_SEC = 5;

/** Redis key claiming one order's throttle window. */
export function etaThrottleKey(orderId: string): string {
  return `tracking:eta:${orderId}`;
}

/** What live tracking needs: Postgres for the orders, Redis to publish. */
export type LiveTrackingDeps = {
  db: Pool;
  redis: Redis;
  /** Optional OSRM road-network ETA; disabled (haversine) when omitted. */
  osrm?: OsrmConfig;
  /** Receives publish failures; they never fail the ping. */
  onError?: (error: unknown) => void;
};

/** An active order row plus the restaurant coordinates and batch size the ETA needs. */
type TrackedOrderRow = OrderRow & {
  restaurant_lat: number;
  restaurant_lng: number;
  /** Active deliveries sharing this order's batch group (1 when unbatched). */
  batch_size: number;
};

/**
 * Publish `rider_location` and `eta` to every active order channel of a rider
 * after a ping, at most once per order every `ETA_THROTTLE_SEC`.
 *
 * Deliveries in `assigned`/`picked_up` state are the rider's live work; the
 * order join excludes ones already finished. The throttle claims a Redis key
 * with `SET NX EX`, so concurrent pings from the same rider cannot both
 * publish. Failures go to `onError`: the ping itself is already recorded.
 */
export async function publishLiveTracking(
  deps: LiveTrackingDeps,
  riderId: string,
  rider: LatLng,
  now: Date,
): Promise<void> {
  const active = await deps.db.query<TrackedOrderRow>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.status, o.total_cents,
            o.delivery_lat, o.delivery_lng, o.rider_id, o.created_at,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng,
            count(*) OVER (PARTITION BY d.batch_group_id)::int AS batch_size
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
       JOIN restaurants r ON r.id = o.restaurant_id
      WHERE d.rider_id = $1
        AND d.status IN ('assigned', 'picked_up')
        AND o.status NOT IN ('DELIVERED', 'CANCELLED')`,
    [riderId],
  );

  const at = now.toISOString();
  for (const row of active.rows) {
    const claimed = await deps.redis.set(
      etaThrottleKey(row.id),
      String(now.getTime()),
      "EX",
      ETA_THROTTLE_SEC,
      "NX",
    );
    if (claimed === null) continue;

    const restaurant: LatLng = { lat: row.restaurant_lat, lng: row.restaurant_lng };
    // Delivery coordinates are set on creation; fall back to the restaurant
    // so a malformed order still gets a usable estimate instead of null.
    const customer: LatLng =
      row.delivery_lat !== null && row.delivery_lng !== null
        ? { lat: row.delivery_lat, lng: row.delivery_lng }
        : restaurant;
    // Every extra delivery in the same batch is one more stop to make.
    const batchStops = Math.max(0, row.batch_size - 1);
    const { eta_seconds: eta, breakdown } = await estimateEtaWithOsrm(
      { redis: deps.redis, osrm: deps.osrm ?? OSRM_DISABLED },
      { order: row, rider, restaurant, customer, now, batchStops },
    );

    await publishOrderEvent(
      deps.redis,
      row.id,
      {
        type: "rider_location",
        data: { order_id: row.id, rider_id: riderId, lat: rider.lat, lng: rider.lng, at },
      },
      deps.onError,
    );
    if (eta !== null) {
      await publishOrderEvent(
        deps.redis,
        row.id,
        { type: "eta", data: { order_id: row.id, eta_seconds: eta, eta_breakdown: breakdown, at } },
        deps.onError,
      );
    }
  }
}
