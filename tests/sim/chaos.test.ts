import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import { recordPing } from "../../src/modules/riders/locationService.js";
import {
  chaosKillRiderGps,
  chaosRaceAccept,
  chaosRainSurge,
  chaosSpoofFarDelivery,
  getSimState,
  startSimulation,
  stopSimulation,
  type SimDeps,
} from "../../src/modules/sim/citySimulator.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * City simulator + chaos endpoint tests.
 *
 * Each chaos function proves one invariant on demand: 50 concurrent accepts
 * yield one winner; a silenced rider is healed by the dead-man switch; a
 * flooded H3 cell raises surge; a far DELIVERED is blocked by the geo proof.
 */

const SUFFIX = "_sim";
let stores: TestStores;
let app: FastifyInstance;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let deps: SimDeps;

let adminId: string;
let customerId: string;
let restaurantUserId: string;
let riderUserId: string;
let restaurantId: string;
let riderId: string;
let adminToken: string;
let customerToken: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', $3, $4)",
    [id, `${role}-${id}@sim.test`, role, `Sim ${role}`],
  );
  return id;
}

async function makeOrder(status: string, rider: string | null = null): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id, delivery_lat, delivery_lng)
     VALUES ($1, $2, $3, $4, 'paid', 12000, $5, 12.9352, 77.6245)`,
    [id, customerId, restaurantId, status, rider],
  );
  return id;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX, poolMax: 10 });
  dispatchQueue = createDispatchQueue(testRedisUrl());
  offerTimeoutQueue = createOfferTimeoutQueue(testRedisUrl());
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "sim-test-secret",
    }),
    { dispatchQueue, offerTimeoutQueue },
  );
  deps = { db: stores.db, redis: stores.redis, dispatchQueue, offerTimeoutQueue };

  adminId = await insertUser("admin");
  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Sim Kitchen', 12.9352, 77.6245)",
    [restaurantId, restaurantUserId],
  );
  riderId = (
    await stores.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;
  adminToken = signToken(app, adminId, "admin");
  customerToken = signToken(app, customerId, "customer");
});

beforeEach(async () => {
  stopSimulation();
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  stopSimulation();
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await app?.close();
  await closeTestStores(stores);
});

describe("city simulator", () => {
  it("starts riders and creates paid READY orders through the real pipeline", async () => {
    const state = await startSimulation(deps, { riders: 3, orders: 2, durationSec: 30 });
    expect(state.running).toBe(true);
    expect(state.riders).toBe(3);
    expect(Number(state.orders_created)).toBeGreaterThanOrEqual(1);

    const riders = await stores.db.query("SELECT 1 FROM riders WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'sim-rider-%')");
    expect((riders.rowCount ?? 0) >= 3).toBe(true);
    const ready = await stores.db.query<{ count: string }>(
      "SELECT count(*) FROM orders WHERE status = 'READY' AND payment_status = 'paid'",
    );
    expect(Number(ready.rows[0].count)).toBeGreaterThanOrEqual(1);

    stopSimulation();
    expect(getSimState().running).toBe(false);
  });
});

describe("chaos endpoints", () => {
  it("race-accept: 50 concurrent accepts on one offer yield exactly one winner", async () => {
    await recordPing(stores.redis, riderId, 12.9352, 77.6245, new Date());
    const orderId = await makeOrder("READY");
    const offer = await stores.db.query<{ id: string }>(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'pending', now() + interval '30 seconds') RETURNING id",
      [orderId, riderId],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/sim/chaos/race-accept",
      payload: { offer_id: offer.rows[0].id },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      offer_id: offer.rows[0].id,
      order_id: orderId,
      rider_id: riderId,
      racers: 50,
      ok_200: 1,
      conflict_409: 49,
      deliveries: 1,
      accepted_offers: 1,
      db_invariant_check: "PASS",
    });
  });

  it("kill-rider-gps: silences a rider mid-order and the dead-man switch revokes it", async () => {
    const orderId = await makeOrder("ACCEPTED", riderId);
    await stores.db.query(
      "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'assigned')",
      [orderId, riderId],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/sim/chaos/kill-rider-gps",
      payload: { rider_id: riderId },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().rider_id).toBe(riderId);
    // Other tests may leave active deliveries for the same rider; the sweep
    // heals them all, and this order's revocation must be among the actions.
    expect(res.json().actions).toContainEqual({
      kind: "revoked",
      orderId,
      riderId,
      deliveryId: expect.any(String),
    });
    const order = await stores.db.query<{ rider_id: string | null }>(
      "SELECT rider_id FROM orders WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0].rider_id).toBeNull();
  });

  it("rain-surge: floods one H3 cell with orders and surge rises", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/sim/chaos/rain-surge",
      payload: { orders: 5 },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.orders_created).toBe(5);
    expect(body.surge_before).toBe(1);
    expect(body.surge_after).toBeGreaterThan(body.surge_before);
    expect(body.demand).toBeGreaterThanOrEqual(5);
  });

  it("spoof-far-delivery: a DELIVERED from > radius is blocked with 409 GEO_MISMATCH", async () => {
    const orderId = await makeOrder("PICKED_UP", riderId);
    await stores.db.query(
      "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'picked_up')",
      [orderId, riderId],
    );
    const res = await app.inject({
      method: "POST",
      url: "/api/sim/chaos/spoof-far-delivery",
      payload: { order_id: orderId },
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      order_id: orderId,
      rider_id: riderId,
      status_code: 409,
      error_code: "GEO_MISMATCH",
      blocked: true,
    });
    expect(res.json().distance_m).toBeGreaterThan(200);
    const order = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].status).toBe("PICKED_UP");
  });

  it("refuses non-admins with 403", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/sim/chaos/rain-surge",
      payload: { orders: 1 },
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it("is hidden when SIM_ENABLED=false", async () => {
    const disabled = await buildApp(
      loadConfig({
        DATABASE_URL: testDatabaseUrl(SUFFIX),
        REDIS_URL: testRedisUrl(),
        JWT_SECRET: "sim-test-secret",
        SIM_ENABLED: "false",
      }),
    );
    try {
      const res = await disabled.inject({
        method: "POST",
        url: "/api/sim/chaos/rain-surge",
        payload: { orders: 1 },
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await disabled.close();
    }
  });
});
