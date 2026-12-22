import { randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool, PoolClient } from "pg";
import { onlineKey, RIDERS_GEO_KEY } from "../riders/presence.js";
import { haversineMeters, type LatLng } from "../tracking/eta.js";
import { publishEvent } from "../tracking/pubsub.js";
import { cellKey, computeSurge, rankCandidates } from "./surge.js";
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

/** A batched pickup must be this close to the rider's current route. */
export const BATCH_MAX_RESTAURANT_KM = 1.5;
/** A batch stop may add at most this much distance to the current route. */
export const BATCH_MAX_DETOUR_KM = 2;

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

/** The stores a batch decision reads; the dispatch transaction client qualifies. */
export type BatchDeps = { db: PoolClient; redis: Redis };

/** The order a batch decision is for: its identity and pickup point. */
export type BatchOrder = { id: string; restaurant: LatLng };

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

/** Where a rider is right now, or `null` when Redis has no GEO entry. */
async function riderPosition(redis: Redis, riderId: string): Promise<LatLng | null> {
  const positions = await redis.geopos(RIDERS_GEO_KEY, riderId);
  const geo = positions[0];
  if (geo === undefined || geo === null) return null;
  // GEO coordinates come back as [longitude, latitude] strings.
  const lng = Number(geo[0]);
  const lat = Number(geo[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

/** The delivery point of the rider's most recent active order, if it has one. */
async function activeRouteTarget(client: PoolClient, riderId: string): Promise<LatLng | null> {
  const res = await client.query<{ delivery_lat: number | null; delivery_lng: number | null }>(
    `SELECT o.delivery_lat, o.delivery_lng
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
      WHERE d.rider_id = $1
        AND d.status IN ('assigned', 'picked_up')
        AND o.delivery_lat IS NOT NULL
        AND o.delivery_lng IS NOT NULL
      ORDER BY d.assigned_at DESC
      LIMIT 1`,
    [riderId],
  );
  const row = res.rows[0];
  if (row === undefined || row.delivery_lat === null || row.delivery_lng === null) return null;
  return { lat: row.delivery_lat, lng: row.delivery_lng };
}

/**
 * Pick a rider already carrying a delivery that the new order fits onto.
 *
 * A candidate must be online, have no pending offer, have not been tried for
 * this order, keep a free slot, and already carry something. Its route
 * position is its live GEO position when available, otherwise the delivery
 * point of its active order; the new restaurant must sit within
 * `BATCH_MAX_RESTAURANT_KM` and the insertion cost (the extra distance the
 * stop adds to rider -> current stop) must stay under `BATCH_MAX_DETOUR_KM`.
 *
 * This only decides whom to offer; capacity is still enforced at accept, so a
 * stale count here can never overfill a rider.
 */
export async function findBatchCandidate(
  deps: BatchDeps,
  order: BatchOrder,
  candidates: string[],
): Promise<string | null> {
  if (candidates.length === 0) return null;

  // Presence is a TTL key: batched EXISTS, one round trip for every candidate.
  const presence = await deps.redis.mget(candidates.map(onlineKey));
  const online = candidates.filter((_, index) => presence[index] !== null);
  if (online.length === 0) return null;

  const facts = await deps.db.query<RiderFacts>(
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
    [order.id, online],
  );

  let best: { riderId: string; restaurantKm: number } | null = null;
  for (const rider of facts.rows) {
    if (rider.has_pending_offer || rider.already_tried) continue;
    // Batching needs something already on the route and room for one more.
    if (rider.active === 0 || rider.active >= rider.capacity) continue;

    const position = await riderPosition(deps.redis, rider.id);
    const target = await activeRouteTarget(deps.db, rider.id);
    const from = position ?? target;
    if (from === null) continue; // No GEO position and no delivery point: unknowable.

    const restaurantKm = haversineMeters(from, order.restaurant) / 1000;
    if (restaurantKm > BATCH_MAX_RESTAURANT_KM) continue;

    // Insertion cost: riding via the new pickup instead of straight to the
    // current stop. With no known stop it degenerates to the round trip.
    const to = target ?? from;
    const detourKm = Math.max(
      0,
      (haversineMeters(from, order.restaurant) +
        haversineMeters(order.restaurant, to) -
        haversineMeters(from, to)) /
        1000,
    );
    if (detourKm > BATCH_MAX_DETOUR_KM) continue;

    // Several riders may fit; prefer the one closest to the new pickup.
    if (best === null || restaurantKm < best.restaurantKm) {
      best = { riderId: rider.id, restaurantKm };
    }
  }
  return best?.riderId ?? null;
}

/**
 * Pick the rider with the best effective distance among those that are
 * online, have no pending offer, have a free slot, and have not already been
 * tried for this order. `candidateIds` comes from GEOSEARCH.
 *
 * Distance is straight-line from the restaurant, but the sort key is
 * `rankCandidate(distance, surge) = distance / surge`: a rider in a scarcer
 * (higher-surge) cell counts as closer. Ties keep the GEO index's nearest-first
 * order because the sort is stable.
 */
async function pickRider(
  client: PoolClient,
  redis: Redis,
  orderId: string,
  candidateIds: string[],
  restaurant: LatLng,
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

  const eligible: string[] = [];
  for (const riderId of online) {
    const rider = byId.get(riderId);
    if (rider === undefined) continue;
    if (rider.has_pending_offer) continue;
    if (rider.already_tried) continue;
    if (rider.active >= rider.capacity) continue;
    // A rider already carrying work is only reachable through the batch path,
    // which applies the route-fit gate; the free-rider path stays free riders.
    if (rider.active > 0) continue;
    eligible.push(riderId);
  }
  if (eligible.length <= 1) return eligible[0] ?? null;

  // GEOSEARCH returns ids only, so fetch the positions once: they give each
  // candidate's distance from the restaurant and the cell whose surge ranks it.
  const positions = await redis.geopos(RIDERS_GEO_KEY, ...eligible);
  const now = new Date();
  const located: Array<{ riderId: string; point: LatLng }> = [];
  for (let index = 0; index < eligible.length; index += 1) {
    const geo = positions[index];
    if (geo === null || geo === undefined) continue;
    // GEO coordinates come back as [longitude, latitude] strings.
    const point = { lat: Number(geo[1]), lng: Number(geo[0]) };
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) continue;
    located.push({ riderId: eligible[index], point });
  }

  // This runs while planDispatch holds the order row lock, so it must not be a
  // sequential storm of Redis round trips: memoize by cell, one computation
  // per distinct cell, and resolve all cells concurrently.
  const cells = new Map<string, LatLng>();
  for (const { point } of located) {
    const key = cellKey(point);
    if (!cells.has(key)) cells.set(key, point);
  }
  const surgeByCell = new Map(
    await Promise.all(
      [...cells].map(
        async ([key, cell]) => [key, await computeSurge({ redis }, cell, now)] as const,
      ),
    ),
  );

  const ranked = located.map(({ riderId, point }) => ({
    riderId,
    distanceMeters: haversineMeters(restaurant, point),
    surge: surgeByCell.get(cellKey(point)) ?? 1,
  }));
  return rankCandidates(ranked)[0]?.riderId ?? null;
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

  // Batch first: a rider already carrying a nearby delivery is a better
  // offer than a free rider, because the extra stop is almost on the way.
  // Only riders with active deliveries are batch candidates; the route-fit
  // check inside rejects any order that is not actually on their way.
  const carrying = await client.query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM deliveries
      WHERE status IN ('assigned', 'picked_up')`,
  );
  let riderId = await findBatchCandidate(
    { db: client, redis: deps.redis },
    {
      id: order.id,
      restaurant: { lat: order.restaurant_lat, lng: order.restaurant_lng },
    },
    carrying.rows.map((row) => row.rider_id),
  );

  if (riderId === null) {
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

    riderId = await pickRider(client, deps.redis, orderId, candidates, {
      lat: order.restaurant_lat,
      lng: order.restaurant_lng,
    });
  }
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
