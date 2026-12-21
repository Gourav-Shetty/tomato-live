import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  createOfferTimeoutQueue,
  OFFER_TIMEOUT_JOB_NAME,
  offerTimeoutJobId,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";

/**
 * Offer accept integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with an `_accept` suffix)
 * and Redis database 1, so it cannot race the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_accept`;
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
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;

let customerUserId: string;
let restaurantId: string;

type RiderFixture = { riderId: string; userId: string; token: string };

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
    [id, `${role}-${id}@accept.test`, "not-a-real-hash", role, `Accept ${role}`],
  );
  return id;
}

/** A fresh rider with a token, so tests never share capacity or deliveries. */
async function createRider(capacity = 2): Promise<RiderFixture> {
  const userId = await insertUser("rider");
  const res = await app.db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id",
    [userId, capacity],
  );
  return { riderId: res.rows[0].id, userId, token: signToken(app, userId, "rider") };
}

async function insertOrder(
  opts: { status?: string; paymentStatus?: string; riderId?: string | null } = {},
): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      customerUserId,
      restaurantId,
      opts.status ?? "READY",
      opts.paymentStatus ?? "paid",
      10_000,
      opts.riderId ?? null,
    ],
  );
  return id;
}

/** A pending offer, 30 s from now unless the test forces an expiry. */
async function insertOffer(
  riderId: string,
  orderId: string,
  expiresAt = new Date(Date.now() + 30_000),
): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO offers (id, order_id, rider_id, status, expires_at) VALUES ($1, $2, $3, 'pending', $4)",
    [id, orderId, riderId, expiresAt],
  );
  return id;
}

/** One active delivery for the rider, on its own order. */
async function addActiveDelivery(riderId: string, status = "assigned"): Promise<void> {
  const orderId = await insertOrder({ status: "PICKED_UP", riderId });
  await app.db.query(
    "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, $3)",
    [orderId, riderId, status],
  );
}

function accept(riderId: string, offerId: string, token?: string): Promise<InjectResponse> {
  return app.inject({
    method: "POST",
    url: `/api/riders/${riderId}/offers/${offerId}/accept`,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

async function orderRiderId(orderId: string): Promise<string | null> {
  const res = await app.db.query<{ rider_id: string | null }>(
    "SELECT rider_id FROM orders WHERE id = $1",
    [orderId],
  );
  return res.rows[0].rider_id;
}

async function offerStatus(offerId: string): Promise<string> {
  const res = await app.db.query<{ status: string }>("SELECT status FROM offers WHERE id = $1", [
    offerId,
  ]);
  return res.rows[0].status;
}

async function deliveriesFor(orderId: string): Promise<Array<{ rider_id: string; status: string }>> {
  const res = await app.db.query<{ rider_id: string; status: string }>(
    "SELECT rider_id, status FROM deliveries WHERE order_id = $1",
    [orderId],
  );
  return res.rows;
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  offerTimeoutQueue = createOfferTimeoutQueue(TEST_REDIS_URL);
  app = await buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      REDIS_URL: TEST_REDIS_URL,
      JWT_SECRET: "accept-test-secret",
    }),
    { offerTimeoutQueue },
  );

  customerUserId = await insertUser("customer");
  const restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Accept Test Restaurant", 12.97, 77.59],
  );
});

beforeEach(async () => {
  // Only database 1 is ever flushed; other suites may use database 0.
  await app.redis.flushdb();
});

afterAll(async () => {
  await offerTimeoutQueue?.close();
  await app?.redis.flushdb();
  await app?.close();
  await setupPool?.end();
});

describe("POST /api/riders/:id/offers/:offerId/accept", () => {
  it("assigns the order and creates a delivery", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);

    const res = await accept(rider.riderId, offerId, rider.token);
    expect(res.statusCode).toBe(200);

    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(["delivery_id", "order_id", "rider_id"]);
    expect(body.order_id).toBe(orderId);
    expect(body.rider_id).toBe(rider.riderId);

    expect(await orderRiderId(orderId)).toBe(rider.riderId);
    expect(await offerStatus(offerId)).toBe("accepted");
    expect(await deliveriesFor(orderId)).toEqual([
      { rider_id: rider.riderId, status: "assigned" },
    ]);
    expect(body.delivery_id).toEqual(expect.any(String));
  });

  it("rejects an offer for another rider", async () => {
    const rider = await createRider();
    const other = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(other.riderId, orderId);

    const res = await accept(rider.riderId, offerId, rider.token);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");

    // The offer is untouched and the order stays unassigned.
    expect(await offerStatus(offerId)).toBe("pending");
    expect(await orderRiderId(orderId)).toBeNull();
  });

  it("rejects an expired offer even if still pending", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);
    await app.db.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id=$1", [
      offerId,
    ]);

    const res = await accept(rider.riderId, offerId, rider.token);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("OFFER_EXPIRED");

    // A late accept never assigns and the offer is truthfully expired.
    expect(await offerStatus(offerId)).toBe("expired");
    expect(await orderRiderId(orderId)).toBeNull();
    expect(await deliveriesFor(orderId)).toHaveLength(0);
  });

  it("rejects when the rider is at capacity", async () => {
    const rider = await createRider(1);
    await addActiveDelivery(rider.riderId);
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);

    const res = await accept(rider.riderId, offerId, rider.token);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("RIDER_AT_CAPACITY");

    expect(await offerStatus(offerId)).toBe("expired");
    expect(await orderRiderId(orderId)).toBeNull();
    expect(await deliveriesFor(orderId)).toHaveLength(0);
  });

  it("rejects a second accept of the same offer", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);

    const first = await accept(rider.riderId, offerId, rider.token);
    expect(first.statusCode).toBe(200);

    const second = await accept(rider.riderId, offerId, rider.token);
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe("OFFER_ALREADY_HANDLED");

    // Still exactly one delivery and one rider for the order.
    expect(await deliveriesFor(orderId)).toHaveLength(1);
    expect(await orderRiderId(orderId)).toBe(rider.riderId);
  });

  it("lets exactly one of two racing accepts win", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);

    const responses = await Promise.all([
      accept(rider.riderId, offerId, rider.token),
      accept(rider.riderId, offerId, rider.token),
    ]);
    const codes = responses.map((res) => res.statusCode).sort();
    expect(codes).toEqual([200, 409]);

    const loser = responses.find((res) => res.statusCode === 409);
    expect(loser?.json().error.code).toBe("OFFER_ALREADY_HANDLED");
    expect(await deliveriesFor(orderId)).toHaveLength(1);
  });

  it("returns 404 for an unknown offer", async () => {
    const rider = await createRider();

    const res = await accept(rider.riderId, randomUUID(), rider.token);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("rejects an order that already has a rider with 409 CONFLICT", async () => {
    const rider = await createRider();
    const other = await createRider();
    const orderId = await insertOrder({ riderId: other.riderId });
    const offerId = await insertOffer(rider.riderId, orderId);

    const res = await accept(rider.riderId, offerId, rider.token);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("CONFLICT");

    expect(await offerStatus(offerId)).toBe("cancelled");
    expect(await orderRiderId(orderId)).toBe(other.riderId);
    expect(await deliveriesFor(orderId)).toHaveLength(0);
  });

  it("rejects an order that is not READY or not paid with 409 CONFLICT", async () => {
    const rider = await createRider();

    const notReadyOrder = await insertOrder({ status: "ACCEPTED" });
    const notReadyOffer = await insertOffer(rider.riderId, notReadyOrder);
    const notReady = await accept(rider.riderId, notReadyOffer, rider.token);
    expect(notReady.statusCode).toBe(409);
    expect(notReady.json().error.code).toBe("CONFLICT");

    const unpaidOrder = await insertOrder({ paymentStatus: "pending" });
    const unpaidOffer = await insertOffer(rider.riderId, unpaidOrder);
    const unpaid = await accept(rider.riderId, unpaidOffer, rider.token);
    expect(unpaid.statusCode).toBe(409);
    expect(unpaid.json().error.code).toBe("CONFLICT");

    expect(await orderRiderId(notReadyOrder)).toBeNull();
    expect(await orderRiderId(unpaidOrder)).toBeNull();
  });

  it("removes the offer's timeout job after the accept commits", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);
    await offerTimeoutQueue.add(
      OFFER_TIMEOUT_JOB_NAME,
      { offerId },
      { delay: 30_000, jobId: offerTimeoutJobId(offerId), removeOnComplete: true },
    );
    expect(await offerTimeoutQueue.getJob(offerTimeoutJobId(offerId))).toBeDefined();

    const res = await accept(rider.riderId, offerId, rider.token);
    expect(res.statusCode).toBe(200);
    expect(await offerTimeoutQueue.getJob(offerTimeoutJobId(offerId))).toBeUndefined();
  });

  it("publishes offer_accepted and rider_assigned", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);

    const subscriber = app.redis.duplicate();
    const messages: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    subscriber.on("message", (channel: string, message: string) => {
      messages.push({ channel, payload: JSON.parse(message) as Record<string, unknown> });
    });
    await subscriber.subscribe(`order:${orderId}`, `rider:${rider.riderId}`);
    try {
      const res = await accept(rider.riderId, offerId, rider.token);
      expect(res.statusCode).toBe(200);
      const deliveryId = res.json().delivery_id;

      await vi.waitFor(() => expect(messages).toHaveLength(3));
      const accepted = messages.filter((m) => m.payload.type === "offer_accepted");
      const assigned = messages.filter((m) => m.payload.type === "rider_assigned");
      expect(accepted).toHaveLength(2);
      expect(assigned).toHaveLength(1);
      expect(accepted.map((m) => m.channel).sort()).toEqual(
        [`order:${orderId}`, `rider:${rider.riderId}`].sort(),
      );
      for (const message of [...accepted, ...assigned]) {
        expect(message.payload).toMatchObject({
          order_id: orderId,
          rider_id: rider.riderId,
          delivery_id: deliveryId,
        });
      }
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });

  it("requires authentication", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);

    const res = await accept(rider.riderId, offerId);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("rejects a role that cannot act on offers", async () => {
    const rider = await createRider();
    const orderId = await insertOrder();
    const offerId = await insertOffer(rider.riderId, orderId);
    const customerToken = signToken(app, customerUserId, "customer");

    const res = await accept(rider.riderId, offerId, customerToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("validates the ids", async () => {
    const rider = await createRider();

    const res = await accept(rider.riderId, "not-a-uuid", rider.token);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });
});
