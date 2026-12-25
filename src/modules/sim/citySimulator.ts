import { randomUUID } from "node:crypto";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { AppError } from "../../errors.js";
import { hashPassword } from "../../auth/password.js";
import { createOrder } from "../orders/service.js";
import { changeStatus } from "../orders/statusService.js";
import { acceptOffer } from "../riders/acceptService.js";
import { recordPing } from "../riders/locationService.js";
import { simulatePaymentOutcome } from "../payments/service.js";
import {
  computeH3Surge,
  h3CellFor,
  h3Disk,
  h3RingStats,
  h3SurgeCacheKey,
} from "../dispatch/h3.js";
import { sweepZombieRiders, type ZombieAction } from "../riders/zombieSweeper.js";
import {
  onlineKey,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
  riderTrackKey,
} from "../riders/presence.js";
import { h3RidersKey, riderH3Key } from "../dispatch/h3.js";
import type { DispatchJobData, OfferTimeoutJobData } from "../dispatch/queue.js";

/**
 * Bengaluru city simulator + chaos harness.
 *
 * `startSimulation` spawns virtual riders that move around real Bengaluru
 * waypoints and ping the real Redis/H3 pipeline every 2 s, while creating
 * paid orders that flow through the real state machine and dispatch loop.
 * The chaos functions prove the invariants on demand:
 *
 *   raceAccept        - 50 concurrent accepts on one offer: 1 winner, 49 x 409
 *   killRiderGps      - silence a rider mid-order: dead-man switch heals it
 *   rainSurge         - flood one H3 cell with orders: surge rises
 *   spoofFarDelivery  - DELIVERED from > radius: 409 GEO_MISMATCH
 */

/** Real Bengaluru waypoints the virtual riders wander around. */
export const BENGALURU_WAYPOINTS = [
  { name: "Koramangala 4th Block", lat: 12.9352, lng: 77.6245 },
  { name: "Indiranagar 100ft Rd", lat: 12.9784, lng: 77.6408 },
  { name: "HSR Sector 2", lat: 12.9116, lng: 77.6389 },
  { name: "MG Road", lat: 12.9756, lng: 77.6066 },
  { name: "Jayanagar", lat: 12.9308, lng: 77.5838 },
] as const;

/** What the simulator and chaos endpoints need. */
export type SimDeps = {
  db: Pool;
  redis: Redis;
  dispatchQueue?: Queue<DispatchJobData>;
  offerTimeoutQueue?: Queue<OfferTimeoutJobData>;
  onError?: (error: unknown) => void;
};

/** One virtual rider. */
type SimRider = {
  riderId: string;
  userId: string;
  lat: number;
  lng: number;
  waypoint: { lat: number; lng: number };
};

/** Mutable simulation state (one simulation per process). */
type SimState = {
  running: boolean;
  started_at: string | null;
  duration_sec: number;
  riders: SimRider[];
  customerId: string | null;
  restaurantId: string | null;
  restaurantOwnerId: string | null;
  orders_target: number;
  orders_created: number;
  orders_ready: number;
  orders_assigned: number;
  orders_delivered: number;
  timer: NodeJS.Timeout | null;
  autoStop: NodeJS.Timeout | null;
};

const state: SimState = {
  running: false,
  started_at: null,
  duration_sec: 0,
  riders: [],
  customerId: null,
  restaurantId: null,
  restaurantOwnerId: null,
  orders_target: 0,
  orders_created: 0,
  orders_ready: 0,
  orders_assigned: 0,
  orders_delivered: 0,
  timer: null,
  autoStop: null,
};

/** Tick cadence: riders ping every 2 s while the simulation runs. */
export const SIM_TICK_MS = 2_000;

/** Create one user row and return its id. */
async function createSimUser(db: Pool, role: string, label: string): Promise<string> {
  const id = randomUUID();
  const passwordHash = await hashPassword(`sim-${randomUUID()}`);
  await db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `sim-${label}-${id.slice(0, 8)}@tomato.test`, passwordHash, role, `Sim ${label}`],
  );
  return id;
}

/** Ensure a restaurant at `point` owned by `ownerId`; reuse one with the same name. */
async function ensureRestaurantAt(
  db: Pool,
  ownerId: string,
  name: string,
  point: { lat: number; lng: number },
): Promise<string> {
  const existing = await db.query<{ id: string }>(
    "SELECT id FROM restaurants WHERE user_id = $1 AND name = $2 LIMIT 1",
    [ownerId, name],
  );
  if ((existing.rowCount ?? 0) > 0) return existing.rows[0].id;
  const inserted = await db.query<{ id: string }>(
    "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id",
    [ownerId, name, point.lat, point.lng],
  );
  return inserted.rows[0].id;
}

/** Create one paid READY order at the sim restaurant. */
async function createReadyOrder(
  deps: SimDeps,
  customerId: string,
  restaurantId: string,
  restaurantOwnerId: string,
  delivery: { lat: number; lng: number },
): Promise<string> {
  const { order } = await createOrder({ db: deps.db, redis: deps.redis, onError: deps.onError }, customerId, {
    restaurant_id: restaurantId,
    items: [{ name: "Masala Dosa", qty: 1, unit_price: 120 }],
    delivery,
  });
  await simulatePaymentOutcome(
    { db: deps.db, redis: deps.redis, testHooks: true, onError: deps.onError },
    order.id,
    "paid",
  );
  const restaurantActor = { userId: restaurantOwnerId, role: "restaurant" as const };
  await changeStatus({ db: deps.db, redis: deps.redis, onError: deps.onError }, order.id, "ACCEPTED", restaurantActor);
  await changeStatus({ db: deps.db, redis: deps.redis, onError: deps.onError }, order.id, "READY", restaurantActor);
  return order.id;
}

/** One simulation tick: move riders, accept offers, deliver, create orders. */
async function tick(deps: SimDeps): Promise<void> {
  if (!state.running) return;
  const now = new Date();

  // 1. Riders random-walk around their waypoint and ping the real pipeline.
  for (const rider of state.riders) {
    rider.lat += (Math.random() - 0.5) * 0.0012;
    rider.lng += (Math.random() - 0.5) * 0.0012;
    // Keep them within ~600 m of their waypoint.
    rider.lat = rider.waypoint.lat + Math.max(-0.005, Math.min(0.005, rider.lat - rider.waypoint.lat));
    rider.lng = rider.waypoint.lng + Math.max(-0.005, Math.min(0.005, rider.lng - rider.waypoint.lng));
    try {
      await recordPing(deps.redis, rider.riderId, rider.lat, rider.lng, now);
    } catch (error) {
      deps.onError?.(error);
    }
  }

  // 2. Riders accept pending offers (most of the time) and deliver picked-up orders.
  for (const rider of state.riders) {
    try {
      const offers = await deps.db.query<{ id: string }>(
        "SELECT id FROM offers WHERE rider_id = $1 AND status = 'pending' AND expires_at > now() ORDER BY created_at LIMIT 1",
        [rider.riderId],
      );
      const offer = offers.rows[0];
      if (offer !== undefined && Math.random() < 0.85) {
        try {
          await acceptOffer(
            { db: deps.db, redis: deps.redis, offerTimeoutQueue: deps.offerTimeoutQueue, onError: deps.onError },
            rider.riderId,
            offer.id,
          );
          state.orders_assigned += 1;
        } catch {
          // Lost the race or expired: the next tick tries the next offer.
        }
      }

      const active = await deps.db.query<{ order_id: string; status: string }>(
        `SELECT d.order_id, d.status FROM deliveries d
          WHERE d.rider_id = $1 AND d.status IN ('assigned', 'picked_up')`,
        [rider.riderId],
      );
      for (const delivery of active.rows) {
        const riderActor = { userId: rider.userId, role: "rider" as const };
        if (delivery.status === "assigned" && Math.random() < 0.5) {
          try {
            await changeStatus({ db: deps.db, redis: deps.redis, onError: deps.onError }, delivery.order_id, "PICKED_UP", riderActor);
          } catch (error) {
            deps.onError?.(error);
          }
        } else if (delivery.status === "picked_up" && Math.random() < 0.35) {
          try {
            await changeStatus({ db: deps.db, redis: deps.redis, onError: deps.onError }, delivery.order_id, "DELIVERED", riderActor);
            state.orders_delivered += 1;
          } catch (error) {
            deps.onError?.(error);
          }
        }
      }
    } catch (error) {
      deps.onError?.(error);
    }
  }

  // 3. Create new paid READY orders up to the target.
  if (
    state.orders_created < state.orders_target &&
    state.customerId !== null &&
    state.restaurantId !== null &&
    state.restaurantOwnerId !== null
  ) {
    const batch = Math.min(2, state.orders_target - state.orders_created);
    for (let index = 0; index < batch; index += 1) {
      try {
        const waypoint = BENGALURU_WAYPOINTS[Math.floor(Math.random() * BENGALURU_WAYPOINTS.length)];
        const delivery = {
          lat: waypoint.lat + (Math.random() - 0.5) * 0.01,
          lng: waypoint.lng + (Math.random() - 0.5) * 0.01,
        };
        await createReadyOrder(deps, state.customerId, state.restaurantId, state.restaurantOwnerId, delivery);
        state.orders_created += 1;
        state.orders_ready += 1;
      } catch (error) {
        deps.onError?.(error);
      }
    }
  }
}

/** Stop the running simulation (idempotent). */
export function stopSimulation(): void {
  state.running = false;
  if (state.timer) clearInterval(state.timer);
  if (state.autoStop) clearTimeout(state.autoStop);
  state.timer = null;
  state.autoStop = null;
}

/**
 * Start a simulation: create virtual riders around Bengaluru waypoints and
 * begin creating paid READY orders that flow through the real dispatch loop.
 */
export async function startSimulation(
  deps: SimDeps,
  options: { riders?: number; orders?: number; durationSec?: number } = {},
): Promise<Record<string, unknown>> {
  stopSimulation();
  const riderCount = Math.max(1, Math.min(150, Math.trunc(options.riders ?? 20)));
  const orderTarget = Math.max(1, Math.min(500, Math.trunc(options.orders ?? 40)));
  const durationSec = Math.max(5, Math.min(600, Math.trunc(options.durationSec ?? 120)));

  const customerId = await createSimUser(deps.db, "customer", "customer");
  const restaurantOwnerId = await createSimUser(deps.db, "restaurant", "restaurant");
  const restaurantId = await ensureRestaurantAt(deps.db, restaurantOwnerId, "Sim Kitchen (Bengaluru)", {
    lat: BENGALURU_WAYPOINTS[0].lat,
    lng: BENGALURU_WAYPOINTS[0].lng,
  });

  const riders: SimRider[] = [];
  for (let index = 0; index < riderCount; index += 1) {
    const userId = await createSimUser(deps.db, "rider", "rider");
    const inserted = await deps.db.query<{ id: string }>(
      "INSERT INTO riders (user_id, capacity) VALUES ($1, 2) RETURNING id",
      [userId],
    );
    const waypoint = BENGALURU_WAYPOINTS[index % BENGALURU_WAYPOINTS.length];
    const rider: SimRider = {
      riderId: inserted.rows[0].id,
      userId,
      lat: waypoint.lat + (Math.random() - 0.5) * 0.006,
      lng: waypoint.lng + (Math.random() - 0.5) * 0.006,
      waypoint: { lat: waypoint.lat, lng: waypoint.lng },
    };
    riders.push(rider);
    await recordPing(deps.redis, rider.riderId, rider.lat, rider.lng, new Date());
  }

  state.running = true;
  state.started_at = new Date().toISOString();
  state.duration_sec = durationSec;
  state.riders = riders;
  state.customerId = customerId;
  state.restaurantId = restaurantId;
  state.restaurantOwnerId = restaurantOwnerId;
  state.orders_target = orderTarget;
  state.orders_created = 0;
  state.orders_ready = 0;
  state.orders_assigned = 0;
  state.orders_delivered = 0;

  state.timer = setInterval(() => {
    void tick(deps).catch((error: unknown) => deps.onError?.(error));
  }, SIM_TICK_MS);
  state.timer.unref();
  state.autoStop = setTimeout(() => stopSimulation(), durationSec * 1000);
  state.autoStop.unref();

  // First tick right away so the demo shows movement immediately.
  await tick(deps);

  return getSimState();
}

/** Snapshot of the simulation state (without timers). */
export function getSimState(): Record<string, unknown> {
  return {
    running: state.running,
    started_at: state.started_at,
    duration_sec: state.duration_sec,
    riders: state.riders.length,
    orders_target: state.orders_target,
    orders_created: state.orders_created,
    orders_ready: state.orders_ready,
    orders_assigned: state.orders_assigned,
    orders_delivered: state.orders_delivered,
    waypoints: BENGALURU_WAYPOINTS,
  };
}

/** Find a pending offer, or create a READY paid order + offer for one. */
async function ensurePendingOffer(
  deps: SimDeps,
  offerId?: string,
): Promise<{ offerId: string; orderId: string; riderId: string }> {
  if (offerId !== undefined) {
    const res = await deps.db.query<{ id: string; order_id: string; rider_id: string; status: string }>(
      "SELECT id, order_id, rider_id, status FROM offers WHERE id = $1",
      [offerId],
    );
    const row = res.rows[0];
    if (row === undefined) throw new AppError("NOT_FOUND", 404, "Offer not found", { offer_id: offerId });
    if (row.status !== "pending") {
      throw new AppError("CONFLICT", 409, "Offer is not pending", { offer_id: offerId, status: row.status });
    }
    return { offerId: row.id, orderId: row.order_id, riderId: row.rider_id };
  }

  const pending = await deps.db.query<{ id: string; order_id: string; rider_id: string }>(
    "SELECT id, order_id, rider_id FROM offers WHERE status = 'pending' AND expires_at > now() ORDER BY created_at DESC LIMIT 1",
  );
  if (pending.rows[0] !== undefined) {
    return { offerId: pending.rows[0].id, orderId: pending.rows[0].order_id, riderId: pending.rows[0].rider_id };
  }

  // None pending: create a fresh READY paid order and offer it to an online rider.
  const candidates = await deps.db.query<{ id: string }>("SELECT id FROM riders LIMIT 20");
  let riderId: string | undefined;
  for (const candidate of candidates.rows) {
    if ((await deps.redis.exists(onlineKey(candidate.id))) === 1) {
      riderId = candidate.id;
      break;
    }
  }
  if (riderId === undefined) {
    throw new AppError("CONFLICT", 409, "No online rider available; start the simulator first");
  }
  const customer = await deps.db.query<{ id: string }>(
    "SELECT id FROM users WHERE role = 'customer' ORDER BY created_at DESC LIMIT 1",
  );
  const owner = await deps.db.query<{ id: string; user_id: string }>(
    "SELECT id, user_id FROM restaurants LIMIT 1",
  );
  const customerId = customer.rows[0]?.id;
  const restaurant = owner.rows[0];
  if (customerId === undefined || restaurant === undefined) {
    throw new AppError("CONFLICT", 409, "No customer/restaurant available; start the simulator first");
  }
  const orderId = await createReadyOrder(deps, customerId, restaurant.id, restaurant.user_id, {
    lat: 12.9352,
    lng: 77.6245,
  });
  const inserted = await deps.db.query<{ id: string }>(
    `INSERT INTO offers (order_id, rider_id, status, expires_at)
     VALUES ($1, $2, 'pending', now() + interval '30 seconds') RETURNING id`,
    [orderId, riderId],
  );
  return { offerId: inserted.rows[0].id, orderId, riderId };
}

/** Chaos 1: 50 concurrent accepts on one offer -> exactly one winner. */
export async function chaosRaceAccept(
  deps: SimDeps,
  offerId?: string,
): Promise<Record<string, unknown>> {
  const offer = await ensurePendingOffer(deps, offerId);
  const racers = 50;
  const results = await Promise.allSettled(
    Array.from({ length: racers }, () =>
      acceptOffer(
        { db: deps.db, redis: deps.redis, offerTimeoutQueue: deps.offerTimeoutQueue, onError: deps.onError },
        offer.riderId,
        offer.offerId,
      ),
    ),
  );
  const ok200 = results.filter((result) => result.status === "fulfilled").length;
  const conflict409 = results.filter(
    (result) =>
      result.status === "rejected" &&
      result.reason instanceof AppError &&
      result.reason.status === 409,
  ).length;

  const deliveries = await deps.db.query<{ count: string }>(
    "SELECT count(*) FROM deliveries WHERE order_id = $1",
    [offer.orderId],
  );
  const acceptedOffers = await deps.db.query<{ count: string }>(
    "SELECT count(*) FROM offers WHERE order_id = $1 AND status = 'accepted'",
    [offer.orderId],
  );
  const deliveryCount = Number(deliveries.rows[0]?.count ?? 0);
  const acceptedCount = Number(acceptedOffers.rows[0]?.count ?? 0);
  const invariantPass = deliveryCount === 1 && acceptedCount === 1 && ok200 === 1;

  return {
    offer_id: offer.offerId,
    order_id: offer.orderId,
    rider_id: offer.riderId,
    racers,
    ok_200: ok200,
    conflict_409: conflict409,
    deliveries: deliveryCount,
    accepted_offers: acceptedCount,
    db_invariant_check: invariantPass ? "PASS" : "FAIL",
  };
}

/** Chaos 2: silence a rider's GPS mid-order and run the dead-man switch. */
export async function chaosKillRiderGps(
  deps: SimDeps,
  riderId?: string,
): Promise<Record<string, unknown>> {
  let target = riderId;
  if (target === undefined) {
    const active = await deps.db.query<{ rider_id: string }>(
      `SELECT d.rider_id FROM deliveries d JOIN orders o ON o.id = d.order_id
        WHERE d.status IN ('assigned', 'picked_up') AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')
        ORDER BY d.assigned_at DESC LIMIT 1`,
    );
    target = active.rows[0]?.rider_id;
  }
  if (target === undefined) {
    const anyRider = await deps.db.query<{ id: string }>("SELECT id FROM riders ORDER BY created_at DESC LIMIT 1");
    target = anyRider.rows[0]?.id;
  }
  if (target === undefined) {
    throw new AppError("CONFLICT", 409, "No rider available; start the simulator first");
  }

  // Simulate the phone dying: presence key gone, H3 cell membership gone,
  // last ping gone, track history gone.
  const cell = await deps.redis.get(riderH3Key(target));
  const pipeline = deps.redis.pipeline();
  pipeline.del(onlineKey(target));
  pipeline.zrem(RIDERS_LAST_PING_KEY, target);
  pipeline.del(riderTrackKey(target));
  pipeline.del(riderH3Key(target));
  if (cell !== null) pipeline.zrem(h3RidersKey(cell), target);
  await pipeline.exec();

  const actions: ZombieAction[] = await sweepZombieRiders({
    db: deps.db,
    redis: deps.redis,
    dispatchQueue: deps.dispatchQueue,
    onError: deps.onError,
  });
  return { rider_id: target, actions };
}

/** Chaos 3: flood one H3 cell with paid READY orders so surge rises. */
export async function chaosRainSurge(
  deps: SimDeps,
  options: { lat?: number; lng?: number; orders?: number } = {},
): Promise<Record<string, unknown>> {
  const point = {
    lat: options.lat ?? BENGALURU_WAYPOINTS[0].lat,
    lng: options.lng ?? BENGALURU_WAYPOINTS[0].lng,
  };
  const count = Math.max(1, Math.min(60, Math.trunc(options.orders ?? 35)));
  const cell = h3CellFor(point);
  const ring = h3Disk(cell, 1);

  // Clear the cached surge so "before" is fresh.
  await deps.redis.del(...ring.map((c) => h3SurgeCacheKey(c)));
  const before = await computeH3Surge(deps.redis, cell, new Date());

  const ownerId = await createSimUser(deps.db, "restaurant", "rain");
  const restaurantId = await ensureRestaurantAt(deps.db, ownerId, `Rain Surge Kitchen ${cell}`, point);
  const customerId = await createSimUser(deps.db, "customer", "rain");

  let created = 0;
  for (let index = 0; index < count; index += 1) {
    try {
      await createReadyOrder(deps, customerId, restaurantId, ownerId, {
        lat: point.lat + (Math.random() - 0.5) * 0.004,
        lng: point.lng + (Math.random() - 0.5) * 0.004,
      });
      created += 1;
    } catch (error) {
      deps.onError?.(error);
    }
  }

  await deps.redis.del(...ring.map((c) => h3SurgeCacheKey(c)));
  const stats = await h3RingStats(deps.redis, cell, new Date());
  const after = await computeH3Surge(deps.redis, cell, new Date());

  return {
    cell,
    center: point,
    orders_created: created,
    surge_before: before,
    surge_after: after,
    demand: stats.demand,
    supply: stats.supply,
  };
}

/** Chaos 4: attempt a DELIVERED from far away with geo enforcement on. */
export async function chaosSpoofFarDelivery(
  deps: SimDeps,
  orderId?: string,
): Promise<Record<string, unknown>> {
  let target = orderId;
  if (target === undefined) {
    const pickedUp = await deps.db.query<{ id: string }>(
      "SELECT id FROM orders WHERE status = 'PICKED_UP' AND rider_id IS NOT NULL ORDER BY updated_at DESC LIMIT 1",
    );
    target = pickedUp.rows[0]?.id;
  }
  if (target === undefined) {
    // Create one: READY order -> offer -> accept -> PICKED_UP.
    const offer = await ensurePendingOffer(deps);
    await acceptOffer(
      { db: deps.db, redis: deps.redis, offerTimeoutQueue: deps.offerTimeoutQueue, onError: deps.onError },
      offer.riderId,
      offer.offerId,
    );
    const riderUser = await deps.db.query<{ user_id: string }>("SELECT user_id FROM riders WHERE id = $1", [
      offer.riderId,
    ]);
    await changeStatus(
      { db: deps.db, redis: deps.redis, onError: deps.onError },
      offer.orderId,
      "PICKED_UP",
      { userId: riderUser.rows[0].user_id, role: "rider" },
    );
    target = offer.orderId;
  }

  const order = await deps.db.query<{
    id: string;
    status: string;
    rider_id: string | null;
    delivery_lat: number | null;
    delivery_lng: number | null;
  }>("SELECT id, status, rider_id, delivery_lat, delivery_lng FROM orders WHERE id = $1", [target]);
  const row = order.rows[0];
  if (row === undefined) throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: target });
  if (row.status !== "PICKED_UP" || row.rider_id === null) {
    throw new AppError("CONFLICT", 409, "Order is not PICKED_UP with a rider", {
      order_id: target,
      status: row.status,
    });
  }
  const riderUser = await deps.db.query<{ user_id: string }>("SELECT user_id FROM riders WHERE id = $1", [
    row.rider_id,
  ]);

  // Move the rider ~1.2 km away from the drop-off, then try to deliver.
  const farLat = (row.delivery_lat ?? 12.9352) + 0.011;
  const farLng = row.delivery_lng ?? 77.6245;
  await recordPing(deps.redis, row.rider_id, farLat, farLng, new Date());

  try {
    await changeStatus(
      {
        db: deps.db,
        redis: deps.redis,
        deliveryGeoEnforce: true,
        deliveryGeoRadiusM: 200,
        onError: deps.onError,
      },
      target,
      "DELIVERED",
      { userId: riderUser.rows[0].user_id, role: "rider" },
    );
    return { order_id: target, rider_id: row.rider_id, status_code: 200, error_code: null, blocked: false };
  } catch (error) {
    if (error instanceof AppError && error.code === "GEO_MISMATCH") {
      const details = (error.details ?? {}) as { distance_m?: number; radius_m?: number };
      return {
        order_id: target,
        rider_id: row.rider_id,
        status_code: error.status,
        error_code: error.code,
        distance_m: details.distance_m ?? null,
        radius_m: details.radius_m ?? null,
        blocked: true,
      };
    }
    throw error;
  }
}
