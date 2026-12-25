import type { Pool, PoolClient } from "pg";
import type { Redis } from "ioredis";
import { haversineMeters } from "../tracking/eta.js";
import { PRESENCE_TTL_SEC, RIDERS_GEO_KEY, RIDERS_LAST_PING_KEY } from "../riders/presence.js";

/**
 * Geo-verified proof of delivery.
 *
 * When an order is marked DELIVERED, the rider's last Redis GPS ping is
 * compared with the customer's drop-off and an immutable proof row is written
 * in the same transaction as the status change. `geo_match` records whether
 * the rider was within `radiusM`; flags explain any missing evidence. With
 * `DELIVERY_GEO_ENFORCE=true` a mismatch rejects the transition with
 * `409 GEO_MISMATCH` (unless the caller passes an explicit override).
 */

/** Why a proof may be incomplete or mismatched. */
export type DeliveryProofFlags = {
  no_rider_location?: boolean;
  no_destination_coords?: boolean;
  stale_ping?: boolean;
  redis_unavailable?: boolean;
};

/** One `delivery_proofs` row. */
export type DeliveryProofRow = {
  id: string;
  order_id: string;
  delivery_id: string | null;
  rider_id: string;
  lat: number | null;
  lng: number | null;
  distance_m: number | null;
  geo_match: boolean;
  radius_m: number;
  flags: DeliveryProofFlags;
  captured_at: Date | string;
};

/** What recording a proof needs. */
export type ProofInput = {
  orderId: string;
  riderId: string;
  deliveryLat: number | null;
  deliveryLng: number | null;
  radiusM: number;
  now?: Date;
};

/**
 * Read the rider's last position from Redis, compare it with the drop-off and
 * insert the proof row inside the caller's transaction. Never throws on a
 * Redis failure: the proof is still written with `redis_unavailable`.
 */
export async function recordDeliveryProof(
  client: PoolClient,
  redis: Redis | undefined,
  input: ProofInput,
): Promise<DeliveryProofRow> {
  const flags: DeliveryProofFlags = {};
  let lat: number | null = null;
  let lng: number | null = null;
  let distance: number | null = null;
  let geoMatch = false;

  if (input.deliveryLat === null || input.deliveryLng === null) {
    flags.no_destination_coords = true;
  }

  if (redis === undefined) {
    flags.redis_unavailable = true;
  } else {
    try {
      const [positions, score] = await Promise.all([
        redis.geopos(RIDERS_GEO_KEY, input.riderId),
        redis.zscore(RIDERS_LAST_PING_KEY, input.riderId),
      ]);
      const geo = positions[0] ?? null;
      if (geo === null) {
        flags.no_rider_location = true;
      } else {
        const parsedLng = Number(geo[0]);
        const parsedLat = Number(geo[1]);
        if (Number.isFinite(parsedLat) && Number.isFinite(parsedLng)) {
          lat = parsedLat;
          lng = parsedLng;
        } else {
          flags.no_rider_location = true;
        }
      }
      if (score !== null) {
        const ageMs = (input.now ?? new Date()).getTime() - Number(score);
        if (ageMs > PRESENCE_TTL_SEC * 1000) flags.stale_ping = true;
      }
      if (lat !== null && lng !== null && input.deliveryLat !== null && input.deliveryLng !== null) {
        distance = haversineMeters(
          { lat, lng },
          { lat: input.deliveryLat, lng: input.deliveryLng },
        );
        geoMatch = distance <= input.radiusM;
      }
    } catch {
      flags.redis_unavailable = true;
    }
  }

  const delivery = await client.query<{ id: string }>(
    "SELECT id FROM deliveries WHERE order_id = $1",
    [input.orderId],
  );
  const inserted = await client.query<DeliveryProofRow>(
    `INSERT INTO delivery_proofs (order_id, delivery_id, rider_id, lat, lng, distance_m, geo_match, radius_m, flags)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING *`,
    [
      input.orderId,
      delivery.rows[0]?.id ?? null,
      input.riderId,
      lat,
      lng,
      distance,
      geoMatch,
      input.radiusM,
      JSON.stringify(flags),
    ],
  );
  return inserted.rows[0];
}

/** The latest proof for an order, or null when none was recorded. */
export async function getLatestProof(db: Pool, orderId: string): Promise<DeliveryProofRow | null> {
  const res = await db.query<DeliveryProofRow>(
    `SELECT * FROM delivery_proofs WHERE order_id = $1 ORDER BY captured_at DESC, id DESC LIMIT 1`,
    [orderId],
  );
  return res.rows[0] ?? null;
}

/** Wire shape of a proof row. */
export function toProofJson(row: DeliveryProofRow): Record<string, unknown> {
  return {
    id: row.id,
    order_id: row.order_id,
    delivery_id: row.delivery_id,
    rider_id: row.rider_id,
    lat: row.lat,
    lng: row.lng,
    distance_m: row.distance_m,
    geo_match: row.geo_match,
    radius_m: row.radius_m,
    flags: row.flags,
    captured_at: new Date(row.captured_at).toISOString(),
  };
}
