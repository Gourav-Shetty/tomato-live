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
 * Order detail integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with a `_get` suffix) so it
 * can reset its schema without racing the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_get`;
  return url.toString();
})();

const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

let app: FastifyInstance;
let setupPool: Pool;

let customerId: string;
let otherCustomerId: string;
let restaurantUserId: string;
let otherRestaurantUserId: string;
let riderUserId: string;
let otherRiderUserId: string;
let adminUserId: string;

let restaurantId: string;
let riderId: string;

let customerToken: string;
let otherCustomerToken: string;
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
    [id, `${role}-${id}@get.test`, "not-a-real-hash", role, `Get ${role}`],
  );
  return id;
}

/** Place an order through the API as the owner customer. */
async function createOrder(): Promise<Record<string, unknown>> {
  const res = await app.inject({
    method: "POST",
    url: "/api/orders",
    payload: {
      restaurant_id: restaurantId,
      items: [
        { name: "Dosa", qty: 2, unit_price: 60 },
        { name: "Idli", qty: 1, unit_price: 20 },
      ],
    },
    headers: { authorization: `Bearer ${customerToken}` },
  });
  expect(res.statusCode).toBe(200);
  return res.json();
}

/** GET /api/orders/:id as the holder of `token`. */
async function getOrder(orderId: string, token?: string): Promise<InjectResponse> {
  return app.inject({
    method: "GET",
    url: `/api/orders/${orderId}`,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

async function assignRider(orderId: string, assignedRiderId: string): Promise<void> {
  await app.db.query("UPDATE orders SET rider_id = $2 WHERE id = $1", [orderId, assignedRiderId]);
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({ DATABASE_URL: TEST_DATABASE_URL, JWT_SECRET: "get-test-secret" }),
  );

  customerId = await insertUser("customer");
  otherCustomerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  otherRestaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  otherRiderUserId = await insertUser("rider");
  adminUserId = await insertUser("admin");

  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Get Test Restaurant", 12.97, 77.59],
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
  await app.db.query("INSERT INTO riders (user_id) VALUES ($1)", [otherRiderUserId]);

  customerToken = signToken(app, customerId, "customer");
  otherCustomerToken = signToken(app, otherCustomerId, "customer");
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

describe("GET /api/orders/:id", () => {
  it("returns the order to its customer with id, status, total and items", async () => {
    const created = await createOrder();

    const res = await getOrder(created.id as string, customerToken);
    expect(res.statusCode).toBe(200);
    const order = res.json();
    expect(order.id).toBe(created.id);
    expect(order.status).toBe("PLACED");
    expect(order.total).toBe(140);
    expect(order.total_cents).toBe(14000);
    expect(order.currency).toBe("INR");
    expect(order.customer_id).toBe(customerId);
    expect(order.items).toHaveLength(2);
    expect(order.items).toEqual(
      expect.arrayContaining([
        { name: "Dosa", qty: 2, unit_price: 60 },
        { name: "Idli", qty: 1, unit_price: 20 },
      ]),
    );
  });

  it("hides the order from another customer with 403 FORBIDDEN", async () => {
    const created = await createOrder();

    const res = await getOrder(created.id as string, otherCustomerToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("returns the order to the restaurant that owns it, not to another restaurant", async () => {
    const created = await createOrder();
    const orderId = created.id as string;

    expect((await getOrder(orderId, restaurantToken)).statusCode).toBe(200);

    const other = await getOrder(orderId, otherRestaurantToken);
    expect(other.statusCode).toBe(403);
    expect(other.json().error.code).toBe("FORBIDDEN");
  });

  it("returns the order to its assigned rider, not to another rider", async () => {
    const created = await createOrder();
    const orderId = created.id as string;
    await assignRider(orderId, riderId);

    const assigned = await getOrder(orderId, riderToken);
    expect(assigned.statusCode).toBe(200);
    expect(assigned.json().rider_id).toBe(riderId);

    const other = await getOrder(orderId, otherRiderToken);
    expect(other.statusCode).toBe(403);
    expect(other.json().error.code).toBe("FORBIDDEN");
  });

  it("returns the order to an admin", async () => {
    const created = await createOrder();
    const res = await getOrder(created.id as string, adminToken);
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(created.id);
  });

  it("returns 404 NOT_FOUND for an unknown order", async () => {
    const res = await getOrder(randomUUID(), adminToken);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("requires authentication", async () => {
    const created = await createOrder();
    const res = await getOrder(created.id as string);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("validates the order id", async () => {
    const res = await getOrder("not-a-uuid", customerToken);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });
});
