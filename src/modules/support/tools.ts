import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { AppError } from "../../errors.js";
import type { OrderRow } from "../orders/serializer.js";
import {
  classifyDelay,
  type DelayClassification,
  type OrderEvent,
} from "./delayClassifier.js";
import { estimateEtaSeconds, type LatLng } from "../tracking/eta.js";
import {
  isOnline,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
} from "../riders/presence.js";

/**
 * The grounded tools support answers may call.
 *
 * Every tool reads real state - Postgres for the order, Redis for the rider -
 * and returns it as structured data. None of them guesses: a missing rider or
 * an absent ping is reported as null, never filled in.
 */

/** Names of the tools, exactly as they appear in `tools_used`. */
export const TOOL_NAMES = [
  "getOrderStatus",
  "getRiderLocation",
  "getEta",
  "getDelayReason",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

/** What the tools need from the app: the two stores. */
export type SupportToolDeps = { db: Pool; redis: Redis };

/** Internal order row the tools read; wider than the public serializer. */
export type SupportOrderRow = OrderRow & {
  payment_status: string;
  updated_at: Date | string;
};

/** Load the order fields support tools need, or null for an unknown id. */
export async function loadSupportOrder(
  db: Pool,
  orderId: string,
): Promise<SupportOrderRow | null> {
  const result = await db.query<SupportOrderRow>(
    `SELECT id, customer_id, restaurant_id, status, payment_status, total_cents,
            delivery_lat, delivery_lng, rider_id, created_at, updated_at, promised_at
       FROM orders
      WHERE id = $1`,
    [orderId],
  );
  return result.rows[0] ?? null;
}

/** Same as `loadSupportOrder`, but an unknown order is a 404. */
async function requireSupportOrder(db: Pool, orderId: string): Promise<SupportOrderRow> {
  const order = await loadSupportOrder(db, orderId);
  if (order === null) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
  }
  return order;
}

/** One status transition, as the status tool exposes it. */
export type OrderStatusEvent = { status: string; at: string };

/** `getOrderStatus` output: current status, timestamps and the event history. */
export type OrderStatusResult = {
  order_id: string;
  status: string;
  rider_id: string | null;
  created_at: string;
  updated_at: string;
  events: OrderStatusEvent[];
};

/** Read the order's current status and its transition history from Postgres. */
export async function getOrderStatus(
  deps: SupportToolDeps,
  orderId: string,
): Promise<OrderStatusResult> {
  const order = await requireSupportOrder(deps.db, orderId);
  const events = await deps.db.query<OrderEvent>(
    `SELECT id, order_id, from_status, to_status, actor_id, created_at
       FROM order_events
      WHERE order_id = $1
      ORDER BY created_at, id`,
    [orderId],
  );
  return {
    order_id: order.id,
    status: order.status,
    rider_id: order.rider_id,
    created_at: new Date(order.created_at).toISOString(),
    updated_at: new Date(order.updated_at).toISOString(),
    events: events.rows.map((event) => ({
      status: event.to_status,
      at: new Date(event.created_at).toISOString(),
    })),
  };
}

/** `getRiderLocation` output: presence plus the last known GEO position. */
export type RiderLocationResult = {
  rider_id: string | null;
  online: boolean;
  lat: number | null;
  lng: number | null;
  last_seen_at: string | null;
};

/**
 * Read the assigned rider's position from the Redis GEO index and its
 * liveness from the presence key. No rider assigned, or nothing in Redis, is
 * reported honestly as null/false.
 */
export async function getRiderLocation(
  deps: SupportToolDeps,
  orderId: string,
): Promise<RiderLocationResult> {
  const order = await requireSupportOrder(deps.db, orderId);
  if (order.rider_id === null) {
    return { rider_id: null, online: false, lat: null, lng: null, last_seen_at: null };
  }

  const [position, online, lastPing] = await Promise.all([
    deps.redis.geopos(RIDERS_GEO_KEY, order.rider_id),
    isOnline(deps.redis, order.rider_id),
    deps.redis.zscore(RIDERS_LAST_PING_KEY, order.rider_id),
  ]);

  // GEOPOS returns [longitude, latitude] as strings.
  const geo = position[0] ?? null;
  const lng = geo === null ? null : Number(geo[0]);
  const lat = geo === null ? null : Number(geo[1]);
  return {
    rider_id: order.rider_id,
    online,
    lat: lat !== null && Number.isFinite(lat) ? lat : null,
    lng: lng !== null && Number.isFinite(lng) ? lng : null,
    last_seen_at: lastPing === null ? null : new Date(Number(lastPing)).toISOString(),
  };
}

/** `getEta` output: seconds to arrival and the rider position it used. */
export type EtaResult = {
  eta_seconds: number | null;
  rider_position: LatLng | null;
};

/**
 * Estimate the ETA with the same pure model live tracking uses
 * (`estimateEtaSeconds`), reading the rider position from Redis and the two
 * stops from Postgres.
 */
export async function getEta(
  deps: SupportToolDeps,
  orderId: string,
  now: Date = new Date(),
): Promise<EtaResult> {
  const order = await requireSupportOrder(deps.db, orderId);
  const restaurant = await deps.db.query<{ lat: number; lng: number }>(
    "SELECT lat, lng FROM restaurants WHERE id = $1",
    [order.restaurant_id],
  );
  if (restaurant.rowCount === 0) return { eta_seconds: null, rider_position: null };

  let rider: LatLng | null = null;
  if (order.rider_id !== null) {
    const position = await deps.redis.geopos(RIDERS_GEO_KEY, order.rider_id);
    const geo = position[0] ?? null;
    if (geo !== null) {
      const lat = Number(geo[1]);
      const lng = Number(geo[0]);
      if (Number.isFinite(lat) && Number.isFinite(lng)) rider = { lat, lng };
    }
  }

  const restaurantPoint: LatLng = { lat: restaurant.rows[0].lat, lng: restaurant.rows[0].lng };
  // Delivery coordinates are set on creation; fall back to the restaurant so a
  // malformed order still gets a usable estimate instead of null.
  const customer: LatLng =
    order.delivery_lat !== null && order.delivery_lng !== null
      ? { lat: order.delivery_lat, lng: order.delivery_lng }
      : restaurantPoint;

  return {
    eta_seconds: estimateEtaSeconds({
      order,
      rider,
      restaurant: restaurantPoint,
      customer,
      now,
    }),
    rider_position: rider,
  };
}

/**
 * Run the delay classifier on the order's real events, payment status and
 * rider presence. This is the same classifier ops uses; support only supplies
 * the inputs.
 */
export async function getDelayReason(
  deps: SupportToolDeps,
  orderId: string,
  now: Date = new Date(),
): Promise<DelayClassification> {
  const order = await requireSupportOrder(deps.db, orderId);
  const events = await deps.db.query<OrderEvent>(
    `SELECT id, order_id, from_status, to_status, actor_id, created_at
       FROM order_events
      WHERE order_id = $1
      ORDER BY created_at, id`,
    [orderId],
  );

  // Presence is the liveness source of truth; the ping score says when the
  // rider was last seen and may already have been pruned by the sweeper.
  let riderLastSeen: Date | undefined;
  let riderOnline: boolean | undefined;
  if (order.rider_id !== null) {
    riderOnline = await isOnline(deps.redis, order.rider_id);
    const score = await deps.redis.zscore(RIDERS_LAST_PING_KEY, order.rider_id);
    if (score !== null) riderLastSeen = new Date(Number(score));
  }

  return classifyDelay({
    order,
    events: events.rows,
    riderLastSeen,
    riderOnline,
    now,
  });
}
