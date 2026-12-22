import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { signToken, type Role } from "../../src/auth/guards.js";

/**
 * Order status integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with a `_status` suffix) so
 * it can reset its schema without racing the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_status`;
  return url.toString();
})();

const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

let app: FastifyInstance;
let setupPool: Pool;

let customerId: string;
let restaurantUserId: string;
let otherRestaurantUserId: string;
let riderUserId: string;
let otherRiderUserId: string;
let adminUserId: string;

let restaurantId: string;
let riderId: string;

let customerToken: string;
let restaurantToken: string;
let otherRestaurantToken: string;
let riderToken: string;
let otherRiderToken: string;
let adminToken: string;

type InjectResponse = Awaited<ReturnType<FastifyInstance["inject"]>>;

function databaseName(databaseUrl: string): string {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
  if (!name) throw new Error(`No database name in ${databaseUrl}`);
  return name;
}

/** Connect to the maintenance database and CREATE DATABASE when missing. */
async function ensureDatabase(databaseUrl: string): Promise<void> {
  const adminUrl = new URL(databaseUrl);
  const name = databaseName(databaseUrl);
  adminUrl.pathname = "/postgres";
  const admin = createPool(adminUrl.toString());
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (existing.rowCount === 0) {
      const quoted = name.replaceAll('"', '""');
      await admin.query(`CREATE DATABASE "${quoted}"`);
    }
  } finally {
    await admin.end();
  }
}

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@status.test`, "not-a-real-hash", role, `Status ${role}`],
  );
  return id;
}

/**
 * Place an order through the API and return its id.
 *
 * Acceptance is payment-gated (Task 19); this suite is about the transition
 * table, so every order starts paid. The gate itself is covered by
 * `tests/payments/process.test.ts`.
 */
async function createOrder(): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/orders",
    payload: { restaurant_id: restaurantId, items: [{ name: "Dosa", qty: 2, unit_price: 60 }] },
    headers: { authorization: `Bearer ${customerToken}` },
  });
  expect(res.statusCode).toBe(200);
  const id: string = res.json().id;
  await app.db.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [id]);
  return id;
}

/** POST /api/orders/:id/status as the holder of `token`. */
async function setStatus(
  orderId: string,
  status: string,
  token: string,
  body: unknown = { status },
): Promise<InjectResponse> {
  return app.inject({
    method: "POST",
    url: `/api/orders/${orderId}/status`,
    payload: body as Record<string, unknown>,
    headers: { authorization: `Bearer ${token}` },
  });
}

async function assignRider(orderId: string, assignedRiderId: string): Promise<void> {
  await app.db.query("UPDATE orders SET rider_id = $2 WHERE id = $1", [orderId, assignedRiderId]);
}

/** A fresh rider with its own token, so a test never shares capacity. */
async function insertRider(capacity: number): Promise<{ riderId: string; token: string }> {
  const userId = await insertUser("rider");
  const res = await app.db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id",
    [userId, capacity],
  );
  return { riderId: res.rows[0].id, token: signToken(app, userId, "rider") };
}

/** The delivery row accept would have created, inserted directly. */
async function insertDelivery(
  orderId: string,
  deliveryRiderId: string,
  status = "assigned",
): Promise<void> {
  await app.db.query(
    "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, $3)",
    [orderId, deliveryRiderId, status],
  );
}

async function deliveryFor(orderId: string): Promise<{
  status: string;
  picked_up_at: Date | null;
  delivered_at: Date | null;
}> {
  const res = await app.db.query<{
    status: string;
    picked_up_at: Date | null;
    delivered_at: Date | null;
  }>("SELECT status, picked_up_at, delivered_at FROM deliveries WHERE order_id = $1", [orderId]);
  return res.rows[0];
}

/** The accept service's capacity count: a rider's assigned + picked-up deliveries. */
async function activeDeliveryCount(deliveryRiderId: string): Promise<number> {
  const res = await app.db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM deliveries
      WHERE rider_id = $1 AND status IN ('assigned', 'picked_up')`,
    [deliveryRiderId],
  );
  return res.rows[0].n;
}

/** A pending offer, 30 s from now. */
async function insertOffer(offerRiderId: string, orderId: string): Promise<string> {
  const res = await app.db.query<{ id: string }>(
    `INSERT INTO offers (order_id, rider_id, status, expires_at)
     VALUES ($1, $2, 'pending', now() + interval '30 seconds') RETURNING id`,
    [orderId, offerRiderId],
  );
  return res.rows[0].id;
}

function acceptOffer(
  acceptRiderId: string,
  offerId: string,
  token: string,
): Promise<InjectResponse> {
  return app.inject({
    method: "POST",
    url: `/api/riders/${acceptRiderId}/offers/${offerId}/accept`,
    headers: { authorization: `Bearer ${token}` },
  });
}

async function orderStatus(orderId: string): Promise<string> {
  const res = await app.db.query<{ status: string }>(
    "SELECT status FROM orders WHERE id = $1",
    [orderId],
  );
  return res.rows[0].status;
}

async function countEvents(orderId: string): Promise<number> {
  const res = await app.db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM order_events WHERE order_id = $1",
    [orderId],
  );
  return res.rows[0].n;
}

async function eventPairs(orderId: string): Promise<Array<[string | null, string]>> {
  const res = await app.db.query<{ from_status: string | null; to_status: string }>(
    "SELECT from_status, to_status FROM order_events WHERE order_id = $1 ORDER BY created_at, id",
    [orderId],
  );
  return res.rows.map((row) => [row.from_status, row.to_status]);
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({ DATABASE_URL: TEST_DATABASE_URL, JWT_SECRET: "status-test-secret" }),
  );

  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  otherRestaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  otherRiderUserId = await insertUser("rider");
  adminUserId = await insertUser("admin");

  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Status Test Restaurant", 12.97, 77.59],
  );
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [randomUUID(), otherRestaurantUserId, "Other Restaurant", 12.98, 77.6],
  );
  riderId = (
    await app.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;

  customerToken = signToken(app, customerId, "customer");
  restaurantToken = signToken(app, restaurantUserId, "restaurant");
  otherRestaurantToken = signToken(app, otherRestaurantUserId, "restaurant");
  riderToken = signToken(app, riderUserId, "rider");
  otherRiderToken = signToken(app, otherRiderUserId, "rider");
  adminToken = signToken(app, adminUserId, "admin");
});

afterAll(async () => {
  await app?.close();
  await setupPool?.end();
});

describe("POST /api/orders/:id/status", () => {
  it("walks the happy path and records one event per change", async () => {
    const orderId = await createOrder();

    const accepted = await setStatus(orderId, "ACCEPTED", restaurantToken);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json()).toMatchObject({
      id: orderId,
      status: "ACCEPTED",
      total: 120,
      total_cents: 12000,
      currency: "INR",
    });

    expect((await setStatus(orderId, "READY", restaurantToken)).statusCode).toBe(200);
    await assignRider(orderId, riderId);
    expect((await setStatus(orderId, "PICKED_UP", riderToken)).statusCode).toBe(200);

    const delivered = await setStatus(orderId, "DELIVERED", riderToken);
    expect(delivered.statusCode).toBe(200);
    expect(delivered.json().status).toBe("DELIVERED");

    expect(await orderStatus(orderId)).toBe("DELIVERED");
    expect(await eventPairs(orderId)).toEqual([
      ["PLACED", "ACCEPTED"],
      ["ACCEPTED", "READY"],
      ["READY", "PICKED_UP"],
      ["PICKED_UP", "DELIVERED"],
    ]);
  });

  it("rejects a skipped status with 409 ILLEGAL_TRANSITION", async () => {
    const orderId = await createOrder();

    const res = await setStatus(orderId, "READY", restaurantToken);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("ILLEGAL_TRANSITION");
    expect(await orderStatus(orderId)).toBe("PLACED");
    expect(await countEvents(orderId)).toBe(0);
  });

  it("treats reposting the current status as a 200 no-op without an event", async () => {
    const orderId = await createOrder();
    expect((await setStatus(orderId, "ACCEPTED", restaurantToken)).statusCode).toBe(200);
    expect(await countEvents(orderId)).toBe(1);

    const again = await setStatus(orderId, "ACCEPTED", restaurantToken);
    expect(again.statusCode).toBe(200);
    expect(again.json().status).toBe("ACCEPTED");
    expect(await countEvents(orderId)).toBe(1);
    expect(await orderStatus(orderId)).toBe("ACCEPTED");
  });

  it("lets only the owning restaurant accept and mark ready", async () => {
    const orderId = await createOrder();

    const asCustomer = await setStatus(orderId, "ACCEPTED", customerToken);
    expect(asCustomer.statusCode).toBe(403);
    expect(asCustomer.json().error.code).toBe("FORBIDDEN");

    const asOtherRestaurant = await setStatus(orderId, "ACCEPTED", otherRestaurantToken);
    expect(asOtherRestaurant.statusCode).toBe(403);

    expect((await setStatus(orderId, "ACCEPTED", restaurantToken)).statusCode).toBe(200);
    expect((await setStatus(orderId, "READY", customerToken)).statusCode).toBe(403);
    expect((await setStatus(orderId, "READY", restaurantToken)).statusCode).toBe(200);
    expect(await countEvents(orderId)).toBe(2);
  });

  it("lets only the assigned rider pick up and deliver", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);
    await assignRider(orderId, riderId);

    const otherRider = await setStatus(orderId, "PICKED_UP", otherRiderToken);
    expect(otherRider.statusCode).toBe(403);
    expect(otherRider.json().error.code).toBe("FORBIDDEN");

    const restaurant = await setStatus(orderId, "PICKED_UP", restaurantToken);
    expect(restaurant.statusCode).toBe(403);

    expect((await setStatus(orderId, "PICKED_UP", riderToken)).statusCode).toBe(200);
    expect((await setStatus(orderId, "DELIVERED", otherRiderToken)).statusCode).toBe(403);
    expect((await setStatus(orderId, "DELIVERED", riderToken)).statusCode).toBe(200);
  });

  it("lets the customer cancel before READY, but not after", async () => {
    const placed = await createOrder();
    const cancelled = await setStatus(placed, "CANCELLED", customerToken);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json().status).toBe("CANCELLED");
    expect(await eventPairs(placed)).toEqual([["PLACED", "CANCELLED"]]);

    const ready = await createOrder();
    await setStatus(ready, "ACCEPTED", restaurantToken);
    await setStatus(ready, "READY", restaurantToken);

    const refused = await setStatus(ready, "CANCELLED", customerToken);
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe("FORBIDDEN");

    const byAdmin = await setStatus(ready, "CANCELLED", adminToken);
    expect(byAdmin.statusCode).toBe(200);
    expect(byAdmin.json().status).toBe("CANCELLED");
  });

  it("cancels a picked-up order only for admin", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);
    await assignRider(orderId, riderId);
    await setStatus(orderId, "PICKED_UP", riderToken);

    expect((await setStatus(orderId, "CANCELLED", customerToken)).statusCode).toBe(403);
    expect((await setStatus(orderId, "CANCELLED", riderToken)).statusCode).toBe(403);
    expect((await setStatus(orderId, "CANCELLED", restaurantToken)).statusCode).toBe(403);
    expect((await setStatus(orderId, "CANCELLED", adminToken)).statusCode).toBe(200);
  });

  it("marks the delivery delivered and frees the rider's capacity", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);
    await assignRider(orderId, riderId);
    await insertDelivery(orderId, riderId);

    expect((await setStatus(orderId, "PICKED_UP", riderToken)).statusCode).toBe(200);
    expect((await setStatus(orderId, "DELIVERED", riderToken)).statusCode).toBe(200);

    const delivery = await deliveryFor(orderId);
    expect(delivery.status).toBe("delivered");
    expect(delivery.delivered_at).not.toBeNull();
    expect(await activeDeliveryCount(riderId)).toBe(0);
  });

  it("lets a capacity-1 rider accept a new offer after delivering", async () => {
    const capacityRider = await insertRider(1);

    const first = await createOrder();
    await setStatus(first, "ACCEPTED", restaurantToken);
    await setStatus(first, "READY", restaurantToken);
    const firstOffer = await insertOffer(capacityRider.riderId, first);
    const firstAccepted = await acceptOffer(capacityRider.riderId, firstOffer, capacityRider.token);
    expect(firstAccepted.statusCode).toBe(200);

    expect((await setStatus(first, "PICKED_UP", capacityRider.token)).statusCode).toBe(200);
    expect((await setStatus(first, "DELIVERED", capacityRider.token)).statusCode).toBe(200);
    expect(await activeDeliveryCount(capacityRider.riderId)).toBe(0);

    const second = await createOrder();
    await setStatus(second, "ACCEPTED", restaurantToken);
    await setStatus(second, "READY", restaurantToken);
    const secondOffer = await insertOffer(capacityRider.riderId, second);
    const accepted = await acceptOffer(capacityRider.riderId, secondOffer, capacityRider.token);
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().order_id).toBe(second);
  });

  it("marks the delivery cancelled when an assigned order is cancelled", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);
    await assignRider(orderId, riderId);
    await insertDelivery(orderId, riderId);

    expect((await setStatus(orderId, "CANCELLED", adminToken)).statusCode).toBe(200);
    expect((await deliveryFor(orderId)).status).toBe("cancelled");
    expect(await activeDeliveryCount(riderId)).toBe(0);
  });

  it("does not touch the delivery on a no-op re-post", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);
    await assignRider(orderId, riderId);
    await insertDelivery(orderId, riderId);
    await setStatus(orderId, "PICKED_UP", riderToken);

    const before = await deliveryFor(orderId);
    expect(before.status).toBe("picked_up");
    expect(before.picked_up_at).not.toBeNull();

    expect((await setStatus(orderId, "PICKED_UP", riderToken)).statusCode).toBe(200);

    const after = await deliveryFor(orderId);
    expect(after.status).toBe("picked_up");
    expect(after.picked_up_at).toEqual(before.picked_up_at);
  });

  it("returns 404 for an unknown order", async () => {
    const res = await setStatus(randomUUID(), "ACCEPTED", restaurantToken);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("validates the order id and the status body", async () => {
    const orderId = await createOrder();

    const badId = await setStatus("not-a-uuid", "ACCEPTED", restaurantToken);
    expect(badId.statusCode).toBe(400);
    expect(badId.json().error.code).toBe("VALIDATION_ERROR");

    const badStatus = await setStatus(orderId, "NOT_A_STATUS", restaurantToken);
    expect(badStatus.statusCode).toBe(400);
    expect(badStatus.json().error.code).toBe("VALIDATION_ERROR");

    const missing = await setStatus(orderId, "", restaurantToken, {});
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("requires authentication", async () => {
    const orderId = await createOrder();
    const res = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      payload: { status: "ACCEPTED" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });
});
