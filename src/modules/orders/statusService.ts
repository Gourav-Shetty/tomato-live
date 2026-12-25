import type { Pool, PoolClient } from "pg";
import type { Redis } from "ioredis";
import { AppError } from "../../errors.js";
import type { Role } from "../../auth/guards.js";
import { computeH3Surge, h3CellFor } from "../dispatch/h3.js";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { AVG_SPEED_MPS, haversineMeters, O2A_BASE_SEC } from "../tracking/eta.js";
import { getRoadDuration, type OsrmConfig } from "../tracking/osrm.js";
import {
  serializeOrder,
  type OrderItemRow,
  type OrderJson,
  type OrderRow,
} from "./serializer.js";
import {
  assertPaymentAllows,
  canTransition,
  type OrderStatus,
  type TransitionActor,
} from "./stateMachine.js";
import { appendTimelineEvent, appendTimelineStandalone, type TimelineKind } from "./timeline.js";
import { recordDeliveryProof } from "./proof.js";

/**
 * Applies a status change to an order: lock, authorize, gate, record, update.
 *
 * All correctness lives in one Postgres transaction with `SELECT ... FOR UPDATE`
 * on the order row, so concurrent transitions serialize instead of racing.
 */

/** The caller, from the JWT: user id plus role. */
export type StatusActor = { userId: string; role: Role };

/** What the service needs from the app. */
export type StatusDeps = {
  db: Pool;
  /**
   * Redis for the live `status` event after a committed change. Without it the
   * change still applies; only the notification is skipped.
   */
  redis?: Redis;
  /** JIT hold: when true (default), a READY order with `promised_at` delays dispatch. */
  jitEnabled?: boolean;
  /** Optional OSRM config for the JIT hold's first-mile estimate. */
  osrm?: OsrmConfig;
  /** Geo-fenced proof of delivery: reject a far DELIVERED when true. */
  deliveryGeoEnforce?: boolean;
  /** Geo-fenced proof of delivery: allowed distance from the drop-off (m). */
  deliveryGeoRadiusM?: number;
  /** Receives post-commit publish failures; they never fail the request. */
  onError?: (error: unknown) => void;
};

/** Called after an order commits as READY; the optional delay is the JIT hold. */
export type DispatchOnReady = (orderId: string, delayMs?: number) => Promise<void>;

/**
 * Dispatch seam.
 *
 * No-op in Task 7: an order that becomes READY is not offered to riders yet.
 * Task 12 calls `setDispatchOnReady` with the BullMQ enqueue.
 */
export let dispatchOnReady: DispatchOnReady = async () => {
  // Intentionally empty until the dispatch queue exists.
};

/** Replace the READY hook; Task 12 wires the dispatch queue here. */
export function setDispatchOnReady(fn: DispatchOnReady): void {
  dispatchOnReady = fn;
}

/** An `orders` row plus the payment flag the gate reads. */
type OrderStateRow = OrderRow & { payment_status: string };

/** One transaction's outcome: the order JSON, whether anything changed, and any JIT hold. */
type StatusChange = { order: OrderJson; changed: boolean; holdMs: number };

async function loadItems(client: PoolClient, orderId: string): Promise<OrderItemRow[]> {
  const res = await client.query<OrderItemRow>(
    "SELECT name, qty, unit_price_cents FROM order_items WHERE order_id = $1",
    [orderId],
  );
  return res.rows;
}

/**
 * Current surge of the order's restaurant area, or the base multiplier when
 * Redis is absent or the read fails.
 *
 * A failed read is deliberately not reported through `onError`: that channel
 * is the post-commit publish contract, and a missing multiplier only costs a
 * display hint - the status change itself is unaffected.
 */
async function orderSurge(
  client: PoolClient,
  deps: StatusDeps,
  restaurantId: string,
): Promise<number> {
  if (!deps.redis) return 1;
  try {
    const res = await client.query<{ lat: number; lng: number }>(
      "SELECT lat, lng FROM restaurants WHERE id = $1",
      [restaurantId],
    );
    const row = res.rows[0];
    if (row === undefined) return 1;
    return await computeH3Surge(deps.redis, h3CellFor(row), new Date());
  } catch {
    return 1;
  }
}

/** Timeline kind for a committed status transition. */
function timelineKindFor(to: OrderStatus): TimelineKind {
  switch (to) {
    case "ACCEPTED":
      return "order_accepted";
    case "READY":
      return "order_ready";
    case "PICKED_UP":
      return "order_picked_up";
    case "DELIVERED":
      return "order_delivered";
    case "CANCELLED":
      return "order_cancelled";
    default:
      return "order_placed";
  }
}

/**
 * Resolve who the caller is relative to this order. Restaurant ownership and
 * rider assignment are looked up in Postgres; the customer check is an id
 * comparison.
 */
async function loadActorContext(
  client: PoolClient,
  order: OrderStateRow,
  actor: StatusActor,
): Promise<TransitionActor> {
  let isRestaurantOwner = false;
  let isAssignedRider = false;

  if (actor.role === "restaurant") {
    const res = await client.query(
      "SELECT 1 FROM restaurants WHERE id = $1 AND user_id = $2",
      [order.restaurant_id, actor.userId],
    );
    isRestaurantOwner = (res.rowCount ?? 0) > 0;
  } else if (actor.role === "rider" && order.rider_id !== null) {
    const res = await client.query("SELECT 1 FROM riders WHERE id = $1 AND user_id = $2", [
      order.rider_id,
      actor.userId,
    ]);
    isAssignedRider = (res.rowCount ?? 0) > 0;
  }

  return {
    role: actor.role,
    isAssignedRider,
    isRestaurantOwner,
    isOrderCustomer: order.customer_id === actor.userId,
  };
}

/**
 * Move the order's delivery row along with the order.
 *
 * Each update is guarded by the delivery's current status, so a repeated
 * transition (or a delivery already in a terminal state) cannot double-apply.
 * Releasing the rider's active delivery (`assigned`/`picked_up`) is what gives
 * their capacity back; the capacity rule itself lives in the accept service.
 */
async function applyDeliveryChange(
  client: PoolClient,
  orderId: string,
  to: OrderStatus,
): Promise<void> {
  if (to === "PICKED_UP") {
    await client.query(
      `UPDATE deliveries
          SET status = 'picked_up', picked_up_at = now()
        WHERE order_id = $1 AND status = 'assigned'`,
      [orderId],
    );
  } else if (to === "DELIVERED") {
    await client.query(
      `UPDATE deliveries
          SET status = 'delivered', delivered_at = now()
        WHERE order_id = $1 AND status IN ('assigned', 'picked_up')`,
      [orderId],
    );
  } else if (to === "CANCELLED") {
    await client.query(
      `UPDATE deliveries SET status = 'cancelled'
        WHERE order_id = $1 AND status IN ('assigned', 'picked_up')`,
      [orderId],
    );
  }
}

/** Anyone with a stake in the order; an idempotent re-post is theirs to make. */
function isParticipant(context: TransitionActor): boolean {
  return (
    context.role === "admin" ||
    context.isOrderCustomer ||
    context.isRestaurantOwner ||
    context.isAssignedRider
  );
}

async function applyStatusChange(
  deps: StatusDeps,
  orderId: string,
  to: OrderStatus,
  actor: StatusActor,
  geoOverride = false,
): Promise<StatusChange> {
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");

    const locked = await client.query<OrderStateRow>(
      `SELECT id, customer_id, restaurant_id, status, payment_status, total_cents,
              delivery_lat, delivery_lng, rider_id, created_at, promised_at
         FROM orders
        WHERE id = $1
        FOR UPDATE`,
      [orderId],
    );
    if (locked.rowCount === 0) {
      throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
    }

    const order = locked.rows[0];
    const from = order.status as OrderStatus;
    const items = await loadItems(client, orderId);
    const context = await loadActorContext(client, order, actor);
    const surge = await orderSurge(client, deps, order.restaurant_id);

    // Re-posting the current status is a 200 no-op: no event, no update.
    if (from === to) {
      if (!isParticipant(context)) {
        throw new AppError("FORBIDDEN", 403, "Forbidden", { order_id: orderId });
      }
      await client.query("COMMIT");
      return { order: serializeOrder(order, items, surge), changed: false, holdMs: 0 };
    }

    const transition = canTransition(from, to, context);
    if (!transition.ok) {
      throw new AppError(
        transition.code,
        transition.code === "FORBIDDEN" ? 403 : 409,
        transition.message,
        { from, to },
      );
    }

    assertPaymentAllows(order, to);

    const updated = await client.query<OrderRow>(
      `UPDATE orders
          SET status = $2, updated_at = now(), version = version + 1
        WHERE id = $1
        RETURNING id, customer_id, restaurant_id, status, total_cents,
                  delivery_lat, delivery_lng, rider_id, created_at, promised_at`,
      [orderId, to],
    );
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id)
       VALUES ($1, $2, $3, $4)`,
      [orderId, from, to, actor.userId],
    );
    await applyDeliveryChange(client, orderId, to);

    // Geo-fenced proof of delivery: record where the rider was when the order
    // was marked DELIVERED, in the same transaction as the status change.
    // With enforcement on, a mismatch rejects the transition (rollback) unless
    // the caller passed an explicit override.
    if (to === "DELIVERED" && order.rider_id !== null) {
      const radiusM = deps.deliveryGeoRadiusM ?? 200;
      const proof = await recordDeliveryProof(client, deps.redis, {
        orderId,
        riderId: order.rider_id,
        deliveryLat: order.delivery_lat,
        deliveryLng: order.delivery_lng,
        radiusM,
      });
      if (deps.deliveryGeoEnforce === true && !proof.geo_match && !geoOverride) {
        throw new AppError("GEO_MISMATCH", 409, "Rider is too far from the drop-off", {
          distance_m: proof.distance_m,
          radius_m: proof.radius_m,
          flags: proof.flags,
        });
      }
      await appendTimelineEvent(client, orderId, "delivery_proof_recorded", {
        proof_id: proof.id,
        geo_match: proof.geo_match,
        distance_m: proof.distance_m,
        radius_m: proof.radius_m,
        override: geoOverride,
      });
    }

    // Audit timeline + transactional outbox, in the same transaction as the
    // state change: neither can drift from the committed status.
    const at = new Date().toISOString();
    await appendTimelineEvent(client, orderId, timelineKindFor(to), {
      from,
      to,
      actor_id: actor.userId,
    });
    await stageEvent(client, "order.status", `${orderId}:order.status:${to}`, {
      order_id: orderId,
      status: to,
      at,
    });
    if (to === "READY") {
      await stageEvent(client, "order.ready", `${orderId}:order.ready`, { order_id: orderId });
    }

    // JIT hold: when the customer set a promised time, delay dispatch until
    // the rider would arrive at the restaurant just as the food is packed:
    // hold = promised_at - now - (first-mile + O2A). A non-positive hold
    // dispatches immediately.
    let holdMs = 0;
    if (to === "READY" && deps.jitEnabled !== false && order.promised_at) {
      const promisedMs = new Date(order.promised_at).getTime();
      if (Number.isFinite(promisedMs)) {
        const restaurantRes = await client.query<{ lat: number; lng: number }>(
          "SELECT lat, lng FROM restaurants WHERE id = $1",
          [order.restaurant_id],
        );
        const restaurant = restaurantRes.rows[0];
        if (restaurant !== undefined) {
          const restaurantPoint = { lat: restaurant.lat, lng: restaurant.lng };
          const customerPoint =
            order.delivery_lat !== null && order.delivery_lng !== null
              ? { lat: order.delivery_lat, lng: order.delivery_lng }
              : restaurantPoint;
          let fmSec = haversineMeters(restaurantPoint, customerPoint) / AVG_SPEED_MPS;
          if (deps.osrm && deps.osrm.url !== "" && deps.redis) {
            const road = await getRoadDuration(
              deps.redis,
              "driving",
              restaurantPoint,
              customerPoint,
              deps.osrm,
            );
            if (road !== null) fmSec = road;
          }
          const hold = promisedMs - Date.now() - (fmSec + O2A_BASE_SEC) * 1000;
          if (hold > 0) {
            holdMs = Math.round(hold);
            await client.query(
              "UPDATE orders SET jit_hold_until = now() + ($2::int * interval '1 millisecond') WHERE id = $1",
              [orderId, holdMs],
            );
            await appendTimelineEvent(client, orderId, "jit_hold_scheduled", {
              hold_ms: holdMs,
              promised_at: new Date(promisedMs).toISOString(),
            });
          }
        }
      }
    }

    await client.query("COMMIT");
    return { order: serializeOrder(updated.rows[0], items, surge), changed: true, holdMs };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Move `orderId` to `to` on behalf of `actor` and return the order JSON.
 *
 * Throws `404 NOT_FOUND` for an unknown order, `403 FORBIDDEN` when the role
 * may not take the edge, and `409 ILLEGAL_TRANSITION` when the edge is not in
 * the table. A no-op re-post returns the order unchanged. A READY (new or
 * re-posted) triggers the dispatch seam after the transaction.
 */
export async function changeStatus(
  deps: StatusDeps,
  orderId: string,
  to: OrderStatus,
  actor: StatusActor,
  options: { geoOverride?: boolean } = {},
): Promise<OrderJson> {
  let change: StatusChange;
  try {
    change = await applyStatusChange(deps, orderId, to, actor, options.geoOverride === true);
  } catch (error) {
    // A rejected far delivery rolled back; leave a durable audit row for ops.
    if (error instanceof AppError && error.code === "GEO_MISMATCH") {
      const details = (error.details ?? {}) as { distance_m?: number | null; radius_m?: number | null };
      try {
        await appendTimelineStandalone(deps.db, orderId, "geo_mismatch_rejected", {
          distance_m: details.distance_m ?? null,
          radius_m: details.radius_m ?? null,
        });
      } catch (timelineError) {
        deps.onError?.(timelineError);
      }
    }
    throw error;
  }

  // The change is committed: the outbox row staged in the transaction is
  // published to the SSE gateway (relay in the server, immediate drain in
  // tests). A publish failure is logged by the caller and never fails the HTTP
  // response. A no-op re-post changed nothing, so it emits nothing.
  if (change.changed) {
    await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
  }

  if (to === "READY") {
    // Also fired on a same-status READY re-post: the per-order job id makes a
    // duplicate enqueue a no-op, so re-posting is a free retry when an earlier
    // enqueue failed. The status change is already committed either way, so a
    // failed enqueue must never turn it into a 500 - the hook's owner logs it.
    // A positive holdMs is the JIT delay for the dispatch job.
    try {
      if (change.holdMs > 0) await dispatchOnReady(orderId, change.holdMs);
      else await dispatchOnReady(orderId);
    } catch {
      // Intentionally swallowed: see above.
    }
  }
  return change.order;
}
