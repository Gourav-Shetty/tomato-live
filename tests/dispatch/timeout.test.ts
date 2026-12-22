import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createRedis, closeRedis } from "../../src/redis/client.js";
import type { Role } from "../../src/auth/guards.js";
import { acceptOffer } from "../../src/modules/riders/acceptService.js";
import {
  createDispatchQueue,
  enqueueDispatch,
  type DispatchJobData,
} from "../../src/modules/dispatch/queue.js";
import {
  handleOfferTimeout,
  processOfferTimeoutJob,
  type OfferTimeoutDeps,
} from "../../src/modules/dispatch/timeoutService.js";

/**
 * Offer timeout integration test.
 *
 * Runs against its own database (`_timeout` suffix) and Redis database 1. The
 * timeout handler is called directly with crafted rows - no test ever waits on
 * a real 30 s timer, and no live worker runs.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_timeout`;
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

let setupPool: Pool;
let db: Pool;
let redis: Redis;
let dispatchQueue: Queue<DispatchJobData>;
let deps: OfferTimeoutDeps;

let customerId: string;
let restaurantId: string;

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
  await db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@timeout.test`, "not-a-real-hash", role, `Timeout ${role}`],
  );
  return id;
}

async function makeRestaurant(): Promise<string> {
  const ownerUserId = await insertUser("restaurant");
  const id = randomUUID();
  await db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [id, ownerUserId, "Timeout Test Restaurant", 12.97, 77.59],
  );
  return id;
}

async function makeRider(): Promise<string> {
  const userId = await insertUser("rider");
  const res = await db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity, status) VALUES ($1, $2, $3) RETURNING id",
    [userId, 2, "available"],
  );
  return res.rows[0].id;
}

async function makeOrder(
  opts: { status?: string; riderId?: string | null } = {},
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, 'paid', $5, $6)`,
    [id, customerId, restaurantId, opts.status ?? "READY", 10_000, opts.riderId ?? null],
  );
  return id;
}

/** A pending offer, 30 s from now unless the test forces an expiry. */
async function insertOffer(
  riderId: string,
  orderId: string,
  opts: { status?: string; expiresAt?: Date } = {},
): Promise<string> {
  const id = randomUUID();
  await db.query(
    "INSERT INTO offers (id, order_id, rider_id, status, expires_at) VALUES ($1, $2, $3, $4, $5)",
    [id, orderId, riderId, opts.status ?? "pending", opts.expiresAt ?? new Date(Date.now() + 30_000)],
  );
  return id;
}

async function offerStatus(offerId: string): Promise<string> {
  const res = await db.query<{ status: string }>("SELECT status FROM offers WHERE id = $1", [
    offerId,
  ]);
  return res.rows[0].status;
}

async function orderRiderId(orderId: string): Promise<string | null> {
  const res = await db.query<{ rider_id: string | null }>(
    "SELECT rider_id FROM orders WHERE id = $1",
    [orderId],
  );
  return res.rows[0].rider_id;
}

beforeAll(async () => {
  setupPool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  db = createPool(TEST_DATABASE_URL);
  redis = createRedis(TEST_REDIS_URL);
  dispatchQueue = createDispatchQueue(TEST_REDIS_URL);
  deps = { db, redis, dispatchQueue };

  customerId = await insertUser("customer");
  restaurantId = await makeRestaurant();
});

beforeEach(async () => {
  // Only database 1 is ever flushed; other suites may use database 0.
  await redis.flushdb();
});

afterAll(async () => {
  await dispatchQueue?.close();
  await redis?.flushdb();
  if (redis) await closeRedis(redis);
  await db?.end();
  await setupPool?.end();
});

describe("handleOfferTimeout", () => {
  it("expires a pending offer and re-dispatches", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);

    expect(await handleOfferTimeout(deps, offer)).toBe("expired");
    expect(await offerStatus(offer)).toBe("expired");

    // The order is still READY and unassigned, so a dispatch job is queued.
    const job = await dispatchQueue.getJob(`dispatch:${order}:dispatch`);
    expect(job).toBeDefined();
    expect(job?.data).toEqual({ orderId: order });
  });

  it("does nothing for an accepted offer", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);
    await acceptOffer({ db, redis }, rider, offer);

    expect(await handleOfferTimeout(deps, offer)).toBe("noop");
    expect(await offerStatus(offer)).toBe("accepted");
    expect(await orderRiderId(order)).toBe(rider);
    expect(await dispatchQueue.getJob(`dispatch:${order}:dispatch`)).toBeUndefined();
  });

  it("does nothing for an unknown offer", async () => {
    expect(await handleOfferTimeout(deps, randomUUID())).toBe("noop");
  });

  it("late accept loses after expiry", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);
    await db.query("UPDATE offers SET expires_at = now() - interval '1 ms' WHERE id=$1", [
      offer,
    ]);

    // Timeout job intentionally not run: the accept's own expiry check loses.
    await expect(acceptOffer({ db, redis }, rider, offer)).rejects.toMatchObject({
      code: "OFFER_EXPIRED",
      status: 409,
    });
    expect(await orderRiderId(order)).toBeNull();
    expect(await offerStatus(offer)).toBe("expired");
    expect(await dispatchQueue.getJob(`dispatch:${order}:dispatch`)).toBeUndefined();
  });

  it("does not re-dispatch when the order already has a rider", async () => {
    const rider = await makeRider();
    const assignedRider = await makeRider();
    const order = await makeOrder({ riderId: assignedRider });
    const offer = await insertOffer(rider, order);

    expect(await handleOfferTimeout(deps, offer)).toBe("expired");
    expect(await dispatchQueue.getJob(`dispatch:${order}:dispatch`)).toBeUndefined();
  });

  it("does not re-dispatch when the order is not READY", async () => {
    const rider = await makeRider();
    const order = await makeOrder({ status: "ACCEPTED" });
    const offer = await insertOffer(rider, order);

    expect(await handleOfferTimeout(deps, offer)).toBe("expired");
    expect(await dispatchQueue.getJob(`dispatch:${order}:dispatch`)).toBeUndefined();
  });

  it("publishes offer_expired on the order and rider channels", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);

    const subscriber = redis.duplicate();
    const messages: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    subscriber.on("message", (channel: string, message: string) => {
      messages.push({ channel, payload: JSON.parse(message) as Record<string, unknown> });
    });
    await subscriber.subscribe(`order:${order}`, `rider:${rider}`);
    try {
      expect(await handleOfferTimeout(deps, offer)).toBe("expired");

      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages.map((m) => m.channel).sort()).toEqual(
        [`order:${order}`, `rider:${rider}`].sort(),
      );
      for (const message of messages) {
        expect(message.payload).toMatchObject({
          type: "offer_expired",
          order_id: order,
          offer_id: offer,
          rider_id: rider,
        });
      }
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });

  it("still expires the offer when the dispatch enqueue fails", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);
    const failingQueue = {
      add: vi.fn().mockRejectedValue(new Error("queue down")),
    } as unknown as Queue<DispatchJobData>;
    const onError = vi.fn();

    expect(
      await handleOfferTimeout({ ...deps, dispatchQueue: failingQueue, onError }, offer),
    ).toBe("expired");
    expect(await offerStatus(offer)).toBe("expired");
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe("processOfferTimeoutJob", () => {
  it("runs offer-timeout jobs and ignores other job names", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);

    expect(
      await processOfferTimeoutJob(deps, { name: "dispatch", data: { offerId: offer } }),
    ).toBeUndefined();
    expect(await offerStatus(offer)).toBe("pending");

    expect(
      await processOfferTimeoutJob(deps, { name: "offer-timeout", data: { offerId: offer } }),
    ).toBe("expired");
    expect(await offerStatus(offer)).toBe("expired");
  });
});

describe("enqueueDispatch from the timeout", () => {
  it("does not duplicate an already queued dispatch", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);
    await enqueueDispatch(dispatchQueue, order);

    expect(await handleOfferTimeout(deps, offer)).toBe("expired");

    const jobs = await dispatchQueue.getJobs(["wait", "active", "delayed", "prioritized"]);
    expect(jobs.filter((job) => job?.data.orderId === order)).toHaveLength(1);
  });
});
