import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { Role } from "../../src/auth/guards.js";
import { acceptOffer } from "../../src/modules/riders/acceptService.js";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import { publishLiveTracking } from "../../src/modules/riders/locationService.js";
import {
  BATCH_STOP_PENALTY_SEC,
  estimateEtaSeconds,
  HANDOFF_BUFFER_SEC,
  haversineMeters,
} from "../../src/modules/tracking/eta.js";
import type { OrderRow } from "../../src/modules/orders/serializer.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Batched orders (bonus 2).
 *
 * A rider already carrying a delivery can get a second order only when the
 * new restaurant sits on (or very near) the current route and the detour stays
 * small. Capacity is still enforced at accept, so batching can never weaken
 * the accept invariants.
 */
const TEST_SUFFIX = "_batching";

const RESTAURANT = { lat: 12.97, lng: 77.59 };

let stores: TestStores;
let db: Pool;
let redis: Redis;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let deps: DispatchDeps;

let customerId: string;
let restaurantId: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@batching.test`, "not-a-real-hash", role, `Batching ${role}`],
  );
  return id;
}

async function makeRestaurant(lat = RESTAURANT.lat, lng = RESTAURANT.lng): Promise<string> {
  const ownerUserId = await insertUser("restaurant");
  const id = randomUUID();
  await db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [id, ownerUserId, "Batching Test Restaurant", lat, lng],
  );
  return id;
}

/** A rider row plus its GEO entry and presence key. */
async function makeRider(opts: {
  lat: number;
  lng: number;
  online?: boolean;
  capacity?: number;
}): Promise<string> {
  const online = opts.online ?? true;
  const userId = await insertUser("rider");
  const res = await db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity, status) VALUES ($1, $2, $3) RETURNING id",
    [userId, opts.capacity ?? 2, online ? "available" : "offline"],
  );
  const riderId = res.rows[0].id;
  await redis.geoadd("riders:geo", opts.lng, opts.lat, riderId);
  if (online) {
    await redis.set(`riders:online:${riderId}`, String(Date.now()), "EX", 60);
  }
  return riderId;
}

async function makeOrder(
  opts: {
    restaurant?: string;
    status?: string;
    riderId?: string | null;
    deliveryLat?: number | null;
    deliveryLng?: number | null;
  } = {},
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents,
                         rider_id, delivery_lat, delivery_lng)
     VALUES ($1, $2, $3, $4, 'paid', $5, $6, $7, $8)`,
    [
      id,
      customerId,
      opts.restaurant ?? restaurantId,
      opts.status ?? "READY",
      10_000,
      opts.riderId ?? null,
      opts.deliveryLat ?? null,
      opts.deliveryLng ?? null,
    ],
  );
  return id;
}

/** One active delivery for a rider, on its own order. */
async function addActiveDelivery(
  riderId: string,
  opts: {
    deliveryLat?: number;
    deliveryLng?: number;
    batchGroupId?: string;
    status?: string;
  } = {},
): Promise<{ orderId: string; deliveryId: string }> {
  const orderId = await makeOrder({
    status: "PICKED_UP",
    riderId,
    deliveryLat: opts.deliveryLat ?? null,
    deliveryLng: opts.deliveryLng ?? null,
  });
  const res = await db.query<{ id: string }>(
    `INSERT INTO deliveries (order_id, rider_id, status, batch_group_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [orderId, riderId, opts.status ?? "assigned", opts.batchGroupId ?? null],
  );
  return { orderId, deliveryId: res.rows[0].id };
}

type OfferRow = { id: string; rider_id: string; status: string };

async function pendingOffers(orderId: string): Promise<OfferRow[]> {
  const res = await db.query<OfferRow>(
    "SELECT id, rider_id, status FROM offers WHERE order_id = $1 AND status = 'pending'",
    [orderId],
  );
  return res.rows;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: TEST_SUFFIX });
  db = stores.db;
  redis = stores.redis;
  const redisUrl = testRedisUrl();
  dispatchQueue = createDispatchQueue(redisUrl);
  offerTimeoutQueue = createOfferTimeoutQueue(redisUrl);
  deps = {
    db,
    redis,
    dispatchQueue,
    offerTimeoutQueue,
    offerTimeoutMs: 30_000,
    retryDelayMs: 5_000,
  };

  customerId = await insertUser("customer");
  restaurantId = await makeRestaurant();
});

beforeEach(async () => {
  await flushTestRedis(redis);
});

afterAll(async () => {
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await closeTestStores(stores);
});

describe("batched dispatch", () => {
  it("offers a second order to a rider already carrying one when it fits the route", async () => {
    // Rider is essentially at the restaurant and heading towards a nearby
    // drop-off, so the second pickup adds almost nothing to the route.
    const busyRider = await makeRider({ lat: 12.9705, lng: 77.5905, capacity: 2 });
    await addActiveDelivery(busyRider, { deliveryLat: 12.971, deliveryLng: 77.591 });
    const secondReadyOrder = await makeOrder();

    expect(await dispatchOrder(deps, secondReadyOrder)).toBe("offered");

    const offers = await pendingOffers(secondReadyOrder);
    expect(offers).toHaveLength(1);
    expect(offers[0].rider_id).toBe(busyRider);
  });

  it("does not batch beyond capacity", async () => {
    const fullRider = await makeRider({ lat: 12.9705, lng: 77.5905, capacity: 2 });
    await addActiveDelivery(fullRider, { deliveryLat: 12.971, deliveryLng: 77.591 });
    await addActiveDelivery(fullRider, { deliveryLat: 12.972, deliveryLng: 77.592 });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("no_rider");
    expect(await pendingOffers(order)).toHaveLength(0);
  });

  it("does not batch a far-away order", async () => {
    const busyRider = await makeRider({ lat: 12.9705, lng: 77.5905, capacity: 2 });
    await addActiveDelivery(busyRider, { deliveryLat: 12.971, deliveryLng: 77.591 });
    // ~3.8 km from the rider: inside the 5 km search radius, far outside the
    // 1.5 km batch pickup window, and a detour far above 2 km.
    const farRestaurant = await makeRestaurant(12.995, 77.615);
    const order = await makeOrder({ restaurant: farRestaurant });

    expect(await dispatchOrder(deps, order)).toBe("no_rider");
    expect(await pendingOffers(order)).toHaveLength(0);
  });

  it("eta includes the batch penalty", () => {
    const order: OrderRow = {
      id: "00000000-0000-4000-8000-000000000001",
      customer_id: "00000000-0000-4000-8000-000000000002",
      restaurant_id: "00000000-0000-4000-8000-000000000003",
      status: "PICKED_UP",
      total_cents: 12_000,
      delivery_lat: 12.981,
      delivery_lng: 77.6,
      rider_id: "00000000-0000-4000-8000-000000000004",
      created_at: new Date("2026-12-22T09:00:00Z"),
    };
    const rider = { lat: 12.98, lng: 77.6 };
    const restaurant = { lat: 12.97, lng: 77.59 };
    const customer = { lat: 12.981, lng: 77.6 };
    const now = new Date("2026-12-22T10:00:00Z");

    const base = estimateEtaSeconds({ order, rider, restaurant, customer, now });
    expect(base).not.toBeNull();
    expect(estimateEtaSeconds({ order, rider, restaurant, customer, now, batchStops: 1 })).toBe(
      base! + BATCH_STOP_PENALTY_SEC,
    );
    expect(estimateEtaSeconds({ order, rider, restaurant, customer, now, batchStops: 2 })).toBe(
      base! + 2 * BATCH_STOP_PENALTY_SEC,
    );
  });

  it("published eta event includes the batch penalty for a batched rider", async () => {
    const batchGroup = randomUUID();
    const rider = await makeRider({ lat: 12.9805, lng: 77.6005, capacity: 2 });
    const { orderId } = await addActiveDelivery(rider, {
      deliveryLat: 12.981,
      deliveryLng: 77.6,
      batchGroupId: batchGroup,
    });
    await addActiveDelivery(rider, {
      deliveryLat: 12.982,
      deliveryLng: 77.601,
      batchGroupId: batchGroup,
    });

    const subscriber = redis.duplicate();
    const messages: Array<{ type: string; data: Record<string, unknown> }> = [];
    subscriber.on("message", (_channel: string, raw: string) => {
      messages.push(JSON.parse(raw) as { type: string; data: Record<string, unknown> });
    });
    await subscriber.subscribe(`order:${orderId}`);
    try {
      const riderPoint = { lat: 12.9805, lng: 77.6005 };
      await publishLiveTracking({ db, redis }, rider, riderPoint, new Date());
      await vi.waitFor(() => expect(messages.filter((m) => m.type === "eta")).toHaveLength(1));

      const eta = messages.find((message) => message.type === "eta");
      // Computed independently: 5 m/s to the customer, handoff buffer, and
      // one extra stop for the second delivery in the batch.
      const travelSec = haversineMeters(riderPoint, { lat: 12.981, lng: 77.6 }) / 5;
      expect(eta?.data.eta_seconds).toBe(
        Math.round(travelSec + HANDOFF_BUFFER_SEC) + BATCH_STOP_PENALTY_SEC,
      );
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });

  it("sets one batch_group_id on both deliveries when a batched order is accepted", async () => {
    const rider = await makeRider({ lat: 12.9705, lng: 77.5905, capacity: 2 });

    const first = await makeOrder();
    expect(await dispatchOrder(deps, first)).toBe("offered");
    const firstOffer = (await pendingOffers(first))[0];
    await acceptOffer({ db, redis }, rider, firstOffer.id);

    const second = await makeOrder();
    expect(await dispatchOrder(deps, second)).toBe("offered");
    const secondOffer = (await pendingOffers(second))[0];
    expect(secondOffer.rider_id).toBe(rider);
    await acceptOffer({ db, redis }, rider, secondOffer.id);

    const groups = await db.query<{ batch_group_id: string | null }>(
      "SELECT batch_group_id FROM deliveries WHERE rider_id = $1 ORDER BY assigned_at",
      [rider],
    );
    expect(groups.rows).toHaveLength(2);
    expect(groups.rows[0].batch_group_id).not.toBeNull();
    expect(groups.rows[1].batch_group_id).toBe(groups.rows[0].batch_group_id);
  });

  it("reuses an existing batch group for a further order", async () => {
    const existingGroup = randomUUID();
    const rider = await makeRider({ lat: 12.9705, lng: 77.5905, capacity: 3 });
    await addActiveDelivery(rider, {
      deliveryLat: 12.971,
      deliveryLng: 77.591,
      batchGroupId: existingGroup,
    });
    await addActiveDelivery(rider, {
      deliveryLat: 12.972,
      deliveryLng: 77.592,
      batchGroupId: existingGroup,
    });

    const order = await makeOrder();
    expect(await dispatchOrder(deps, order)).toBe("offered");
    const offer = (await pendingOffers(order))[0];
    await acceptOffer({ db, redis }, rider, offer.id);

    const groups = await db.query<{ batch_group_id: string | null }>(
      "SELECT batch_group_id FROM deliveries WHERE rider_id = $1",
      [rider],
    );
    expect(groups.rows).toHaveLength(3);
    expect(new Set(groups.rows.map((row) => row.batch_group_id))).toEqual(new Set([existingGroup]));
  });
});
