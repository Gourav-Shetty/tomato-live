import type { Queue } from "bullmq";
import type { Pool } from "pg";
import { DISPATCH_JOB_NAME, enqueueDispatch, type DispatchJobData } from "./queue.js";

/**
 * Reconciliation for lost dispatch enqueues.
 *
 * A READY order whose enqueue failed after the status change committed has no
 * job, no offer and no timer - nothing would ever pick it up. This sweep finds
 * those orders and enqueues them again with the same per-order job id, so it
 * can never duplicate a dispatch that is already queued.
 */

/** Everything one sweep needs: Postgres, the dispatch queue, an error sink. */
export type ReconcilerDeps = {
  db: Pool;
  dispatchQueue: Queue<DispatchJobData>;
  onError?: (error: unknown) => void;
};

/** One sweep handles at most this many orders; the next sweep gets the rest. */
const RECONCILE_LIMIT = 100;
/** Default sweep interval; a few seconds is enough to hide a failed enqueue. */
const DEFAULT_INTERVAL_MS = 10_000;

/**
 * Order ids with a dispatch job still waiting, active or scheduled.
 *
 * Retry jobs carry their own increasing ids, so a single `getJob` on the
 * per-order id would miss them; scanning the live jobs covers both.
 */
async function liveDispatchOrderIds(queue: Queue<DispatchJobData>): Promise<Set<string>> {
  const jobs = await queue.getJobs(["wait", "active", "delayed", "prioritized"]);
  const orderIds = new Set<string>();
  for (const job of jobs) {
    if (job?.name === DISPATCH_JOB_NAME) orderIds.add(job.data.orderId);
  }
  return orderIds;
}

/**
 * Enqueue dispatch for every READY, paid, unassigned order that has no live
 * pending offer and no live dispatch job. Returns the ids it enqueued.
 *
 * A pending offer past its expiry counts as absent: `dispatchOrder` expires it
 * under the order lock, so the order is recoverable instead of stuck.
 */
export async function reconcileReadyOrders(deps: ReconcilerDeps): Promise<string[]> {
  const ready = await deps.db.query<{ id: string }>(
    `SELECT o.id
       FROM orders o
      WHERE o.status = 'READY'
        AND o.payment_status = 'paid'
        AND o.rider_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM offers f
           WHERE f.order_id = o.id AND f.status = 'pending' AND f.expires_at > now()
        )
      ORDER BY o.created_at
      LIMIT $1`,
    [RECONCILE_LIMIT],
  );
  if ((ready.rowCount ?? 0) === 0) return [];

  const scheduled = await liveDispatchOrderIds(deps.dispatchQueue);
  const enqueued: string[] = [];
  for (const row of ready.rows) {
    if (scheduled.has(row.id)) continue;
    await enqueueDispatch(deps.dispatchQueue, row.id);
    enqueued.push(row.id);
  }
  return enqueued;
}

/**
 * Start the reconciler on an interval. The timer is `unref()`ed so it never
 * keeps the process alive, a slow sweep never overlaps the next tick, and a
 * failed sweep is reported to `onError` without stopping the interval. The
 * returned function stops it.
 */
export function startDispatchReconciler(
  deps: ReconcilerDeps,
  intervalMs = DEFAULT_INTERVAL_MS,
): () => void {
  let reconciling = false;
  const timer = setInterval(() => {
    if (reconciling) return;
    reconciling = true;
    reconcileReadyOrders(deps)
      .catch((error: unknown) => deps.onError?.(error))
      .finally(() => {
        reconciling = false;
      });
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
