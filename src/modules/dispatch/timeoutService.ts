import { Worker } from "bullmq";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { appendTimelineEvent } from "../orders/timeline.js";
import {
  enqueueDispatch,
  OFFER_TIMEOUT_JOB_NAME,
  OFFER_TIMEOUT_QUEUE_NAME,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "./queue.js";
import { workerConnection } from "./worker.js";

/**
 * Offer timeout consumer.
 *
 * The timeout job is only a timer; the decision lives in one guarded UPDATE:
 * `WHERE status = 'pending'` means an offer that was accepted (or already
 * expired, cancelled, declined) is never touched, no matter how late the job
 * fires. Accept independently refuses an offer past `expires_at` (I4), so a
 * late accept loses even while this job is still delayed.
 */

/** What one timeout run needs: Postgres, Redis, the dispatch queue, an error sink. */
export type OfferTimeoutDeps = {
  db: Pool;
  /** The app's normal (non-blocking) Redis client, used for the pub/sub event. */
  redis: Redis;
  /** Where an expired offer's order is re-queued for another dispatch attempt. */
  dispatchQueue: Queue<DispatchJobData>;
  /** Receives post-commit side-effect failures; they never fail the job. */
  onError?: (error: unknown) => void;
};

/** The worker needs the timeout deps plus the Redis URL for its own connection. */
export type OfferTimeoutWorkerDeps = OfferTimeoutDeps & { redisUrl: string };

/** Outcome of one timeout run. */
export type OfferTimeoutResult = "expired" | "noop";

/** The parts of a BullMQ job the processor reads; keeps it callable in tests. */
export type OfferTimeoutJobLike = { name: string; data: OfferTimeoutJobData };

/** The expired offer's keys, returned only when the guarded update won. */
type ExpiredOffer = { order_id: string; rider_id: string };

/** Re-enqueue dispatch for an order that is still READY and unassigned. */
async function redispatchIfEligible(deps: OfferTimeoutDeps, orderId: string): Promise<void> {
  const order = await deps.db.query<{ status: string; rider_id: string | null }>(
    "SELECT status, rider_id FROM orders WHERE id = $1",
    [orderId],
  );
  const row = order.rows[0];
  if (row === undefined || row.status !== "READY" || row.rider_id !== null) return;

  try {
    // The per-order job id makes this a no-op when a dispatch is already queued.
    await enqueueDispatch(deps.dispatchQueue, orderId);
  } catch (error) {
    // The expiry is already committed and the order is still READY, so the
    // reconciler sweep will enqueue it again; a Redis blip must not fail the job.
    deps.onError?.(error);
  }
}

/**
 * Expire one pending offer.
 *
 * Returns `"expired"` only when this call actually flipped the offer from
 * pending; any other state (accepted, already expired, unknown id) is
 * `"noop"`. After a successful flip, `offer_expired` is published and the
 * order is re-dispatched when it is still READY and unassigned.
 */
export async function handleOfferTimeout(
  deps: OfferTimeoutDeps,
  offerId: string,
): Promise<OfferTimeoutResult> {
  // The guarded UPDATE, the timeline row and the outbox event commit together:
  // an expired offer can never exist without its audit trail and notification.
  const client = await deps.db.connect();
  let expiredRow: ExpiredOffer | null = null;
  try {
    await client.query("BEGIN");
    const expired = await client.query<ExpiredOffer>(
      `UPDATE offers SET status = 'expired'
        WHERE id = $1 AND status = 'pending'
        RETURNING order_id, rider_id`,
      [offerId],
    );
    if (expired.rowCount === 1) {
      expiredRow = expired.rows[0];
      await appendTimelineEvent(client, expiredRow.order_id, "offer_expired", {
        offer_id: offerId,
        rider_id: expiredRow.rider_id,
      });
      await stageEvent(client, "offer.expired", `${expiredRow.order_id}:offer.expired:${offerId}`, {
        order_id: expiredRow.order_id,
        offer_id: offerId,
        rider_id: expiredRow.rider_id,
      });
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (expiredRow === null) return "noop";

  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
  await redispatchIfEligible(deps, expiredRow.order_id);
  return "expired";
}

/** Processor for one job from the `offer-timeout` queue. */
export async function processOfferTimeoutJob(
  deps: OfferTimeoutDeps,
  job: OfferTimeoutJobLike,
): Promise<OfferTimeoutResult | undefined> {
  if (job.name !== OFFER_TIMEOUT_JOB_NAME) return undefined;
  return handleOfferTimeout(deps, job.data.offerId);
}

/**
 * Create the offer-timeout worker.
 *
 * Like the dispatch worker, BullMQ manages this worker's own blocking
 * connection from connection options (never the app's normal Redis client),
 * and connection/job failures are reported to `onError`.
 */
export function createOfferTimeoutWorker(
  deps: OfferTimeoutWorkerDeps,
): Worker<OfferTimeoutJobData, OfferTimeoutResult | undefined> {
  const worker = new Worker<OfferTimeoutJobData, OfferTimeoutResult | undefined>(
    OFFER_TIMEOUT_QUEUE_NAME,
    (job) => processOfferTimeoutJob(deps, job),
    { connection: workerConnection(deps.redisUrl) },
  );
  worker.on("error", (error) => deps.onError?.(error));
  worker.on("failed", (_job, error) => deps.onError?.(error));
  return worker;
}
