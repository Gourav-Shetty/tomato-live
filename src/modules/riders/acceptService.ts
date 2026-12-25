import { randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool, PoolClient } from "pg";
import { AppError } from "../../errors.js";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { appendTimelineEvent } from "../orders/timeline.js";
import { offerTimeoutJobId, type OfferTimeoutJobData } from "../dispatch/queue.js";

/**
 * Atomic offer acceptance.
 *
 * The invariant "an order gets at most one rider" is enforced by one Postgres
 * transaction holding row locks, never by timing:
 * - the offer row is locked first, so two accepts of one offer serialize (I3);
 * - the rider row is locked next, so two accepts for one rider count capacity
 *   one after the other (I2);
 * - `expires_at` is checked in the same transaction, so a late accept loses
 *   even when the timeout job has not fired yet (I4);
 * - the guarded `UPDATE ... WHERE status = 'pending'` must touch exactly one
 *   row, and the order's `rider_id` is re-checked under its lock (I5).
 */

/** What accept needs from the app: Postgres, Redis and the timeout queue. */
export type AcceptDeps = {
  db: Pool;
  /** The app's normal Redis client, used for the SSE pub/sub events. */
  redis: Redis;
  /**
   * Queue carrying the offer-timeout jobs. After commit the accepted offer's
   * timeout job is removed; without this dep the removal is skipped (the job
   * itself is harmless once the offer is no longer pending).
   */
  offerTimeoutQueue?: Pick<Queue<OfferTimeoutJobData>, "remove">;
  /** Receives post-commit side-effect failures; they never fail the accept. */
  onError?: (error: unknown) => void;
};

/** Exact response contract of `POST /api/riders/:id/offers/:offerId/accept`. */
export type AcceptResult = { order_id: string; rider_id: string; delivery_id: string };

/** The offer fields the decision reads; `expired` comes from Postgres' clock. */
type LockedOffer = {
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  expired: boolean;
};

/** What one transaction decided, before any side effects are attempted. */
type Outcome =
  | { kind: "accepted"; orderId: string; deliveryId: string }
  | { kind: "error"; error: AppError };

/** Postgres unique-violation SQLSTATE. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

/** Mark a still-pending offer as expired; the guarded update is idempotent. */
async function markOffer(
  client: PoolClient,
  offerId: string,
  status: "expired" | "cancelled",
): Promise<void> {
  await client.query("UPDATE offers SET status = $2 WHERE id = $1 AND status = 'pending'", [
    offerId,
    status,
  ]);
}

/**
 * Run the accept decision inside the caller's transaction.
 *
 * Every refusal is returned (not thrown) together with the state change it
 * wants to persist, so the caller can COMMIT that marking before raising.
 */
async function acceptInTransaction(
  client: PoolClient,
  riderId: string,
  offerId: string,
): Promise<Outcome> {
  const locked = await client.query<LockedOffer>(
    `SELECT id, order_id, rider_id, status, expires_at <= now() AS expired
       FROM offers
      WHERE id = $1
      FOR UPDATE`,
    [offerId],
  );
  if (locked.rowCount === 0) {
    return {
      kind: "error",
      error: new AppError("NOT_FOUND", 404, "Offer not found", { offer_id: offerId }),
    };
  }
  const offer = locked.rows[0];
  // A rider only ever acts on its own offer; the same 404 for a mismatch
  // avoids leaking whether someone else's offer exists.
  if (offer.rider_id !== riderId) {
    return {
      kind: "error",
      error: new AppError("NOT_FOUND", 404, "Offer not found", { offer_id: offerId }),
    };
  }
  if (offer.status !== "pending") {
    return {
      kind: "error",
      error: new AppError("OFFER_ALREADY_HANDLED", 409, "Offer is no longer pending", {
        offer_id: offerId,
        status: offer.status,
      }),
    };
  }
  // I4: checked under the offer lock, so a delayed timeout job cannot let a
  // late accept through.
  if (offer.expired) {
    await markOffer(client, offerId, "expired");
    return {
      kind: "error",
      error: new AppError("OFFER_EXPIRED", 409, "Offer has expired", { offer_id: offerId }),
    };
  }

  // I2: serializes accepts per rider; the capacity count below then sees every
  // delivery committed by an earlier accept for this rider.
  const rider = await client.query<{ capacity: number }>(
    "SELECT capacity FROM riders WHERE id = $1 FOR UPDATE",
    [riderId],
  );
  if (rider.rowCount === 0) {
    return { kind: "error", error: new AppError("NOT_FOUND", 404, "Rider not found", { rider_id: riderId }) };
  }

  const active = await client.query<{ active: number }>(
    `SELECT count(*)::int AS active
       FROM deliveries
      WHERE rider_id = $1 AND status IN ('assigned', 'picked_up')`,
    [riderId],
  );
  if (active.rows[0].active >= rider.rows[0].capacity) {
    await markOffer(client, offerId, "expired");
    return {
      kind: "error",
      error: new AppError("RIDER_AT_CAPACITY", 409, "Rider is at capacity", {
        rider_id: riderId,
      }),
    };
  }

  // I5: the order is re-checked under its own lock.
  const orderRes = await client.query<{
    id: string;
    status: string;
    payment_status: string;
    rider_id: string | null;
  }>("SELECT id, status, payment_status, rider_id FROM orders WHERE id = $1 FOR UPDATE", [
    offer.order_id,
  ]);
  if (orderRes.rowCount === 0) {
    return {
      kind: "error",
      error: new AppError("NOT_FOUND", 404, "Order not found", { order_id: offer.order_id }),
    };
  }
  const order = orderRes.rows[0];
  if (order.rider_id !== null) {
    // Another accept (or an admin assignment) won: this offer can never be
    // accepted, so cancel it instead of leaving it pending.
    await markOffer(client, offerId, "cancelled");
    return {
      kind: "error",
      error: new AppError("CONFLICT", 409, "Order already has a rider", { order_id: order.id }),
    };
  }
  if (order.status !== "READY" || order.payment_status !== "paid") {
    return {
      kind: "error",
      error: new AppError("CONFLICT", 409, "Order is not ready for pickup", {
        order_id: order.id,
        status: order.status,
      }),
    };
  }

  // I3: the guard is the final word - only one transaction can flip pending.
  const accepted = await client.query(
    "UPDATE offers SET status = 'accepted' WHERE id = $1 AND status = 'pending'",
    [offerId],
  );
  if (accepted.rowCount !== 1) {
    return {
      kind: "error",
      error: new AppError("OFFER_ALREADY_HANDLED", 409, "Offer is no longer pending", {
        offer_id: offerId,
      }),
    };
  }

  // Batch bookkeeping, deliberately here and not in dispatch: dispatch only
  // creates an offer, so the second delivery row exists only after this
  // accept, and only now can both deliveries share a group. It runs under the
  // rider lock, so concurrent accepts for one rider cannot create two groups:
  // a second active delivery joins (or starts) the rider's batch group. A
  // rider with nothing active stays ungrouped. This never gates the accept:
  // capacity was already checked.
  let batchGroupId: string | null = null;
  if (active.rows[0].active > 0) {
    const existing = await client.query<{ batch_group_id: string | null }>(
      `SELECT batch_group_id FROM deliveries
        WHERE rider_id = $1 AND status IN ('assigned', 'picked_up')
        ORDER BY assigned_at
        LIMIT 1`,
      [riderId],
    );
    batchGroupId = existing.rows[0]?.batch_group_id ?? randomUUID();
    await client.query(
      `UPDATE deliveries SET batch_group_id = $2
        WHERE rider_id = $1 AND status IN ('assigned', 'picked_up')
          AND batch_group_id IS DISTINCT FROM $2`,
      [riderId, batchGroupId],
    );
  }

  const delivery = await client.query<{ id: string }>(
    `INSERT INTO deliveries (order_id, rider_id, status, batch_group_id)
     VALUES ($1, $2, 'assigned', $3) RETURNING id`,
    [order.id, riderId, batchGroupId],
  );
  await client.query(
    "UPDATE orders SET rider_id = $2, updated_at = now(), version = version + 1 WHERE id = $1",
    [order.id, riderId],
  );

  // Audit timeline + transactional outbox, in the same transaction as the
  // assignment: the events can never describe a state that did not commit.
  const deliveryId = delivery.rows[0].id;
  await appendTimelineEvent(client, order.id, "offer_accepted", {
    offer_id: offerId,
    rider_id: riderId,
    delivery_id: deliveryId,
  });
  await appendTimelineEvent(client, order.id, "rider_assigned", {
    rider_id: riderId,
    delivery_id: deliveryId,
  });
  await stageEvent(client, "offer.accepted", `${order.id}:offer.accepted:${offerId}`, {
    order_id: order.id,
    offer_id: offerId,
    rider_id: riderId,
    delivery_id: deliveryId,
  });
  await stageEvent(client, "rider.assigned", `${order.id}:rider.assigned:${offerId}`, {
    order_id: order.id,
    rider_id: riderId,
    delivery_id: deliveryId,
  });

  return { kind: "accepted", orderId: order.id, deliveryId };
}

/** Remove the accepted offer's delayed timeout job; no-op without the queue. */
async function removeTimeoutJob(deps: AcceptDeps, offerId: string): Promise<void> {
  if (!deps.offerTimeoutQueue) return;
  try {
    await deps.offerTimeoutQueue.remove(offerTimeoutJobId(offerId));
  } catch (error) {
    // The accept is committed; the timeout handler only expires pending
    // offers, so a leftover job is harmless.
    deps.onError?.(error);
  }
}

/**
 * Accept `offerId` for `riderId` atomically, then clean up its timeout job and
 * announce the assignment.
 *
 * Throws `404 NOT_FOUND` for an unknown offer or a rider mismatch,
 * `409 OFFER_ALREADY_HANDLED` for a non-pending offer, `409 OFFER_EXPIRED` for a
 * late accept, `409 RIDER_AT_CAPACITY` when the rider is full, and
 * `409 CONFLICT` when the order is assigned, not READY or unpaid.
 */
export async function acceptOffer(
  deps: AcceptDeps,
  riderId: string,
  offerId: string,
): Promise<AcceptResult> {
  const client = await deps.db.connect();
  let outcome: Outcome;
  try {
    await client.query("BEGIN");
    outcome = await acceptInTransaction(client, riderId, offerId);
    // Commit even a refusal: the expiry/cancellation marking must persist.
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // A delivery already exists for the order: the same 409 as an assigned order.
    if (isUniqueViolation(error)) {
      throw new AppError("CONFLICT", 409, "Order already has a delivery");
    }
    throw error;
  } finally {
    client.release();
  }

  if (outcome.kind === "error") throw outcome.error;

  await removeTimeoutJob(deps, offerId);
  // Publish the staged offer.accepted + rider.assigned events (relay in the
  // server, immediate drain in tests). Failures never fail the accept.
  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
  return { order_id: outcome.orderId, rider_id: riderId, delivery_id: outcome.deliveryId };
}
