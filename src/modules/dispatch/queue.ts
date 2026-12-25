import { Queue, type ConnectionOptions } from "bullmq";

/**
 * BullMQ wiring for dispatch.
 *
 * BullMQ owns its Redis connections: a `Worker` uses a blocking connection
 * (and must never share the application's normal Redis client), so every
 * queue/worker below is given connection options and lets BullMQ create and
 * duplicate its own clients from them.
 */

/** Queue carrying `dispatch` jobs (one per order). */
export const DISPATCH_QUEUE_NAME = "dispatch";
/** Queue carrying `offer-timeout` jobs (one per pending offer). */
export const OFFER_TIMEOUT_QUEUE_NAME = "offer-timeout";

export const DISPATCH_JOB_NAME = "dispatch";
export const OFFER_TIMEOUT_JOB_NAME = "offer-timeout";

/** Payload of a dispatch job: the order to try to offer. */
export type DispatchJobData = { orderId: string };
/** Payload of an offer-timeout job: the offer to expire. */
export type OfferTimeoutJobData = { offerId: string };

/**
 * Turn a `redis://` / `rediss://` URL into BullMQ connection options.
 *
 * BullMQ hands these to its own ioredis clients, so the app's shared client is
 * never reused for blocking commands.
 */
export function redisConnectionFromUrl(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  const db = url.pathname.replace(/^\//, "");
  return {
    host: url.hostname,
    port: url.port === "" ? 6379 : Number(url.port),
    ...(url.username === "" ? {} : { username: decodeURIComponent(url.username) }),
    ...(url.password === "" ? {} : { password: decodeURIComponent(url.password) }),
    ...(db === "" ? {} : { db: Number(db) }),
    ...(url.protocol === "rediss:" ? { tls: {} } : {}),
  };
}

/**
 * The per-order dispatch job id.
 *
 * The design documents `dispatch:<orderId>`, but BullMQ rejects custom ids
 * containing `:` unless they have exactly three segments (a legacy repeatable
 * job shape), so a constant third segment is appended. The id is still unique
 * per order, which is all duplicate-enqueue safety needs.
 */
export function dispatchJobId(orderId: string): string {
  return `dispatch:${orderId}:dispatch`;
}

/** Retry job id; the sequence makes each retry distinct from the last. */
export function dispatchRetryJobId(orderId: string, sequence: number): string {
  return `dispatch-retry:${orderId}:${sequence}`;
}

/** The per-offer timeout job id, with the same three-segment rule. */
export function offerTimeoutJobId(offerId: string): string {
  return `offer-timeout:${offerId}:timeout`;
}

/** Queue for dispatch jobs, on its own BullMQ-managed connection. */
export function createDispatchQueue(redisUrl: string): Queue<DispatchJobData> {
  return new Queue(DISPATCH_QUEUE_NAME, { connection: redisConnectionFromUrl(redisUrl) });
}

/** Queue for offer-timeout jobs, on its own BullMQ-managed connection. */
export function createOfferTimeoutQueue(redisUrl: string): Queue<OfferTimeoutJobData> {
  return new Queue(OFFER_TIMEOUT_QUEUE_NAME, {
    connection: redisConnectionFromUrl(redisUrl),
  });
}

/**
 * Enqueue a dispatch for one order.
 *
 * The deterministic job id makes a duplicate enqueue a no-op, which is what
 * lets the READY hook stay fire-and-forget and a READY re-post act as a retry.
 * Completed and failed jobs are removed so the same id can be enqueued again
 * later - a retained finished job would silently swallow the next dispatch.
 */
export async function enqueueDispatch(
  queue: Queue<DispatchJobData>,
  orderId: string,
  delayMs?: number,
): Promise<void> {
  await queue.add(
    DISPATCH_JOB_NAME,
    { orderId },
    {
      jobId: dispatchJobId(orderId),
      // JIT hold: a positive delay keeps the job scheduled until the rider
      // should leave for the restaurant. Zero/undefined dispatches now.
      ...(delayMs !== undefined && delayMs > 0 ? { delay: delayMs } : {}),
      removeOnComplete: true,
      removeOnFail: true,
      attempts: 3,
      backoff: { type: "exponential", delay: 1000 },
    },
  );
}
