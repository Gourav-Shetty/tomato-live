import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { AppError } from "../../errors.js";
import type { Role } from "../../auth/guards.js";
import { computeH3Surge, h3CellFor, recordH3Demand } from "../dispatch/h3.js";
import { recordOrderDemand } from "../dispatch/surge.js";
import type { LatLng } from "../tracking/eta.js";
import {
  serializeOrder,
  type OrderItemRow,
  type OrderJson,
  type OrderRow,
} from "./serializer.js";
import { appendTimelineEvent } from "./timeline.js";

/** One requested line item; prices are rupees, `price` is an alias of `unit_price`. */
export type CreateOrderItemInput = {
  name: string;
  qty: number;
  unit_price?: number;
  price?: number;
};

/**
 * Body of `POST /api/orders`.
 *
 * The contract fixes the meaning but not every spelling, so both snake_case
 * and camelCase restaurant ids, both item price names, and both delivery
 * coordinate shapes are accepted.
 */
export type CreateOrderInput = {
  restaurant_id?: string;
  restaurantId?: string;
  /** R9: a bare string is a line item with qty 1 and price 0. */
  items?: (CreateOrderItemInput | string)[];
  delivery?: { lat: number; lng: number };
  delivery_lat?: number;
  delivery_lng?: number;
  total?: number;
  total_cents?: number;
  /** Optional promised delivery time (ISO 8601, must be in the future). */
  promised_at?: string;
};

/** What the service needs from the app. */
export type OrderDeps = {
  db: Pool;
  /**
   * Redis for the surge counters and multiplier. Without it order JSON still
   * carries `surge` (the base multiplier); only the live value is skipped.
   */
  redis?: Redis;
  /** Receives best-effort surge failures; they never fail the request. */
  onError?: (error: unknown) => void;
};

/** The caller, from the JWT: user id plus role. */
export type OrderActor = { userId: string; role: Role };

/** Result of order creation; `replayed` is true when a stored response was returned. */
export type CreateOrderResult = { order: OrderJson; replayed: boolean };

/** Endpoint name stored with each idempotency key. */
export const CREATE_ORDER_ENDPOINT = "POST /api/orders";

type NormalizedItem = { name: string; qty: number; unit_price_cents: number };

/** Canonical request body: aliases resolved, prices in paise, fixed key order. */
type NormalizedBody = {
  restaurant_id: string;
  items: NormalizedItem[];
  delivery: { lat: number; lng: number } | null;
  total_cents: number | null;
  promised_at: string | null;
};

type StoredResponse = {
  request_hash: string;
  response_status: number | null;
  response_body: OrderJson | null;
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function itemUnitPriceCents(item: CreateOrderItemInput): number {
  if (typeof item.unit_price === "number") return Math.round(item.unit_price * 100);
  if (typeof item.price === "number") return Math.round(item.price * 100);
  return 0;
}

/**
 * Resolve aliases into one canonical shape. Two requests that differ only in
 * spelling normalize to the same value, so they share an idempotency hash.
 */
function normalize(body: CreateOrderInput): NormalizedBody {
  const restaurantId = body.restaurant_id ?? body.restaurantId;
  if (restaurantId === undefined || restaurantId === "") {
    throw new AppError("VALIDATION_ERROR", 400, "restaurant_id is required");
  }

  const items = (body.items ?? []).map((item) =>
    typeof item === "string"
      ? // R9: a string item is just its name, one unit, no price.
        { name: item, qty: 1, unit_price_cents: 0 }
      : { name: item.name, qty: item.qty, unit_price_cents: itemUnitPriceCents(item) },
  );

  let delivery: { lat: number; lng: number } | null = null;
  if (body.delivery !== undefined) {
    delivery = { lat: body.delivery.lat, lng: body.delivery.lng };
  } else if (body.delivery_lat !== undefined || body.delivery_lng !== undefined) {
    if (body.delivery_lat === undefined || body.delivery_lng === undefined) {
      throw new AppError(
        "VALIDATION_ERROR",
        400,
        "delivery_lat and delivery_lng must be provided together",
      );
    }
    delivery = { lat: body.delivery_lat, lng: body.delivery_lng };
  }

  const explicitTotalCents =
    typeof body.total_cents === "number"
      ? body.total_cents
      : typeof body.total === "number"
        ? Math.round(body.total * 100)
        : null;

  let promisedAt: string | null = null;
  if (body.promised_at !== undefined && body.promised_at !== null) {
    const parsed = new Date(body.promised_at);
    if (typeof body.promised_at !== "string" || Number.isNaN(parsed.getTime())) {
      throw new AppError("VALIDATION_ERROR", 400, "promised_at must be an ISO 8601 timestamp");
    }
    if (parsed.getTime() <= Date.now()) {
      throw new AppError("VALIDATION_ERROR", 400, "promised_at must be in the future");
    }
    promisedAt = parsed.toISOString();
  }

  return {
    restaurant_id: restaurantId,
    items,
    delivery,
    // With items the total is computed from them, so an explicit total is
    // irrelevant to the result and must not split the idempotency hash.
    total_cents: items.length > 0 ? null : explicitTotalCents,
    promised_at: promisedAt,
  };
}

function resolveTotalCents(body: NormalizedBody): number {
  if (body.items.length > 0) {
    return body.items.reduce((sum, item) => sum + item.qty * item.unit_price_cents, 0);
  }
  if (body.total_cents === null) {
    throw new AppError(
      "VALIDATION_ERROR",
      400,
      "total or total_cents is required when there are no items",
    );
  }
  return body.total_cents;
}

/**
 * Current H3 surge for a point, or the base multiplier when Redis is absent or
 * the read fails: a pricing hint must never fail an order request.
 */
async function currentSurge(deps: OrderDeps, point: LatLng): Promise<number> {
  if (!deps.redis) return 1;
  try {
    return await computeH3Surge(deps.redis, h3CellFor(point), new Date());
  } catch (error) {
    deps.onError?.(error);
    return 1;
  }
}

/** Best-effort demand write (H3 hex + legacy grid); a lost entry only skews the next multiplier. */
async function recordDemand(deps: OrderDeps, point: LatLng, orderId: string): Promise<void> {
  if (!deps.redis) return;
  const now = new Date();
  try {
    await recordH3Demand(deps.redis, h3CellFor(point), orderId, now);
    await recordOrderDemand(deps.redis, point, orderId, now);
  } catch (error) {
    deps.onError?.(error);
  }
}

/**
 * Create an order for `userId` (a customer), idempotently when a key is given.
 *
 * The order, its items and the stored response for the idempotency key commit
 * in one transaction. A repeated key with the same normalized body returns the
 * stored order JSON; a repeated key with a different body is `409 CONFLICT`.
 * Without a key the request is processed normally.
 */
export async function createOrder(
  deps: OrderDeps,
  userId: string,
  body: CreateOrderInput,
  idempotencyKey?: string,
): Promise<CreateOrderResult> {
  const normalized = normalize(body);
  const totalCents = resolveTotalCents(normalized);
  const requestHash = sha256(JSON.stringify(normalized));
  const trimmedKey = idempotencyKey?.trim();
  const key = trimmedKey ? trimmedKey : undefined;

  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");

    if (key !== undefined) {
      // Claim (user, key, endpoint). A concurrent request blocks here until the
      // first transaction commits, then sees its stored response.
      const claimed = await client.query(
        `INSERT INTO idempotency_keys (key, user_id, endpoint, request_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, key, endpoint) DO NOTHING
         RETURNING key`,
        [key, userId, CREATE_ORDER_ENDPOINT, requestHash],
      );
      if (claimed.rowCount === 0) {
        const stored = await client.query<StoredResponse>(
          `SELECT request_hash, response_status, response_body
           FROM idempotency_keys
           WHERE user_id = $1 AND key = $2 AND endpoint = $3`,
          [userId, key, CREATE_ORDER_ENDPOINT],
        );
        const row = stored.rows[0];
        await client.query("ROLLBACK");
        if (row.request_hash !== requestHash) {
          throw new AppError(
            "CONFLICT",
            409,
            "Idempotency key was already used with a different request body",
          );
        }
        if (row.response_body === null) {
          throw new AppError(
            "CONFLICT",
            409,
            "A request with this idempotency key is already in progress",
          );
        }
        return { order: row.response_body, replayed: true };
      }
    }

    const restaurant = await client.query<{ lat: number; lng: number }>(
      "SELECT lat, lng FROM restaurants WHERE id = $1",
      [normalized.restaurant_id],
    );
    if (restaurant.rowCount === 0) {
      throw new AppError("NOT_FOUND", 404, "Restaurant not found", {
        restaurant_id: normalized.restaurant_id,
      });
    }

    // The restaurant's coordinates stand in for an omitted delivery point.
    const deliveryLat = normalized.delivery?.lat ?? restaurant.rows[0].lat;
    const deliveryLng = normalized.delivery?.lng ?? restaurant.rows[0].lng;
    const restaurantPoint: LatLng = { lat: restaurant.rows[0].lat, lng: restaurant.rows[0].lng };

    const inserted = await client.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, total_cents, delivery_lat, delivery_lng, promised_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, customer_id, restaurant_id, status, total_cents,
                 delivery_lat, delivery_lng, rider_id, created_at, promised_at`,
      [userId, normalized.restaurant_id, totalCents, deliveryLat, deliveryLng, normalized.promised_at],
    );
    const row = inserted.rows[0];

    const items: OrderItemRow[] = [];
    for (const item of normalized.items) {
      const insertedItem = await client.query<OrderItemRow>(
        `INSERT INTO order_items (order_id, name, qty, unit_price_cents)
         VALUES ($1, $2, $3, $4)
         RETURNING name, qty, unit_price_cents`,
        [row.id, item.name, item.qty, item.unit_price_cents],
      );
      items.push(insertedItem.rows[0]);
    }

    // Timeline row in the same transaction: the audit trail can never drift.
    await appendTimelineEvent(client, row.id, "order_placed", { status: "PLACED" });

    // The multiplier is read before this order's own demand is recorded, so
    // the response and the stored idempotency body agree on replay.
    const surge = await currentSurge(deps, restaurantPoint);
    const order = serializeOrder(row, items, surge);

    if (key !== undefined) {
      // Stored inside the same transaction: a replay can never observe a key
      // without its response.
      await client.query(
        `UPDATE idempotency_keys
         SET response_status = $4, response_body = $5
         WHERE user_id = $1 AND key = $2 AND endpoint = $3`,
        [userId, key, CREATE_ORDER_ENDPOINT, 200, order],
      );
    }

    await client.query("COMMIT");
    // After commit: the counter is not transactional and a rolled-back order
    // must never leave demand behind.
    await recordDemand(deps, restaurantPoint, row.id);
    return { order, replayed: false };
  } catch (error) {
    // The replay path already rolled back; a second ROLLBACK only warns.
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Object-level read access: admin always, the customer who placed it, the
 * restaurant that owns it, or the rider assigned to it. Everyone else is a
 * stranger to this order.
 */
async function canReadOrder(db: Pool, order: OrderRow, actor: OrderActor): Promise<boolean> {
  if (actor.role === "admin") return true;
  if (order.customer_id === actor.userId) return true;

  if (actor.role === "restaurant") {
    const owned = await db.query("SELECT 1 FROM restaurants WHERE id = $1 AND user_id = $2", [
      order.restaurant_id,
      actor.userId,
    ]);
    return (owned.rowCount ?? 0) > 0;
  }

  if (actor.role === "rider" && order.rider_id !== null) {
    const assigned = await db.query("SELECT 1 FROM riders WHERE id = $1 AND user_id = $2", [
      order.rider_id,
      actor.userId,
    ]);
    return (assigned.rowCount ?? 0) > 0;
  }

  return false;
}

/**
 * Read one order with its items on behalf of `actor`.
 *
 * Throws `404 NOT_FOUND` for an unknown order and `403 FORBIDDEN` when the
 * caller has no stake in it; otherwise returns the same JSON every order
 * endpoint uses.
 */
export async function getOrder(
  deps: OrderDeps,
  orderId: string,
  actor: OrderActor,
): Promise<OrderJson> {
  const found = await deps.db.query<OrderRow>(
    `SELECT id, customer_id, restaurant_id, status, total_cents,
            delivery_lat, delivery_lng, rider_id, created_at, promised_at
       FROM orders
      WHERE id = $1`,
    [orderId],
  );
  if (found.rowCount === 0) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
  }

  const order = found.rows[0];
  if (!(await canReadOrder(deps.db, order, actor))) {
    throw new AppError("FORBIDDEN", 403, "Forbidden", { order_id: orderId });
  }

  const items = await deps.db.query<OrderItemRow>(
    "SELECT name, qty, unit_price_cents FROM order_items WHERE order_id = $1 ORDER BY id",
    [orderId],
  );
  // Surge is a live hint of the order's area, read only after access is
  // granted; without Redis (or on a failed read) it stays at the base value.
  const restaurant = await deps.db.query<LatLng>(
    "SELECT lat, lng FROM restaurants WHERE id = $1",
    [order.restaurant_id],
  );
  const point = restaurant.rows[0];
  const surge = point === undefined ? 1 : await currentSurge(deps, point);
  return serializeOrder(order, items.rows, surge);
}
