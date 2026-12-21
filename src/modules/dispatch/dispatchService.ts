import { randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool, PoolClient } from "pg";
import { onlineKey, RIDERS_GEO_KEY } from "../riders/presence.js";
import {
  DISPATCH_JOB_NAME,
  dispatchRetryJobId,
  OFFER_TIMEOUT_JOB_NAME,
  offerTimeoutJobId,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "./queue.js";

/**
 * The dispatch algorithm: offer a READY, paid, unassigned order to the nearest
 * online rider with free capacity, or schedule a retry when nobody is around.
 *
 * Correctness is Postgres-first: the order row is locked for the whole
 * decision, so two dispatches for one order serialize, and the partial unique
 * index `one_pending_offer_per_order` is the final guard if they ever do not.
 * Redis only ranks candidates and carries presence.
 */

/** Outcome of one dispatch attempt. */
export type DispatchResult = "offered" | "no_rider" | "skipped";

/** Everything one dispatch needs: Postgres, Redis, the queues and tuning. */
export type DispatchDeps = {
  db: Pool;
  /** The app's normal (non-blocking) Redis client for GEO, presence and pub/sub. */
  redis: Redis;
  dispatchQueue: Queue<DispatchJobData>;
  offerTimeoutQueue: Queue<OfferTimeoutJobData>;
  /** Offer lifetime in milliseconds (`OFFER_TIMEOUT_MS`). */
  offerTimeoutMs: number;
  /** Search radius around the restaurant; the spec default is 5 km. */
  radiusKm?: number;
  /** Delay before re-dispatching when no rider was available. */
  retryDelayMs?: number;
  /** Receives background failures that must not fail the dispatch itself. */
  onError?: (error: unknown) => void;
};

const DEFAULT_RADIUS_KM = 5;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const GEO_CANDIDATE_COUNT = 50;
/** Retry sequence keys are disposable; one day is far longer than an order. */
const RETRY_SEQUENCE_TTL_SEC = 86_400;

/** The order fields the decision reads, joined with the restaurant position. */
type LockedOrder = {
  id: string;
  status: string;
  payment_status: string;
  rider_id: string | null;
  restaurant_lat: number;
  restaurant_lng: number;
};

/** Per-candidate facts from Postgres, aligned with the GEO ranking. */
type RiderFacts = {
  id: string;
  capacity: number;
  active: number;
  has_pending_offer: boolean;
  already_tried: boolean;
};

/** What one run decided, before any side effects are attempted. */
type Decision =
  | { kind: "skipped" }
  | { kind: "no_rider" }
  | { kind: "offered"; offerId: string; riderId: string; expiresAt: Date };

/** Postgres unique-violation SQLSTATE. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

/**
 * Pick the nearest rider that is online, has no pending offer, has a free
 * slot, and has not already been tried for this order. `candidateIds` comes
 * from GEOSEARCH, so it is already nearest-first.
 */
async function pickRider(
  client: PoolClient,
  redis: Redis,
  orderId: string,
  candidateIds: string[],
): Promise<string | null> {
  if (candidateIds.length === 0) return null;

  // Presence is a TTL key: batched EXISTS, one round trip for every candidate.
  // An expired key means offline even when the rider is still in the GEO index.
  const presence = await redis.mget(candidateIds.map(onlineKey));
  const online = candidateIds.filter((_, index) => presence[index] !== null);
  if (online.length === 0) return null;

  // One query for every candidate's capacity, active deliveries, pending offer
  // and offer history for this order.
  const facts = await client.query<RiderFacts>(
    `SELECT r.id,
            r.capacity,
            (SELECT count(*) FROM deliveries d
              WHERE d.rider_id = r.id AND d.status IN ('assigned', 'picked_up'))::int AS active,
            EXISTS (SELECT 1 FROM offers o
                     WHERE o.rider_id = r.id AND o.status = 'pending') AS has_pending_offer,
            EXISTS (SELECT 1 FROM offers o
                     WHERE o.order_id = $1 AND o.rider_id = r.id) AS already_tried
       FROM riders r
      WHERE r.id = ANY($2::uuid[])`,
    [orderId, online],
  );
  const byId = new Map(facts.rows.map((row) => [row.id, row]));

  for (const riderId of online) {
    const rider = byId.get(riderId);
    if (rider === undefined) continue;
    if (rider.has_pending_offer) continue;
    if (rider.already_tried) continue;
    if (rider.active >= rider.capacity) continue;
    return riderId;
  }
  return null;
}

/**
 * Decide (and insert the offer) inside the caller's transaction. Holds the
 * order row lock from the first statement to COMMIT.
 */
async function planDispatch(
  client: PoolClient,
  deps: DispatchDeps,
  orderId: string,
): Promise<Decision> {
  const locked = await client.query<LockedOrder>(
    `SELECT o.id, o.status, o.payment_status, o.rider_id,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = $1
      FOR UPDATE OF o`,
    [orderId],
  );
  // A stale job for a deleted order is a no-op, not an error.
  if (locked.rowCount === 0) return { kind: "skipped" };

  const order = locked.rows[0];
  if (
    order.status !== "READY" ||
    order.payment_status !== "paid" ||
    order.rider_id !== null
  ) {
    return { kind: "skipped" };
  }

  // A pending offer can outlive its timeout job (crash between commit and
  // enqueue, a lost delayed job, a failed job). Expire stale rows here, under
  // the order lock, or they would block this order forever: the pending check
  // below and the partial unique index would both refuse a replacement.
  // Accept already refuses an offer past `expires_at` (I4), so expiring is the
  // truthful state. SKIP LOCKED avoids waiting on an accept in progress.
  await client.query(
    `UPDATE offers SET status = 'expired'
      WHERE id IN (
        SELECT id FROM offers
         WHERE order_id = $1 AND status = 'pending' AND expires_at <= now()
         FOR UPDATE SKIP LOCKED
      )`,
    [orderId],
  );

  const pending = await client.query(
    "SELECT 1 FROM offers WHERE order_id = $1 AND status = 'pending' LIMIT 1",
    [orderId],
  );
  if ((pending.rowCount ?? 0) > 0) return { kind: "skipped" };

  const radiusKm = deps.radiusKm ?? DEFAULT_RADIUS_KM;
  const rawCandidates = await deps.redis.geosearch(
    RIDERS_GEO_KEY,
    "FROMLONLAT",
    order.restaurant_lng,
    order.restaurant_lat,
    "BYRADIUS",
    radiusKm,
    "km",
    "ASC",
    "COUNT",
    GEO_CANDIDATE_COUNT,
  );
  const candidates = (rawCandidates as unknown[]).map((member) => String(member));

  const riderId = await pickRider(client, deps.redis, orderId, candidates);
  if (riderId === null) return { kind: "no_rider" };

  const offerId = randomUUID();
  const inserted = await client.query<{ expires_at: Date }>(
    `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
     VALUES ($1, $2, $3, 'pending', now() + ($4::int * interval '1 millisecond'))
     RETURNING expires_at`,
    [offerId, orderId, riderId, deps.offerTimeoutMs],
  );

  return { kind: "offered", offerId, riderId, expiresAt: inserted.rows[0].expires_at };
}

/**
 * Publish one JSON event to several channels in a single Redis pipeline.
 *
 * Shared by dispatch and accept so both speak the same pub/sub mechanism the
 * SSE layer reads. Failures go to `onError` and are never thrown: the database
 * change is already committed, so a lost notification must not fail the
 * request.
 */
export async function publishEvent(
  redis: Redis,
  channels: string[],
  payload: Record<string, unknown>,
  onError?: (error: unknown) => void,
): Promise<void> {
  const message = JSON.stringify(payload);
  try {
    const pipeline = redis.pipeline();
    for (const channel of channels) pipeline.publish(channel, message);
    const results = await pipeline.exec();
    if (results) {
      for (const [error] of results) {
        if (error) throw error;
      }
    }
  } catch (error) {
    onError?.(error);
  }
}

/** Publish `offer_created` to the order and rider channels the SSE layer reads. */
async function publishOfferCreated(
  deps: DispatchDeps,
  orderId: string,
  offer: { offerId: string; riderId: string; expiresAt: Date },
): Promise<void> {
  // The offer is already committed; a lost notification only delays the
  // rider, who can still see it via GET /api/riders/:id/offers.
  await publishEvent(
    deps.redis,
    [`order:${orderId}`, `rider:${offer.riderId}`],
    {
      type: "offer_created",
      order_id: orderId,
      offer_id: offer.offerId,
      rider_id: offer.riderId,
      expires_at: offer.expiresAt.toISOString(),
    },
    deps.onError,
  );
}

/**
 * Schedule another dispatch attempt in the future.
 *
 * The sequence comes from Redis INCR so each retry has its own job id; with a
 * fixed id a still-delayed retry would swallow the next one.
 */
async function enqueueRetry(deps: DispatchDeps, orderId: string): Promise<void> {
  const sequenceKey = `dispatch:retry-seq:${orderId}`;
  const sequence = await deps.redis.incr(sequenceKey);
  if (sequence === 1) {
    await deps.redis.expire(sequenceKey, RETRY_SEQUENCE_TTL_SEC);
  }
  await deps.dispatchQueue.add(
    DISPATCH_JOB_NAME,
    { orderId },
    {
      delay: deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      jobId: dispatchRetryJobId(orderId, sequence),
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

/**
 * The timeout job is what eventually expires the offer. If it cannot be
 * scheduled, expire the offer now instead: leaving it pending would block
 * every later dispatch for the order forever.
 */
async function recoverUnscheduledTimeout(
  deps: DispatchDeps,
  orderId: string,
  offerId: string,
  error: unknown,
): Promise<void> {
  deps.onError?.(error);
  try {
    await deps.db.query(
      "UPDATE offers SET status = 'expired' WHERE id = $1 AND status = 'pending'",
      [offerId],
    );
    await enqueueRetry(deps, orderId);
  } catch (recoveryError) {
    deps.onError?.(recoveryError);
  }
}

/**
 * Run one dispatch for `orderId`.
 *
 * Returns `"skipped"` when the order is not dispatchable (stale job, already
 * assigned, unpaid, or an offer is pending), `"no_rider"` when nobody in range
 * qualifies (a retry is scheduled), and `"offered"` when a rider got an offer.
 */
export async function dispatchOrder(
  deps: DispatchDeps,
  orderId: string,
): Promise<DispatchResult> {
  const client = await deps.db.connect();
  let decision: Decision;
  try {
    await client.query("BEGIN");
    decision = await planDispatch(client, deps, orderId);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // Another offer won the unique index: this dispatch has nothing to do.
    if (isUniqueViolation(error)) return "skipped";
    throw error;
  } finally {
    client.release();
  }

  if (decision.kind === "skipped") return "skipped";

  if (decision.kind === "no_rider") {
    await enqueueRetry(deps, orderId);
    return "no_rider";
  }

  await publishOfferCreated(deps, orderId, decision);
  try {
    await deps.offerTimeoutQueue.add(
      OFFER_TIMEOUT_JOB_NAME,
      { offerId: decision.offerId },
      {
        delay: deps.offerTimeoutMs,
        jobId: offerTimeoutJobId(decision.offerId),
        removeOnComplete: true,
        removeOnFail: true,
        // A one-shot timer that dies on a transient Redis error would leave a
        // pending offer behind; retry a few times before giving up. Stale rows
        // are also expired lazily by the next dispatch, as a last resort.
        attempts: 3,
        backoff: { type: "exponential", delay: 1000 },
      },
    );
  } catch (error) {
    await recoverUnscheduledTimeout(deps, orderId, decision.offerId, error);
  }
  return "offered";
}
