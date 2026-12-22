import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { signToken } from "../../src/auth/guards.js";

/**
 * Order creation integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with an `_orders` suffix)
 * so it can reset its schema without racing the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_orders`;
  return url.toString();
})();

const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

/** Restaurant coordinates used as the delivery default in tests. */
const RESTAURANT_AT = { lat: 12.97, lng: 77.59 };

let app: FastifyInstance;
let setupPool: Pool;
let customerId: string;
let otherCustomerId: string;
let restaurantId: string;
let restaurantUserId: string;
let customerToken: string;
let restaurantToken: string;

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

async function insertUser(role: "customer" | "restaurant"): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@orders.test`, "not-a-real-hash", role, `Orders ${role}`],
  );
  return id;
}

/** POST /api/orders with a customer token and an optional idempotency key. */
async function postOrder(
  body: unknown,
  key?: string,
  token: string = customerToken,
): Promise<InjectResponse> {
  return app.inject({
    method: "POST",
    url: "/api/orders",
    payload: body as Record<string, unknown>,
    headers: {
      authorization: `Bearer ${token}`,
      ...(key === undefined ? {} : { "idempotency-key": key }),
    },
  });
}

async function countOrders(): Promise<number> {
  const res = await app.db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders");
  return res.rows[0].n;
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({ DATABASE_URL: TEST_DATABASE_URL, JWT_SECRET: "orders-test-secret" }),
  );

  customerId = await insertUser("customer");
  otherCustomerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Orders Test Restaurant", RESTAURANT_AT.lat, RESTAURANT_AT.lng],
  );

  customerToken = signToken(app, customerId, "customer");
  restaurantToken = signToken(app, restaurantUserId, "restaurant");
});

afterAll(async () => {
  await app?.close();
  await setupPool?.end();
});

describe("POST /api/orders", () => {
  it("creates an order with computed total", async () => {
    const res = await postOrder(
      {
        items: [{ name: "Dosa", qty: 2, unit_price: 120 }],
        restaurant_id: restaurantId,
        delivery: { lat: 12.98, lng: 77.6 },
      },
      "key-create",
    );
    expect(res.statusCode).toBe(200);

    const order = res.json();
    // Order JSON at the top level, never wrapped in {order: ...}.
    expect(order.order).toBeUndefined();
    expect(order.id).toEqual(expect.any(String));
    expect(order.status).toBe("PLACED");
    expect(order.total).toBe(240);
    expect(order.total_cents).toBe(24000);
    expect(order.currency).toBe("INR");
    expect(order.restaurant_id).toBe(restaurantId);
    expect(order.customer_id).toBe(customerId);
    expect(order.rider_id).toBeNull();
    expect(order.created_at).toEqual(expect.any(String));
    expect(order.items).toEqual([{ name: "Dosa", qty: 2, unit_price: 120 }]);

    // Delivery coordinates come from the request.
    const stored = await app.db.query<{ delivery_lat: number; delivery_lng: number }>(
      "SELECT delivery_lat, delivery_lng FROM orders WHERE id = $1",
      [order.id],
    );
    expect(stored.rows[0]).toEqual({ delivery_lat: 12.98, delivery_lng: 77.6 });
  });

  it("replays the same key and body", async () => {
    const body = {
      items: [{ name: "Idli", qty: 3, unit_price: 40 }],
      restaurant_id: restaurantId,
    };
    const before = await countOrders();
    const a = await postOrder(body, "key-replay");
    const b = await postOrder(body, "key-replay");

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
    expect(b.json()).toEqual(a.json());
    expect(await countOrders()).toBe(before + 1);
  });

  it("rejects the same key with a different body", async () => {
    const body = {
      items: [{ name: "Vada", qty: 2, unit_price: 30 }],
      restaurant_id: restaurantId,
    };
    expect((await postOrder(body, "key-conflict")).statusCode).toBe(200);

    const res = await postOrder(
      { ...body, items: [{ name: "Idli", qty: 1, unit_price: 50 }] },
      "key-conflict",
    );
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("CONFLICT");
  });

  it("works without the header", async () => {
    const body = {
      items: [{ name: "Poori", qty: 1, unit_price: 60 }],
      restaurant_id: restaurantId,
    };
    const before = await countOrders();
    const a = await postOrder(body);
    const b = await postOrder(body);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(b.json().id).not.toBe(a.json().id);
    expect(await countOrders()).toBe(before + 2);
  });

  it("accepts camelCase and price aliases with flat delivery coordinates", async () => {
    const res = await postOrder(
      {
        restaurantId,
        items: [{ name: "Pongal", qty: 2, price: 55.5 }],
        delivery_lat: 13.01,
        delivery_lng: 77.62,
      },
      "key-aliases",
    );
    expect(res.statusCode).toBe(200);
    const order = res.json();
    expect(order.total_cents).toBe(11100);
    expect(order.total).toBe(111);

    const stored = await app.db.query<{ delivery_lat: number; delivery_lng: number }>(
      "SELECT delivery_lat, delivery_lng FROM orders WHERE id = $1",
      [order.id],
    );
    expect(stored.rows[0]).toEqual({ delivery_lat: 13.01, delivery_lng: 77.62 });
  });

  it("defaults delivery to the restaurant coordinates", async () => {
    const res = await postOrder(
      { items: [{ name: "Upma", qty: 1, unit_price: 45 }], restaurant_id: restaurantId },
      "key-default-delivery",
    );
    expect(res.statusCode).toBe(200);
    const stored = await app.db.query<{ delivery_lat: number; delivery_lng: number }>(
      "SELECT delivery_lat, delivery_lng FROM orders WHERE id = $1",
      [res.json().id],
    );
    expect(stored.rows[0]).toEqual({
      delivery_lat: RESTAURANT_AT.lat,
      delivery_lng: RESTAURANT_AT.lng,
    });
  });

  it("uses total when there are no items and requires one", async () => {
    const ok = await postOrder({ restaurant_id: restaurantId, total: 199.5 }, "key-total");
    expect(ok.statusCode).toBe(200);
    expect(ok.json().total_cents).toBe(19950);
    expect(ok.json().total).toBe(199.5);
    expect(ok.json().items).toEqual([]);

    const okCents = await postOrder(
      { restaurant_id: restaurantId, total_cents: 12345 },
      "key-total-cents",
    );
    expect(okCents.statusCode).toBe(200);
    expect(okCents.json().total).toBe(123.45);

    const missing = await postOrder({ restaurant_id: restaurantId }, "key-no-total");
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("scopes idempotency keys per user", async () => {
    const body = { items: [{ name: "Bonda", qty: 1, unit_price: 25 }], restaurant_id: restaurantId };
    const first = await postOrder(body, "key-shared");
    const otherToken = signToken(app, otherCustomerId, "customer");
    const second = await postOrder(body, "key-shared", otherToken);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().id).not.toBe(first.json().id);
    expect(second.json().customer_id).toBe(otherCustomerId);
  });

  it("requires a customer token", async () => {
    const body = { items: [{ name: "Dosa", qty: 1, unit_price: 10 }], restaurant_id: restaurantId };

    const anonymous = await app.inject({ method: "POST", url: "/api/orders", payload: body });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe("UNAUTHORIZED");

    const wrongRole = await postOrder(body, undefined, restaurantToken);
    expect(wrongRole.statusCode).toBe(403);
    expect(wrongRole.json().error.code).toBe("FORBIDDEN");
  });

  it("rejects an unknown restaurant", async () => {
    const res = await postOrder(
      { restaurant_id: randomUUID(), items: [{ name: "Dosa", qty: 1, unit_price: 10 }] },
      "key-no-restaurant",
    );
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("validates the body", async () => {
    const noRestaurant = await postOrder({
      items: [{ name: "Dosa", qty: 1, unit_price: 10 }],
    });
    expect(noRestaurant.statusCode).toBe(400);
    expect(noRestaurant.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("accepts string items as name-only lines (R9)", async () => {
    const res = await postOrder({ items: ["Dosa"], restaurant_id: restaurantId }, "key-string-item");
    expect(res.statusCode).toBe(200);
    const order = res.json();
    // A string item is {name, qty 1, price 0}, so the computed total is zero.
    expect(order.items).toEqual([{ name: "Dosa", qty: 1, unit_price: 0 }]);
    expect(order.total_cents).toBe(0);

    const empty = await postOrder({ items: [""], restaurant_id: restaurantId });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects out-of-range delivery coordinates", async () => {
    const base = { restaurant_id: restaurantId, items: [{ name: "Dosa", qty: 1 }] };

    const latHigh = await postOrder({ ...base, delivery: { lat: 90.1, lng: 77.59 } });
    expect(latHigh.statusCode).toBe(400);
    expect(latHigh.json().error.code).toBe("VALIDATION_ERROR");

    const latLow = await postOrder({ ...base, delivery: { lat: -90.1, lng: 77.59 } });
    expect(latLow.statusCode).toBe(400);

    const lngHigh = await postOrder({ ...base, delivery: { lat: 12.97, lng: 180.1 } });
    expect(lngHigh.statusCode).toBe(400);

    const lngLow = await postOrder({ ...base, delivery_lat: 12.97, delivery_lng: -180.1 });
    expect(lngLow.statusCode).toBe(400);

    // The boundaries themselves are valid coordinates.
    const edge = await postOrder({ ...base, delivery: { lat: 90, lng: -180 } });
    expect(edge.statusCode).toBe(200);
  });
});
