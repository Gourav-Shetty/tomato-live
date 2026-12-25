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
  indexRider,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Parallel diagnosis tests: seven legs fan out concurrently, four mandatory
 * and three degradable; the summary is deterministic from the evidence.
 */

const SUFFIX = "_diagnose";
let stores: TestStores;
let app: FastifyInstance;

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
    [id, `${role}-${id}@diagnose.test`, role, `Diagnose ${role}`],
  );
  return id;
}

async function makeOrder(status: string, rider: string | null = null): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, 'paid', 12000, $5)`,
    [id, customerId, restaurantId, status, rider],
  );
  return id;
}

function diagnose(orderId: string, token = adminToken) {
  return app.inject({
    method: "POST",
    url: "/api/ops/diagnose",
    payload: { order_id: orderId },
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "diagnose-test-secret",
    }),
  );
  adminId = await insertUser("admin");
  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Diagnose Kitchen', 12.97, 77.59)",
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
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await app?.close();
  await closeTestStores(stores);
});

describe("POST /api/ops/diagnose", () => {
  it("returns all seven legs with metrics and a deterministic summary", async () => {
    const orderId = await makeOrder("READY");
    await indexRider(stores.redis, riderId, 12.9701, 77.5901, true);

    const res = await diagnose(orderId);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.order_id).toBe(orderId);
    expect(body.optional_available).toBe(true);
    expect(body.unavailable).toEqual([]);
    expect(body.findings.map((finding: { leg: string }) => finding.leg).sort()).toEqual([
      "dispatch",
      "eta",
      "order",
      "payment",
      "restaurant_load",
      "rider",
      "rider_ping_age",
    ]);
    expect(body.findings.every((finding: { status: string }) => finding.status === "ok")).toBe(true);
    expect(body.execution_metrics.parallel_tasks).toBe(7);
    expect(body.execution_metrics.wall_ms).toBeGreaterThanOrEqual(0);
    expect(body.execution_metrics.serial_estimate_ms).toBeGreaterThanOrEqual(0);
    expect(body.summary).toContain("Order is READY");
    expect(body.summary).toContain("payment paid");
    expect(body.summary).toContain("No rider is assigned");
    expect(body.scope_notes.length).toBeGreaterThan(0);
  });

  it("reports an assigned rider and pending offer in the evidence", async () => {
    const orderId = await makeOrder("READY");
    await stores.db.query(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'pending', now() + interval '30 seconds')",
      [orderId, riderId],
    );
    const res = await diagnose(orderId);
    expect(res.statusCode).toBe(200);
    const dispatchLeg = res.json().findings.find((finding: { leg: string }) => finding.leg === "dispatch");
    expect(dispatchLeg.evidence.pending_offer).toMatchObject({ rider_id: riderId, expired: false });
    expect(dispatchLeg.evidence.offers_tried).toBe(1);
    expect(res.json().summary).toContain("Offer");
  });

  it("refuses non-admins with 403 and unknown orders with 404", async () => {
    const orderId = await makeOrder("READY");
    const forbidden = await diagnose(orderId, customerToken);
    expect(forbidden.statusCode).toBe(403);
    const missing = await diagnose(randomUUID());
    expect(missing.statusCode).toBe(404);
  });
});
