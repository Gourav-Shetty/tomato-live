import type { Pool, PoolClient } from "pg";
import type { Redis } from "ioredis";
import { AppError } from "../../errors.js";
import type { Role } from "../../auth/guards.js";
import { computeSurge } from "../dispatch/surge.js";
import { publishOrderEvent } from "../tracking/pubsub.js";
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
  /** Receives post-commit publish failures; they never fail the request. */
  onError?: (error: unknown) => void;
};

/** Called after an order commits as READY; Task 12 points it at the queue. */
export type DispatchOnReady = (orderId: string) => Promise<void>;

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

/** One transaction's outcome: the order JSON, and whether anything changed. */
type StatusChange = { order: OrderJson; changed: boolean };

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
    return await computeSurge({ redis: deps.redis }, row, new Date());
  } catch {
    return 1;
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
): Promise<StatusChange> {
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");

    const locked = await client.query<OrderStateRow>(
      `SELECT id, customer_id, restaurant_id, status, payment_status, total_cents,
              delivery_lat, delivery_lng, rider_id, created_at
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
      return { order: serializeOrder(order, items, surge), changed: false };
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
                  delivery_lat, delivery_lng, rider_id, created_at`,
      [orderId, to],
    );
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id)
       VALUES ($1, $2, $3, $4)`,
      [orderId, from, to, actor.userId],
    );
    await applyDeliveryChange(client, orderId, to);

    await client.query("COMMIT");
    return { order: serializeOrder(updated.rows[0], items, surge), changed: true };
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
): Promise<OrderJson> {
  const change = await applyStatusChange(deps, orderId, to, actor);

  // The change is committed: announce it to the SSE gateway. A publish
  // failure is logged by the caller and never fails the HTTP response. A
  // no-op re-post changed nothing, so it emits nothing.
  if (change.changed && deps.redis) {
    await publishOrderEvent(
      deps.redis,
      orderId,
      {
        type: "status",
        data: { order_id: orderId, status: change.order.status, at: new Date().toISOString() },
      },
      (error) => deps.onError?.(error),
    );
  }

  if (to === "READY") {
    // Also fired on a same-status READY re-post: the per-order job id makes a
    // duplicate enqueue a no-op, so re-posting is a free retry when an earlier
    // enqueue failed. The status change is already committed either way, so a
    // failed enqueue must never turn it into a 500 - the hook's owner logs it.
    try {
      await dispatchOnReady(orderId);
    } catch {
      // Intentionally swallowed: see above.
    }
  }
  return change.order;
}
