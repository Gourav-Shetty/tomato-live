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
 * Rider pending-offers listing integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with an `_offers_list`
 * suffix) and Redis database 1, so it cannot race the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_offers_list`;
  return url.toString();
})();

/** Redis URL forced to database index 1 for test isolation. */
const TEST_REDIS_URL = (() => {
  const base = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? "redis://localhost:6379";
  const url = new URL(base);
  url.pathname = "/1";
  return url.toString();
})();

const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

let app: FastifyInstance;
let setupPool: Pool;

let customerUserId: string;
let restaurantId: string;

type RiderFixture = { riderId: string; token: string };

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
    [id, `${role}-${id}@offers-list.test`, "not-a-real-hash", role, `Offers ${role}`],
  );
  return id;
}

/** A fresh rider with a token, so tests never see each other's offers. */
async function createRider(): Promise<RiderFixture> {
  const userId = await insertUser("rider");
  const res = await app.db.query<{ id: string }>(
    "INSERT INTO riders (user_id) VALUES ($1) RETURNING id",
    [userId],
  );
  return { riderId: res.rows[0].id, token: signToken(app, userId, "rider") };
}

async function insertOrder(): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO orders (id, customer_id, restaurant_id, total_cents) VALUES ($1, $2, $3, $4)",
    [id, customerUserId, restaurantId, 10000],
  );
  return id;
}

/** Insert an offer on its own order (the schema allows one pending per order). */
async function insertOffer(
  riderId: string,
  status: "pending" | "expired" | "accepted" | "declined" | "cancelled",
  createdAt?: Date,
): Promise<{ offerId: string; orderId: string }> {
  const orderId = await insertOrder();
  const offerId = randomUUID();
  const expiresAt =
    status === "pending" ? new Date(Date.now() + 30_000) : new Date(Date.now() - 30_000);
  await app.db.query(
    "INSERT INTO offers (id, order_id, rider_id, status, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
    [offerId, orderId, riderId, status, expiresAt, createdAt ?? new Date()],
  );
  return { offerId, orderId };
}

function getOffers(riderId: string, token?: string) {
  return app.inject({
    method: "GET",
    url: `/api/riders/${riderId}/offers`,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      REDIS_URL: TEST_REDIS_URL,
      JWT_SECRET: "offers-list-test-secret",
    }),
  );

  customerUserId = await insertUser("customer");
  const restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Offers Test Restaurant", 12.97, 77.59],
  );
});

afterAll(async () => {
  await app?.close();
  await setupPool?.end();
});

describe("GET /api/riders/:id/offers", () => {
  it("returns exactly the rider's pending offers as {offers:[{offer_id,order_id}]}", async () => {
    const rider = await createRider();
    const first = await insertOffer(rider.riderId, "pending", new Date(Date.now() - 2_000));
    const second = await insertOffer(rider.riderId, "pending", new Date(Date.now() - 1_000));
    // Non-pending offers must never show up in the listing.
    await insertOffer(rider.riderId, "expired");
    await insertOffer(rider.riderId, "accepted");
    await insertOffer(rider.riderId, "declined");
    await insertOffer(rider.riderId, "cancelled");

    const res = await getOffers(rider.riderId, rider.token);
    expect(res.statusCode).toBe(200);

    const body = res.json();
    // Exactly one top-level key, and exactly the two pending offers.
    expect(Object.keys(body)).toEqual(["offers"]);
    expect(body.offers).toHaveLength(2);
    expect(body.offers).toEqual(
      expect.arrayContaining([
        { offer_id: first.offerId, order_id: first.orderId },
        { offer_id: second.offerId, order_id: second.orderId },
      ]),
    );
    // Each element has exactly offer_id and order_id, nothing else.
    for (const offer of body.offers) {
      expect(Object.keys(offer).sort()).toEqual(["offer_id", "order_id"]);
    }
  });

  it("returns an empty offers array when the rider has no pending offers", async () => {
    const rider = await createRider();
    await insertOffer(rider.riderId, "expired");

    const res = await getOffers(rider.riderId, rider.token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ offers: [] });
  });

  it("keeps each rider's offers private to that rider", async () => {
    const owner = await createRider();
    const other = await createRider();
    const offer = await insertOffer(owner.riderId, "pending");

    const otherList = await getOffers(other.riderId, other.token);
    expect(otherList.statusCode).toBe(200);
    expect(otherList.json()).toEqual({ offers: [] });

    const forbidden = await getOffers(owner.riderId, other.token);
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().error.code).toBe("FORBIDDEN");

    const ownerList = await getOffers(owner.riderId, owner.token);
    expect(ownerList.json()).toEqual({
      offers: [{ offer_id: offer.offerId, order_id: offer.orderId }],
    });
  });

  it("lets an admin list any rider's offers", async () => {
    const rider = await createRider();
    const offer = await insertOffer(rider.riderId, "pending");
    const adminUserId = await insertUser("admin");
    const adminToken = signToken(app, adminUserId, "admin");

    const res = await getOffers(rider.riderId, adminToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      offers: [{ offer_id: offer.offerId, order_id: offer.orderId }],
    });
  });

  it("rejects a non-rider, non-admin role with 403", async () => {
    const rider = await createRider();
    const customerToken = signToken(app, customerUserId, "customer");

    const res = await getOffers(rider.riderId, customerToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("returns 404 NOT_FOUND for an unknown rider", async () => {
    const adminUserId = await insertUser("admin");
    const adminToken = signToken(app, adminUserId, "admin");

    const res = await getOffers(randomUUID(), adminToken);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("requires authentication", async () => {
    const rider = await createRider();
    const res = await getOffers(rider.riderId);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("validates the rider id", async () => {
    const adminUserId = await insertUser("admin");
    const adminToken = signToken(app, adminUserId, "admin");

    const res = await getOffers("not-a-uuid", adminToken);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });
});
