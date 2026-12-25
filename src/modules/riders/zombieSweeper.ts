import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { isOnline } from "./presence.js";
import { appendTimelineEvent } from "../orders/timeline.js";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { enqueueDispatch, type DispatchJobData } from "../dispatch/queue.js";
import { createApproval } from "../approvals/manager.js";

/**
 * Zombie-rider dead-man switch.
 *
 * A rider whose 60 s presence key expired while carrying an order is a zombie:
 * their phone died, the app was killed, or they went dark. The sweeper finds
 * those riders and self-heals:
 *
 * - Pre-pickup (order ACCEPTED or READY): the assignment is revoked in one
 *   transaction (order rider cleared, delivery cancelled, pending offers
 *   cancelled), the timeline records `zombie_rider_revoked`, and a READY order
 *   is re-dispatched immediately. The dead rider is excluded from the retry by
 *   the offer history.
 * - Post-pickup (order PICKED_UP): the food is with the rider, so nothing is
 *   auto-cancelled. The order is flagged `at_risk`, an incident is opened, the
 *   customer's SSE stream gets `order_at_risk`, and a HITL force-cancel ticket
 *   is proposed for a human to confirm.
 */

/** What one sweep needs: Postgres, Redis, the dispatch queue, an error sink. */
export type ZombieSweeperDeps = {
  db: Pool;
  redis: Redis;
  dispatchQueue?: Queue<DispatchJobData>;
  onError?: (error: unknown) => void;
};

/** What one sweep did, for tests and the /ops view. */
export type ZombieAction =
  | { kind: "revoked"; orderId: string; riderId: string; deliveryId: string }
  | {
      kind: "at_risk";
      orderId: string;
      riderId: string;
      deliveryId: string;
      incidentId: string;
      approvalId: string | null;
    };

/** One active delivery joined with its order's status. */
type ActiveDeliveryRow = {
  delivery_id: string;
  order_id: string;
  rider_id: string;
  order_status: string;
};

/** Default sweep interval: a few seconds hides a dead phone quickly. */
const DEFAULT_SWEEP_MS = 5_000;

/**
 * Revoke a pre-pickup assignment whose rider went silent.
 * Returns null when the order changed under us or the rider came back.
 */
async function revokeZombie(
  deps: ZombieSweeperDeps,
  row: ActiveDeliveryRow,
): Promise<ZombieAction | null> {
  const client = await deps.db.connect();
  let revoked = false;
  try {
    await client.query("BEGIN");
    const order = await client.query<{ status: string; rider_id: string | null }>(
      "SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE",
      [row.order_id],
    );
    const current = order.rows[0];
    if (
      current === undefined ||
      current.rider_id !== row.rider_id ||
      (current.status !== "ACCEPTED" && current.status !== "READY")
    ) {
      await client.query("ROLLBACK");
      return null;
    }
    // Re-check presence under the lock: a ping may have arrived meanwhile.
    if (await isOnline(deps.redis, row.rider_id)) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query(
      "UPDATE orders SET rider_id = NULL, updated_at = now(), version = version + 1 WHERE id = $1",
      [row.order_id],
    );
    await client.query(
      "UPDATE deliveries SET status = 'cancelled' WHERE id = $1 AND status IN ('assigned', 'picked_up')",
      [row.delivery_id],
    );
    await client.query(
      "UPDATE offers SET status = 'cancelled' WHERE order_id = $1 AND rider_id = $2 AND status = 'pending'",
      [row.order_id, row.rider_id],
    );

    const at = new Date().toISOString();
    await appendTimelineEvent(client, row.order_id, "rider_heartbeat_lost", {
      rider_id: row.rider_id,
      delivery_id: row.delivery_id,
    });
    await appendTimelineEvent(client, row.order_id, "zombie_rider_revoked", {
      rider_id: row.rider_id,
      delivery_id: row.delivery_id,
      order_status: current.status,
    });
    await stageEvent(client, "order.event", `${row.order_id}:zombie.revoked:${row.delivery_id}`, {
      order_id: row.order_id,
      type: "zombie_rider_revoked",
      data: {
        order_id: row.order_id,
        rider_id: row.rider_id,
        delivery_id: row.delivery_id,
        at,
      },
    });
    await client.query("COMMIT");
    revoked = true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (!revoked) return null;

  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });

  // A READY order goes straight back to dispatch; the dead rider is excluded
  // by the offer history (they already have an offer row for this order).
  if (row.order_status === "READY" && deps.dispatchQueue) {
    try {
      await enqueueDispatch(deps.dispatchQueue, row.order_id);
    } catch (error) {
      deps.onError?.(error);
    }
  }
  return { kind: "revoked", orderId: row.order_id, riderId: row.rider_id, deliveryId: row.delivery_id };
}

/**
 * Flag a picked-up order whose rider went silent: at_risk + incident + SSE
 * warning + HITL force-cancel ticket. Nothing is cancelled automatically.
 */
async function markAtRisk(
  deps: ZombieSweeperDeps,
  row: ActiveDeliveryRow,
): Promise<ZombieAction | null> {
  const client = await deps.db.connect();
  let incidentId: string | null = null;
  try {
    await client.query("BEGIN");
    const order = await client.query<{ status: string; rider_id: string | null }>(
      "SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE",
      [row.order_id],
    );
    const current = order.rows[0];
    if (
      current === undefined ||
      current.rider_id !== row.rider_id ||
      current.status !== "PICKED_UP"
    ) {
      await client.query("ROLLBACK");
      return null;
    }
    if (await isOnline(deps.redis, row.rider_id)) {
      await client.query("ROLLBACK");
      return null;
    }
    const existing = await client.query<{ id: string }>(
      "SELECT id FROM incidents WHERE order_id = $1 AND kind = 'zombie_rider_picked_up' AND status = 'open' LIMIT 1",
      [row.order_id],
    );
    if ((existing.rowCount ?? 0) > 0) {
      await client.query("ROLLBACK");
      return null;
    }

    await client.query("UPDATE orders SET at_risk = true, updated_at = now() WHERE id = $1", [
      row.order_id,
    ]);
    const incident = await client.query<{ id: string }>(
      `INSERT INTO incidents (order_id, rider_id, kind, status, details)
       VALUES ($1, $2, 'zombie_rider_picked_up', 'open', $3::jsonb)
       RETURNING id`,
      [row.order_id, row.rider_id, JSON.stringify({ delivery_id: row.delivery_id })],
    );
    incidentId = incident.rows[0].id;

    const at = new Date().toISOString();
    await appendTimelineEvent(client, row.order_id, "rider_heartbeat_lost", {
      rider_id: row.rider_id,
      delivery_id: row.delivery_id,
    });
    await appendTimelineEvent(client, row.order_id, "order_at_risk", {
      rider_id: row.rider_id,
      incident_id: incidentId,
    });
    await appendTimelineEvent(client, row.order_id, "incident_opened", {
      incident_id: incidentId,
      kind: "zombie_rider_picked_up",
    });
    await stageEvent(client, "order.event", `${row.order_id}:order.at_risk:${incidentId}`, {
      order_id: row.order_id,
      type: "order_at_risk",
      data: {
        order_id: row.order_id,
        rider_id: row.rider_id,
        incident_id: incidentId,
        at_risk: true,
        at,
      },
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }

  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });

  // HITL: propose a force-cancel ticket for a human to confirm (never auto-cancel).
  let approvalId: string | null = null;
  try {
    const ticket = await createApproval(deps, {
      orderId: row.order_id,
      proposedBy: null,
      reason: "Rider heartbeat lost after pickup (zombie rider)",
    });
    approvalId = ticket.approval_id;
  } catch (error) {
    deps.onError?.(error);
  }

  return {
    kind: "at_risk",
    orderId: row.order_id,
    riderId: row.rider_id,
    deliveryId: row.delivery_id,
    incidentId: incidentId ?? "",
    approvalId,
  };
}

/**
 * One sweep: find active deliveries whose rider's presence key expired and
 * heal each one. Returns the actions taken.
 */
export async function sweepZombieRiders(deps: ZombieSweeperDeps): Promise<ZombieAction[]> {
  const active = await deps.db.query<ActiveDeliveryRow>(
    `SELECT d.id AS delivery_id, d.order_id, d.rider_id, o.status AS order_status
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
      WHERE d.status IN ('assigned', 'picked_up')
        AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
  );

  const actions: ZombieAction[] = [];
  for (const row of active.rows) {
    if (await isOnline(deps.redis, row.rider_id)) continue;
    const action =
      row.order_status === "PICKED_UP"
        ? await markAtRisk(deps, row)
        : await revokeZombie(deps, row);
    if (action !== null) actions.push(action);
  }
  return actions;
}

/**
 * Start the dead-man switch on an interval. The timer is `unref()`ed, a slow
 * sweep never overlaps the next tick, and a failed sweep is reported to
 * `onError` without stopping the interval. The returned function stops it.
 */
export function startZombieSweeper(
  deps: ZombieSweeperDeps,
  intervalMs: number = DEFAULT_SWEEP_MS,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepZombieRiders(deps)
      .catch((error: unknown) => deps.onError?.(error))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
