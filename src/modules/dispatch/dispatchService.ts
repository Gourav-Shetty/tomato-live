import { randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool, PoolClient } from "pg";
import { onlineKey, RIDERS_GEO_KEY } from "../riders/presence.js";
import { AVG_SPEED_MPS, haversineMeters, type LatLng } from "../tracking/eta.js";
import { getRoadDuration, OSRM_DISABLED, type OsrmConfig } from "../tracking/osrm.js";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { appendTimelineEvent, appendTimelineStandalone } from "../orders/timeline.js";
import {
  computeH3Surge,
  DEFAULT_H3_RESOLUTION,
  h3CellFor,
  h3Disk,
  h3RingRadiusKm,
  h3RidersInCells,
} from "./h3.js";
import { rankCandidates } from "./surge.js";
import {
  DISPATCH_JOB_NAME,
  dispatchRetryJobId,
  OFFER_TIMEOUT_JOB_NAME,
  offerTimeoutJobId,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "./queue.js";

/**
 * The dispatch algorithm: offer a READY, paid, unassigned order to the best
 * online rider with free capacity, or schedule a retry when nobody is around.
 *
 * Spatial brain: riders and orders are indexed in H3 hexagons (resolution 8).
 * Candidates are found by expanding outward ring by ring (`gridDisk`) and
 * filtered by exact haversine distance, then ranked by `distance / surge`
 * where surge is the live H3 hex ratio (demand / supply in the cell + ring-1
 * neighbours). When OSRM is configured the ranking distance is the road
 * duration instead of the straight line. Riders already carrying a nearby
 * delivery are considered first (batch fit, then almost-free returning-rider
 * lookahead).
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
  /** Legacy fixed radius; kept for callers that still pass it. */
  radiusKm?: number;
  /** Expanding k-ring search: first radius tried (km). */
  initialRadiusKm?: number;
  /** Expanding k-ring search: largest radius tried (km). */
  maxRadiusKm?: number;
  /** Expanding k-ring search: radius increment (km). */
  radiusStepKm?: number;
  /** H3 resolution for the hex index (default 8). */
  h3Resolution?: number;
  /** Alpha in the H3 surge formula (default 0.5). */
  h3SurgeAlpha?: number;
  /** Optional OSRM road-network config for candidate scoring. */
  osrm?: OsrmConfig;
  /** Returning-rider lookahead: max remaining drop-off time (seconds). */
  returningLookaheadSec?: number;
  /** Returning-rider lookahead: max drop-off -> restaurant distance (km). */
  returningMaxKm?: number;
  /** Delay before re-dispatching when no rider was available. */
  retryDelayMs?: number;
  /** Receives background failures that must not fail the dispatch itself. */
  onError?: (error: unknown) => void;
};

const DEFAULT_INITIAL_RADIUS_KM = 2;
const DEFAULT_MAX_RADIUS_KM = 10;
const DEFAULT_RADIUS_STEP_KM = 2;
const DEFAULT_RETURNING_LOOKAHEAD_SEC = 120;
const DEFAULT_RETURNING_MAX_KM = 1.5;
const DEFAULT_RETRY_DELAY_MS = 5_000;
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

/** Per-candidate facts from Postgres, aligned with the ranking. */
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

/** Only real rider ids can be looked up in Postgres (the H3 ZSETs may hold junk). */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

/** The drop-off of the rider's most recent picked-up delivery, if any. */
async function pickedUpDropoff(client: PoolClient, riderId: string): Promise<LatLng | null> {
  const res = await client.query<{ delivery_lat: number | null; delivery_lng: number | null }>(
    `SELECT o.delivery_lat, o.delivery_lng
       FROM deliveries d
       JOIN orders o ON o.id = d.order_id
      WHERE d.rider_id = $1
        AND d.status = 'picked_up'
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

/** Candidate facts for a set of rider ids in one query. */
async function loadRiderFacts(
  db: PoolClient,
  orderId: string,
  riderIds: string[],
): Promise<RiderFacts[]> {
  const facts = await db.query<RiderFacts>(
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
    [orderId, riderIds],
  );
  return facts.rows;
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
  const online = candidates.filter((_, index) => presence[index] !== null && UUID_RE.test(candidates[index]));
  if (online.length === 0) return null;

  const facts = await loadRiderFacts(deps.db, order.id, online);

  let best: { riderId: string; restaurantKm: number } | null = null;
  for (const rider of facts) {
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
 * Almost-free rider lookahead: a rider who has already picked up food and is
 * about to finish a drop-off near the new restaurant can take the new order
 * with almost no extra first-mile cost.
 *
 * Candidate when the remaining drop-off time is within `lookaheadSec` and the
 * drop-off is within `maxKm` of the new restaurant; the best is the lowest
 * `remaining travel + drop-off -> restaurant` distance.
 */
export async function findReturningCandidate(
  deps: BatchDeps,
  order: BatchOrder,
  candidates: string[],
  options: { lookaheadSec: number; maxKm: number },
): Promise<string | null> {
  if (candidates.length === 0 || options.lookaheadSec <= 0 || options.maxKm <= 0) return null;

  const presence = await deps.redis.mget(candidates.map(onlineKey));
  const online = candidates.filter((_, index) => presence[index] !== null && UUID_RE.test(candidates[index]));
  if (online.length === 0) return null;

  const facts = await loadRiderFacts(deps.db, order.id, online);
  let best: { riderId: string; effectiveKm: number } | null = null;
  for (const rider of facts) {
    if (rider.has_pending_offer || rider.already_tried) continue;
    if (rider.active === 0 || rider.active >= rider.capacity) continue;

    const position = await riderPosition(deps.redis, rider.id);
    if (position === null) continue;
    const dropoff = await pickedUpDropoff(deps.db, rider.id);
    if (dropoff === null) continue;

    const remainingSec = haversineMeters(position, dropoff) / AVG_SPEED_MPS;
    if (remainingSec > options.lookaheadSec) continue;
    const dropoffToRestaurantKm = haversineMeters(dropoff, order.restaurant) / 1000;
    if (dropoffToRestaurantKm > options.maxKm) continue;

    const effectiveKm = (remainingSec * AVG_SPEED_MPS) / 1000 + dropoffToRestaurantKm;
    if (best === null || effectiveKm < best.effectiveKm) {
      best = { riderId: rider.id, effectiveKm };
    }
  }
  return best?.riderId ?? null;
}

/** Options that shape how free riders are ranked. */
type PickOptions = {
  /** Exact-distance filter: candidates farther than this are ignored. */
  maxDistanceMeters?: number;
  h3Resolution?: number;
  h3SurgeAlpha?: number;
  osrm?: OsrmConfig;
};

/** A ranked candidate: the rider and the surge multiplier of its cell. */
type PickedRider = { riderId: string; surge: number };

/**
 * Pick the rider with the best effective distance among those that are
 * online, have no pending offer, have a free slot, and have not already been
 * tried for this order.
 *
 * Distance is straight-line from the restaurant (or the OSRM road duration
 * when configured), but the sort key is `rankCandidate(distance, surge) =
 * distance / surge`: a rider in a scarcer (higher-surge) H3 cell counts as
 * closer. Ties keep the input order because the sort is stable.
 */
async function pickRider(
  client: PoolClient,
  redis: Redis,
  orderId: string,
  candidateIds: string[],
  restaurant: LatLng,
  options: PickOptions = {},
): Promise<PickedRider | null> {
  if (candidateIds.length === 0) return null;

  // Presence is a TTL key: batched EXISTS, one round trip for every candidate.
  // An expired key means offline even when the rider is still in the index.
  const presence = await redis.mget(candidateIds.map(onlineKey));
  const online = candidateIds.filter((_, index) => presence[index] !== null && UUID_RE.test(candidateIds[index]));
  if (online.length === 0) return null;

  const facts = await loadRiderFacts(client, orderId, online);
  const byId = new Map(facts.map((row) => [row.id, row]));

  const eligible: string[] = [];
  for (const riderId of online) {
    const rider = byId.get(riderId);
    if (rider === undefined) continue;
    if (rider.has_pending_offer) continue;
    if (rider.already_tried) continue;
    if (rider.active >= rider.capacity) continue;
    // A rider already carrying work is only reachable through the batch /
    // lookahead paths, which apply their route-fit gates; the free-rider path
    // stays free riders.
    if (rider.active > 0) continue;
    eligible.push(riderId);
  }
  if (eligible.length === 0) return null;

  // Fetch positions once: they give each candidate's distance from the
  // restaurant and the H3 cell whose surge ranks it.
  const positions = await redis.geopos(RIDERS_GEO_KEY, ...eligible);
  const resolution = options.h3Resolution ?? DEFAULT_H3_RESOLUTION;
  const located: Array<{ riderId: string; point: LatLng; cell: string; distanceMeters: number }> = [];
  for (let index = 0; index < eligible.length; index += 1) {
    const geo = positions[index];
    if (geo === null || geo === undefined) continue;
    // GEO coordinates come back as [longitude, latitude] strings.
    const point = { lat: Number(geo[1]), lng: Number(geo[0]) };
    if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) continue;
    const distanceMeters = haversineMeters(restaurant, point);
    if (options.maxDistanceMeters !== undefined && distanceMeters > options.maxDistanceMeters) {
      continue;
    }
    located.push({ riderId: eligible[index], point, cell: h3CellFor(point, resolution), distanceMeters });
  }
  if (located.length === 0) return null;

  // This runs while planDispatch holds the order row lock, so it must not be a
  // sequential storm of Redis round trips: memoize by cell, one computation
  // per distinct cell, and resolve all cells concurrently.
  const cells = new Set(located.map((candidate) => candidate.cell));
  const surgeByCell = new Map(
    await Promise.all(
      [...cells].map(
        async (cell) =>
          [cell, await computeH3Surge(redis, cell, new Date(), options.h3SurgeAlpha)] as const,
      ),
    ),
  );

  // Optional OSRM scoring: road duration from the rider to the restaurant,
  // converted to a distance-equivalent so it ranks on the same scale.
  const osrm = options.osrm ?? OSRM_DISABLED;
  const roadByRider = new Map<string, number>();
  if (osrm.url !== "") {
    await Promise.all(
      located.map(async (candidate) => {
        const seconds = await getRoadDuration(redis, "driving", candidate.point, restaurant, osrm);
        if (seconds !== null) roadByRider.set(candidate.riderId, seconds * AVG_SPEED_MPS);
      }),
    );
  }

  const ranked = located.map((candidate) => ({
    riderId: candidate.riderId,
    distanceMeters: roadByRider.get(candidate.riderId) ?? candidate.distanceMeters,
    surge: surgeByCell.get(candidate.cell) ?? 1,
  }));
  const best = rankCandidates(ranked)[0];
  return best === undefined ? null : { riderId: best.riderId, surge: best.surge };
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

  const restaurant: LatLng = { lat: order.restaurant_lat, lng: order.restaurant_lng };

  // Riders already carrying work are the first candidates: a nearby batch fit
  // or an almost-free returning rider beats a free rider further away.
  const carrying = await client.query<{ rider_id: string }>(
    `SELECT DISTINCT rider_id FROM deliveries
      WHERE status IN ('assigned', 'picked_up')`,
  );
  const carryingIds = carrying.rows.map((row) => row.rider_id);

  let riderId = await findBatchCandidate({ db: client, redis: deps.redis }, { id: order.id, restaurant }, carryingIds);
  if (riderId === null) {
    riderId = await findReturningCandidate(
      { db: client, redis: deps.redis },
      { id: order.id, restaurant },
      carryingIds,
      {
        lookaheadSec: deps.returningLookaheadSec ?? DEFAULT_RETURNING_LOOKAHEAD_SEC,
        maxKm: deps.returningMaxKm ?? DEFAULT_RETURNING_MAX_KM,
      },
    );
  }

  let picked: PickedRider | null = riderId === null ? null : { riderId, surge: 1 };
  let searchedRing = 0;
  let searchedRadiusKm = 0;
  let searchedCandidates = 0;

  if (picked === null) {
    // H3 k-ring expansion: start at the initial radius, widen by the step
    // until a rider is found or the max radius is reached. Each ring is the
    // `gridDisk(origin, k)` cells covering the radius, filtered by exact
    // haversine distance inside pickRider.
    const resolution = deps.h3Resolution ?? DEFAULT_H3_RESOLUTION;
    const originCell = h3CellFor(restaurant, resolution);
    const ringRadiusKm = h3RingRadiusKm(resolution);
    const initial = deps.initialRadiusKm ?? deps.radiusKm ?? DEFAULT_INITIAL_RADIUS_KM;
    const max = Math.max(deps.maxRadiusKm ?? DEFAULT_MAX_RADIUS_KM, initial);
    const step = Math.max(0.1, deps.radiusStepKm ?? DEFAULT_RADIUS_STEP_KM);
    const now = new Date();

    for (let radius = initial; ; radius = Math.min(radius + step, max)) {
      const k = Math.max(0, Math.ceil(radius / ringRadiusKm));
      const cells = h3Disk(originCell, k);
      const candidates = await h3RidersInCells(deps.redis, cells, now);
      searchedRing = k;
      searchedRadiusKm = radius;
      searchedCandidates = candidates.length;
      picked = await pickRider(client, deps.redis, orderId, candidates, restaurant, {
        maxDistanceMeters: radius * 1000,
        h3Resolution: resolution,
        h3SurgeAlpha: deps.h3SurgeAlpha,
        osrm: deps.osrm,
      });
      if (picked !== null || radius >= max) break;
    }
  }

  await appendTimelineEvent(client, orderId, "dispatch_ring_searched", {
    ring: searchedRing,
    radius_km: searchedRadiusKm,
    candidates: searchedCandidates,
  });
  if (picked === null) return { kind: "no_rider" };

  await appendTimelineEvent(client, orderId, "surge_applied", {
    rider_id: picked.riderId,
    surge: picked.surge,
  });

  const offerId = randomUUID();
  const inserted = await client.query<{ expires_at: Date }>(
    `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
     VALUES ($1, $2, $3, 'pending', now() + ($4::int * interval '1 millisecond'))
     RETURNING expires_at`,
    [offerId, orderId, picked.riderId, deps.offerTimeoutMs],
  );
  const expiresAt = inserted.rows[0].expires_at;

  await appendTimelineEvent(client, orderId, "offer_created", {
    offer_id: offerId,
    rider_id: picked.riderId,
    expires_at: new Date(expiresAt).toISOString(),
  });
  await stageEvent(client, "offer.created", `${orderId}:offer.created:${offerId}`, {
    order_id: orderId,
    offer_id: offerId,
    rider_id: picked.riderId,
    expires_at: new Date(expiresAt).toISOString(),
  });

  return { kind: "offered", offerId, riderId: picked.riderId, expiresAt };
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
    try {
      await appendTimelineStandalone(deps.db, orderId, "dispatch_retry_scheduled", {
        retry_delay_ms: deps.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
      });
    } catch (error) {
      deps.onError?.(error);
    }
    return "no_rider";
  }

  // The offer is committed: publish the staged outbox event (relay in the
  // server, immediate drain in tests). A lost notification only delays the
  // rider, who can still see it via GET /api/riders/:id/offers.
  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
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
