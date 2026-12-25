import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import type { Redis } from "ioredis";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runMigrations } from "../../src/db/migrate.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  MIGRATIONS_DIR,
  ensureDatabase,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
} from "../helpers/stores.js";
import type { OrderRow } from "../../src/modules/orders/serializer.js";
import { changeStatus } from "../../src/modules/orders/statusService.js";
import { etaThrottleKey } from "../../src/modules/riders/locationService.js";
import {
  AVG_SPEED_KMH,
  BATCH_STOP_PENALTY_SEC,
  estimateEtaBreakdown,
  estimateEtaSeconds,
  HANDOFF_BUFFER_SEC,
  haversineMeters,
  PREP_BUFFER_SEC,
  type LatLng,
} from "../../src/modules/tracking/eta.js";
import { orderChannel } from "../../src/modules/tracking/pubsub.js";

/**
 * ETA model and live-update tests.
 *
 * The model section is pure. The integration section runs against its own
 * database (`_eta` suffix) and Redis database 1, like the other integration
 * suites, and checks the two publishers: rider pings fan out
 * `rider_location` + `eta` per active order (throttled), and committed status
 * changes emit `status`.
 */

// ---------------------------------------------------------------------------
// Pure ETA model
// ---------------------------------------------------------------------------

const restaurant: LatLng = { lat: 12.97, lng: 77.59 };
const customer: LatLng = { lat: 12.99, lng: 77.6 };
/** ~1 km of latitude: 0.009 deg * 111194.93 m/deg = 1000.75 m. */
const ONE_KM = 0.009;
const now = new Date("2026-12-22T10:00:00Z");

function order(overrides: Partial<OrderRow> = {}): OrderRow {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    customer_id: "00000000-0000-4000-8000-000000000002",
    restaurant_id: "00000000-0000-4000-8000-000000000003",
    status: "READY",
    total_cents: 12_000,
    delivery_lat: customer.lat,
    delivery_lng: customer.lng,
    rider_id: "00000000-0000-4000-8000-000000000004",
    created_at: new Date("2026-12-22T09:00:00Z"),
    ...overrides,
  };
}

describe("haversineMeters", () => {
  it("computes distance with haversine", () => {
    expect(haversineMeters(restaurant, { lat: 12.98, lng: 77.59 })).toBeCloseTo(1112, 0);
  });

  it("is zero for the same point and symmetric", () => {
    expect(haversineMeters(restaurant, restaurant)).toBe(0);
    expect(haversineMeters(restaurant, customer)).toBeCloseTo(
      haversineMeters(customer, restaurant),
      6,
    );
  });
});

describe("estimateEtaSeconds", () => {
  it("uses the decomposed JIT stitcher before pickup", () => {
    // Rider 1 km from the restaurant: FM = 1000 / 5 m/s = 200 s, so the
    // restaurant prep (240 s) dominates: max(0 + 200, 240) = 240. Then the
    // last mile: restaurant -> customer 2474 m / 5 = 495 s + 120 handoff = 615.
    // Total = 240 + 615 = 855.
    const rider = { lat: restaurant.lat + ONE_KM, lng: restaurant.lng };
    expect(estimateEtaSeconds({ order: order(), rider, restaurant, customer, now })).toBe(855);
    expect(estimateEtaBreakdown({ order: order(), rider, restaurant, customer, now })).toMatchObject({
      o2a_seconds: 0,
      fm_seconds: 200,
      wt_seconds: 40,
      lm_seconds: 615,
      total_seconds: 855,
      source: "haversine",
    });
  });

  it("uses handoff buffer after pickup and adds the batch penalty", () => {
    // 1 km to the customer after pickup: 200 + 120 = 320; one batch stop: 500.
    const rider = { lat: customer.lat + ONE_KM, lng: customer.lng };
    const pickedUp = order({ status: "PICKED_UP" });
    expect(estimateEtaSeconds({ order: pickedUp, rider, restaurant, customer, now })).toBe(320);
    expect(
      estimateEtaSeconds({ order: pickedUp, rider, restaurant, customer, now, batchStops: 1 }),
    ).toBe(500);
  });

  it("returns null with no rider location", () => {
    expect(
      estimateEtaSeconds({ order: order(), rider: null, restaurant, customer, now }),
    ).toBeNull();
  });

  it("is zero once delivered and null once cancelled", () => {
    const rider = { lat: restaurant.lat + ONE_KM, lng: restaurant.lng };
    expect(
      estimateEtaSeconds({
        order: order({ status: "DELIVERED" }),
        rider,
        restaurant,
        customer,
        now,
      }),
    ).toBe(0);
    expect(
      estimateEtaSeconds({
        order: order({ status: "CANCELLED" }),
        rider,
        restaurant,
        customer,
        now,
      }),
    ).toBeNull();
  });

  it("assumes the brief's average speed", () => {
    // 18 km/h is 5 m/s, which is what the exact expectations above assume.
    expect(AVG_SPEED_KMH).toBe(18);
    expect(AVG_SPEED_KMH / 3.6).toBe(5);
  });
});

describe("eta constants", () => {
  it("matches the brief", () => {
    expect(PREP_BUFFER_SEC).toBe(240);
    expect(HANDOFF_BUFFER_SEC).toBe(120);
    expect(BATCH_STOP_PENALTY_SEC).toBe(180);
  });
});

// ---------------------------------------------------------------------------
// Live updates: ping fan-out and status events
// ---------------------------------------------------------------------------

const TEST_DATABASE_URL = testDatabaseUrl("_eta");

const RESTAURANT_LAT = 12.97;
const RESTAURANT_LNG = 77.59;
const CUSTOMER_LAT = 12.99;
const CUSTOMER_LNG = 77.6;

let app: FastifyInstance;
let setupPool: Pool;

let customerId: string;
let restaurantUserId: string;
let riderUserId: string;
let restaurantId: string;
let riderId: string;
let riderToken: string;

type Received = { type: string; data: Record<string, unknown> };

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@eta.test`, "not-a-real-hash", role, `Eta ${role}`],
  );
  return id;
}

/** An order with (by default) an active delivery assigned to the test rider. */
async function insertOrder(status: string, withDelivery = true): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, total_cents,
                         delivery_lat, delivery_lng, rider_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      customerId,
      restaurantId,
      status,
      12_000,
      CUSTOMER_LAT,
      CUSTOMER_LNG,
      withDelivery ? riderId : null,
    ],
  );
  if (withDelivery) {
    await app.db.query(
      "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'assigned')",
      [id, riderId],
    );
  }
  return id;
}

/** Subscribe to one order channel and collect the parsed events. */
async function subscribeTo(
  orderId: string,
): Promise<{ messages: Received[]; close: () => Promise<void> }> {
  const sub = app.redis.duplicate();
  const messages: Received[] = [];
  sub.on("message", (_channel: string, raw: string) => {
    messages.push(JSON.parse(raw) as Received);
  });
  await sub.subscribe(orderChannel(orderId));
  return {
    messages,
    close: async () => {
      await sub.unsubscribe();
      await sub.quit();
    },
  };
}

function ping(payload: { lat: number; lng: number }) {
  return app.inject({
    method: "POST",
    url: `/api/riders/${riderId}/location`,
    payload,
    headers: { authorization: `Bearer ${riderToken}` },
  });
}

beforeAll(async () => {
  await ensureDatabase(TEST_DATABASE_URL);
  setupPool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "eta-test-secret",
    }),
  );
  await flushTestRedis(app.redis);

  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");

  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Eta Test Restaurant", RESTAURANT_LAT, RESTAURANT_LNG],
  );
  riderId = (
    await app.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;
  riderToken = signToken(app, riderUserId, "rider");
});

beforeEach(async () => {
  await flushTestRedis(app.redis);
});

afterAll(async () => {
  await app?.redis.flushdb();
  await app?.close();
  await setupPool?.end();
});

describe("live updates on rider ping", () => {
  it("publishes rider_location and eta for each active order, throttled to 5 s", async () => {
    const orderId = await insertOrder("READY");
    const { messages, close } = await subscribeTo(orderId);
    try {
      const first = await ping({ lat: RESTAURANT_LAT + ONE_KM, lng: RESTAURANT_LNG });
      expect(first.statusCode).toBe(200);

      await vi.waitFor(() => expect(messages.length).toBe(2));
      expect(messages.map((message) => message.type)).toEqual(["rider_location", "eta"]);
      expect(messages[0].data).toMatchObject({
        order_id: orderId,
        rider_id: riderId,
        lat: RESTAURANT_LAT + ONE_KM,
        lng: RESTAURANT_LNG,
      });
      expect(messages[1].data).toMatchObject({ order_id: orderId, eta_seconds: 855 });

      // The throttle key was claimed for this order with the 5 s window.
      const ttl = await app.redis.ttl(etaThrottleKey(orderId));
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(5);

      // A second ping inside the window publishes nothing more.
      const second = await ping({ lat: RESTAURANT_LAT + ONE_KM, lng: RESTAURANT_LNG });
      expect(second.statusCode).toBe(200);
      expect(messages.length).toBe(2);

      // Once the window is gone the next ping publishes again.
      await app.redis.del(etaThrottleKey(orderId));
      await ping({ lat: RESTAURANT_LAT + ONE_KM, lng: RESTAURANT_LNG });
      await vi.waitFor(() => expect(messages.length).toBe(4));
    } finally {
      await close();
    }
  });

  it("does not publish for a rider without active deliveries", async () => {
    const orderId = await insertOrder("READY", false);
    const { messages, close } = await subscribeTo(orderId);
    try {
      const res = await ping({ lat: RESTAURANT_LAT + ONE_KM, lng: RESTAURANT_LNG });
      expect(res.statusCode).toBe(200);
      // The route responded after its publish pass; nothing was addressed here.
      expect(messages.length).toBe(0);
      expect(await app.redis.exists(etaThrottleKey(orderId))).toBe(0);
    } finally {
      await close();
    }
  });
});

/** Acceptance is payment-gated; these tests are about the published events. */
async function payOrder(orderId: string): Promise<void> {
  await app.db.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [orderId]);
}

describe("status events", () => {
  it("publishes the committed status change and skips a no-op re-post", async () => {
    const orderId = await insertOrder("PLACED", false);
    await payOrder(orderId);
    const { messages, close } = await subscribeTo(orderId);
    try {
      const accepted = await app.inject({
        method: "POST",
        url: `/api/orders/${orderId}/status`,
        payload: { status: "ACCEPTED" },
        headers: { authorization: `Bearer ${signToken(app, restaurantUserId, "restaurant")}` },
      });
      expect(accepted.statusCode).toBe(200);

      await vi.waitFor(() => expect(messages.length).toBe(1));
      expect(messages[0]).toEqual({
        type: "status",
        data: expect.objectContaining({ order_id: orderId, status: "ACCEPTED" }),
      });

      // Re-posting the same status is a 200 no-op: nothing changed, no event.
      const replayed = await app.inject({
        method: "POST",
        url: `/api/orders/${orderId}/status`,
        payload: { status: "ACCEPTED" },
        headers: { authorization: `Bearer ${signToken(app, restaurantUserId, "restaurant")}` },
      });
      expect(replayed.statusCode).toBe(200);
      expect(messages.length).toBe(1);
    } finally {
      await close();
    }
  });

  it("still returns the order when publishing fails", async () => {
    const orderId = await insertOrder("PLACED", false);
    await payOrder(orderId);
    const errors: unknown[] = [];
    const brokenRedis = {
      pipeline() {
        throw new Error("redis is down");
      },
    } as unknown as Redis;

    const result = await changeStatus(
      { db: app.db, redis: brokenRedis, onError: (error) => errors.push(error) },
      orderId,
      "ACCEPTED",
      { userId: restaurantUserId, role: "restaurant" },
    );

    expect(result.status).toBe("ACCEPTED");
    expect(errors).toHaveLength(1);
  });
});
