import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Deterministic payment test hook tests.
 *
 * `POST /api/eval/payments/simulate` is refused with 400 TEST_HOOK_DISABLED
 * unless TEST_HOOKS=true (which the config refuses in production). With the
 * hook on, `paid` reuses the real payment transaction idempotently and
 * `failed` lets tests exercise the 402 payment gate.
 */

const SUFFIX = "_testhooks";
let stores: TestStores;
let hooksOn: FastifyInstance;
let hooksOff: FastifyInstance;

let customerId: string;
let restaurantUserId: string;
let restaurantId: string;
let customerToken: string;
let adminToken: string;
let restaurantToken: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', $3, $4)",
    [id, `${role}-${id}@testhooks.test`, role, `Hooks ${role}`],
  );
  return id;
}

async function makeOrder(): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents) VALUES ($1, $2, $3, 'PLACED', 'pending', 12000)",
    [id, customerId, restaurantId],
  );
  return id;
}

function simulate(instance: FastifyInstance, orderId: string, outcome: "paid" | "failed") {
  return instance.inject({
    method: "POST",
    url: "/api/eval/payments/simulate",
    payload: { order_id: orderId, outcome },
    headers: { authorization: `Bearer ${adminToken}` },
  });
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  const baseEnv = {
    DATABASE_URL: testDatabaseUrl(SUFFIX),
    REDIS_URL: testRedisUrl(),
    JWT_SECRET: "testhooks-test-secret",
  };
  hooksOn = await buildApp(loadConfig({ ...baseEnv, TEST_HOOKS: "true" }));
  hooksOff = await buildApp(loadConfig(baseEnv));

  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  const adminId = await insertUser("admin");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Hooks Kitchen', 12.97, 77.59)",
    [restaurantId, restaurantUserId],
  );
  customerToken = signToken(hooksOn, customerId, "customer");
  adminToken = signToken(hooksOn, adminId, "admin");
  restaurantToken = signToken(hooksOn, restaurantUserId, "restaurant");
});

beforeEach(async () => {
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await hooksOn?.close();
  await hooksOff?.close();
  await closeTestStores(stores);
});

describe("payment simulation test hook", () => {
  it("is refused with 400 TEST_HOOK_DISABLED when hooks are off, touching nothing", async () => {
    const orderId = await makeOrder();
    const res = await simulate(hooksOff, orderId, "paid");
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("TEST_HOOK_DISABLED");
    const order = await stores.db.query<{ payment_status: string }>(
      "SELECT payment_status FROM orders WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0].payment_status).toBe("pending");
    expect((await stores.db.query("SELECT 1 FROM payments WHERE order_id = $1", [orderId])).rowCount).toBe(0);
  });

  it("marks the order paid idempotently when hooks are on", async () => {
    const orderId = await makeOrder();
    const first = await simulate(hooksOn, orderId, "paid");
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ order_id: orderId, payment_status: "paid" });

    const replay = await simulate(hooksOn, orderId, "paid");
    expect(replay.statusCode).toBe(200);
    expect(replay.json().payment_status).toBe("paid");

    const payments = await stores.db.query("SELECT 1 FROM payments WHERE order_id = $1", [orderId]);
    expect(payments.rowCount).toBe(1);
    const timeline = await stores.db.query<{ kind: string }>(
      "SELECT kind FROM order_timeline_events WHERE order_id = $1 AND kind = 'payment_paid'",
      [orderId],
    );
    expect(timeline.rowCount).toBe(1);

    // The order can now be accepted (the 402 gate is satisfied).
    const accepted = await hooksOn.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      payload: { status: "ACCEPTED" },
      headers: { authorization: `Bearer ${restaurantToken}` },
    });
    expect(accepted.statusCode).toBe(200);
  });

  it("failed outcome marks the order failed and the 402 gate blocks acceptance", async () => {
    const orderId = await makeOrder();
    const res = await simulate(hooksOn, orderId, "failed");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ order_id: orderId, payment_status: "failed" });

    const accepted = await hooksOn.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      payload: { status: "ACCEPTED" },
      headers: { authorization: `Bearer ${restaurantToken}` },
    });
    expect(accepted.statusCode).toBe(402);
    expect(accepted.json().error.code).toBe("PAYMENT_REQUIRED");
  });

  it("refuses TEST_HOOKS in production at config load", () => {
    expect(() =>
      loadConfig({ NODE_ENV: "production", JWT_SECRET: "a-real-production-secret", TEST_HOOKS: "true" }),
    ).toThrow(/TEST_HOOKS/);
  });

  it("keeps the eval actors hook hidden when only TEST_HOOKS is on", async () => {
    const res = await hooksOn.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1, restaurants: 1, customers: 1 },
    });
    expect(res.statusCode).toBe(404);
  });
});
