import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createRedis, closeRedis } from "../../src/redis/client.js";
import type { Role } from "../../src/auth/guards.js";
import { changeStatus, setDispatchOnReady } from "../../src/modules/orders/statusService.js";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  dispatchJobId,
  dispatchRetryJobId,
  enqueueDispatch,
  offerTimeoutJobId,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import {
  reconcileReadyOrders,
  startDispatchReconciler,
} from "../../src/modules/dispatch/reconciler.js";
import { processDispatchJob } from "../../src/modules/dispatch/worker.js";

/**
 * Dispatch integration test.
 *
 * Runs against its own database (`_dispatch` suffix) and Redis database 1,
 * flushing only that database between tests. The BullMQ worker processor is
 * called directly - never through a live worker - so no test waits on a real
 * 30 s timer.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_dispatch`;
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

const OFFER_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 5_000;

let setupPool: Pool;
let db: Pool;
let redis: Redis;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let deps: DispatchDeps;

let customerId: string;
let restaurantId: string;
let restaurantOwnerId: string;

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
    [id, `${role}-${id}@dispatch.test`, "not-a-real-hash", role, `Dispatch ${role}`],
  );
  return id;
}

async function makeRestaurant(
  lat = 12.97,
  lng = 77.59,
): Promise<{ id: string; ownerUserId: string }> {
  const ownerUserId = await insertUser("restaurant");
  const id = randomUUID();
  await db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [id, ownerUserId, "Dispatch Test Restaurant", lat, lng],
  );
  return { id, ownerUserId };
}

/**
 * A rider row plus its GEO entry. `online` controls only the presence key, so
 * an offline rider can still be "present in geo" exactly like in production
 * when its 60 s TTL expired before the sweeper ran.
 */
async function makeRider(opts: {
  lat: number;
  lng: number;
  online: boolean;
  capacity?: number;
}): Promise<string> {
  const userId = await insertUser("rider");
  const res = await db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity, status) VALUES ($1, $2, $3) RETURNING id",
    [userId, opts.capacity ?? 2, opts.online ? "available" : "offline"],
  );
  const riderId = res.rows[0].id;
  await redis.geoadd("riders:geo", opts.lng, opts.lat, riderId);
  if (opts.online) {
    await redis.set(`riders:online:${riderId}`, String(Date.now()), "EX", 60);
  }
  return riderId;
}

async function makeOrder(opts: {
  status?: string;
  paymentStatus?: string;
  restaurant?: string;
  riderId?: string | null;
} = {}): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      id,
      customerId,
      opts.restaurant ?? restaurantId,
      opts.status ?? "READY",
      opts.paymentStatus ?? "paid",
      10_000,
      opts.riderId ?? null,
    ],
  );
  return id;
}

/** One active delivery for a rider, on its own order. */
async function addActiveDelivery(riderId: string, status = "assigned"): Promise<void> {
  const orderId = await makeOrder({ status: "PICKED_UP", riderId });
  await db.query(
    "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, $3)",
    [orderId, riderId, status],
  );
}

type OfferRow = { id: string; rider_id: string; status: string; expires_at: Date };

async function pendingOffers(orderId: string): Promise<OfferRow[]> {
  const res = await db.query<OfferRow>(
    "SELECT id, rider_id, status, expires_at FROM offers WHERE order_id = $1 AND status = 'pending'",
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

  db = createPool(TEST_DATABASE_URL);
  redis = createRedis(TEST_REDIS_URL);
  dispatchQueue = createDispatchQueue(TEST_REDIS_URL);
  offerTimeoutQueue = createOfferTimeoutQueue(TEST_REDIS_URL);
  deps = {
    db,
    redis,
    dispatchQueue,
    offerTimeoutQueue,
    offerTimeoutMs: OFFER_TIMEOUT_MS,
    retryDelayMs: RETRY_DELAY_MS,
  };

  customerId = await insertUser("customer");
  const restaurant = await makeRestaurant();
  restaurantId = restaurant.id;
  restaurantOwnerId = restaurant.ownerUserId;
});

beforeEach(async () => {
  // Only database 1 is ever flushed; other suites may use database 0.
  await redis.flushdb();
});

afterEach(() => {
  // The dispatch hook is module state; never leak a test double into a later test.
  setDispatchOnReady(async () => {});
});

afterAll(async () => {
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await redis?.flushdb();
  if (redis) await closeRedis(redis);
  await db?.end();
  await setupPool?.end();
});

describe("dispatchOrder", () => {
  it("offers a READY order to the nearest online rider", async () => {
    const near = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const far = await makeRider({ lat: 12.99, lng: 77.61, online: true });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("offered");

    const offers = await pendingOffers(order);
    expect(offers).toHaveLength(1);
    expect(offers[0].rider_id).toBe(near);
    expect(offers[0].rider_id).not.toBe(far);
  });

  it("skips offline riders even if present in geo", async () => {
    // The offline rider is nearest and still in the GEO index; presence wins.
    await makeRider({ lat: 12.9701, lng: 77.5901, online: false });
    const online = await makeRider({ lat: 12.99, lng: 77.61, online: true });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("offered");
    const offers = await pendingOffers(order);
    expect(offers[0].rider_id).toBe(online);
  });

  it("returns no_rider when every rider in geo is offline", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: false });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("no_rider");
    expect(await pendingOffers(order)).toHaveLength(0);
  });

  it("skips riders at capacity", async () => {
    const full = await makeRider({ lat: 12.9701, lng: 77.5901, online: true, capacity: 2 });
    // Both active delivery states count against capacity.
    await addActiveDelivery(full, "assigned");
    await addActiveDelivery(full, "picked_up");
    const free = await makeRider({ lat: 12.98, lng: 77.6, online: true });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("offered");
    expect((await pendingOffers(order))[0].rider_id).toBe(free);
  });

  it("is a no-op when a pending offer already exists", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("offered");
    expect(await dispatchOrder(deps, order)).toBe("skipped");
    expect(await pendingOffers(order)).toHaveLength(1);
  });

  it("does not dispatch unpaid orders", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder({ paymentStatus: "pending" });

    expect(await dispatchOrder(deps, order)).toBe("skipped");
    expect(await pendingOffers(order)).toHaveLength(0);
  });

  it("does not dispatch an order that already has a rider", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const rider = await makeRider({ lat: 12.98, lng: 77.6, online: true });
    const order = await makeOrder({ riderId: rider });

    expect(await dispatchOrder(deps, order)).toBe("skipped");
    expect(await pendingOffers(order)).toHaveLength(0);
  });

  it("does not dispatch a non-READY order", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder({ status: "ACCEPTED" });

    expect(await dispatchOrder(deps, order)).toBe("skipped");
    expect(await pendingOffers(order)).toHaveLength(0);
  });

  it("returns skipped for an unknown order", async () => {
    expect(await dispatchOrder(deps, randomUUID())).toBe("skipped");
  });

  it("retries when no rider is available", async () => {
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("no_rider");
    expect(await pendingOffers(order)).toHaveLength(0);

    const delayed = await dispatchQueue.getDelayed();
    expect(delayed).toHaveLength(1);
    expect(delayed[0].name).toBe("dispatch");
    expect(delayed[0].data).toEqual({ orderId: order });
    expect(delayed[0].opts.delay).toBe(RETRY_DELAY_MS);
    expect(delayed[0].id).toMatch(/^dispatch-retry:/);
  });

  it("skips a rider already tried for this order", async () => {
    const tried = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const fresh = await makeRider({ lat: 12.99, lng: 77.61, online: true });
    const order = await makeOrder();
    // An earlier, now-expired offer means this rider was already tried.
    await db.query(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'expired', now() - interval '1 second')",
      [order, tried],
    );

    expect(await dispatchOrder(deps, order)).toBe("offered");
    expect((await pendingOffers(order))[0].rider_id).toBe(fresh);
  });

  it("skips a rider that already has a pending offer on another order", async () => {
    const busy = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const otherOrder = await makeOrder();
    await db.query(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'pending', now() + interval '30 seconds')",
      [otherOrder, busy],
    );
    const free = await makeRider({ lat: 12.99, lng: 77.61, online: true });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("offered");
    expect((await pendingOffers(order))[0].rider_id).toBe(free);
  });

  it("schedules the offer timeout job with the offer's expiry", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder();

    expect(await dispatchOrder(deps, order)).toBe("offered");
    const offer = (await pendingOffers(order))[0];

    // expires_at is now + OFFER_TIMEOUT_MS, computed by Postgres.
    const remainingMs = offer.expires_at.getTime() - Date.now();
    expect(remainingMs).toBeGreaterThan(OFFER_TIMEOUT_MS - 5_000);
    expect(remainingMs).toBeLessThanOrEqual(OFFER_TIMEOUT_MS);

    const delayed = await offerTimeoutQueue.getDelayed();
    expect(delayed).toHaveLength(1);
    expect(delayed[0].name).toBe("offer-timeout");
    expect(delayed[0].id).toBe(offerTimeoutJobId(offer.id));
    expect(delayed[0].data).toEqual({ offerId: offer.id });
    expect(delayed[0].opts.delay).toBe(OFFER_TIMEOUT_MS);
  });

  it("expires the offer and retries when the timeout job cannot be scheduled", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder();
    const failingTimeoutQueue = {
      add: vi.fn().mockRejectedValue(new Error("queue down")),
    } as unknown as Queue<OfferTimeoutJobData>;
    const onError = vi.fn();

    expect(
      await dispatchOrder({ ...deps, offerTimeoutQueue: failingTimeoutQueue, onError }, order),
    ).toBe("offered");

    // The pending offer would block dispatch forever without its timer, so it
    // is expired immediately and a retry is scheduled instead.
    const offers = await db.query<{ status: string }>(
      "SELECT status FROM offers WHERE order_id = $1",
      [order],
    );
    expect(offers.rows.map((row) => row.status)).toEqual(["expired"]);
    expect(await pendingOffers(order)).toHaveLength(0);
    expect(await dispatchQueue.getDelayed()).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("publishes offer_created on the order and rider channels", async () => {
    const rider = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder();

    const subscriber = redis.duplicate();
    const messages: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    subscriber.on("message", (channel: string, message: string) => {
      messages.push({ channel, payload: JSON.parse(message) as Record<string, unknown> });
    });
    await subscriber.subscribe(`order:${order}`, `rider:${rider}`);
    try {
      expect(await dispatchOrder(deps, order)).toBe("offered");
      const offer = (await pendingOffers(order))[0];

      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages.map((m) => m.channel).sort()).toEqual(
        [`order:${order}`, `rider:${rider}`].sort(),
      );
      for (const message of messages) {
        expect(message.payload).toMatchObject({
          type: "offer_created",
          order_id: order,
          offer_id: offer.id,
          rider_id: rider,
        });
      }
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });

  it("expires a stale pending offer instead of blocking dispatch forever", async () => {
    const staleRider = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const freshRider = await makeRider({ lat: 12.98, lng: 77.6, online: true });
    const order = await makeOrder();
    // The offer's timeout job was lost (crash, Redis restart, failed job):
    // the row is still pending but already past its expiry.
    await db.query(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'pending', now() - interval '1 minute')",
      [order, staleRider],
    );

    expect(await dispatchOrder(deps, order)).toBe("offered");

    const rows = await db.query<{ status: string }>(
      "SELECT status FROM offers WHERE order_id = $1",
      [order],
    );
    expect(rows.rows.map((row) => row.status).sort()).toEqual(["expired", "pending"]);
    expect((await pendingOffers(order))[0].rider_id).toBe(freshRider);
  });

  it("creates exactly one pending offer when two dispatches race", async () => {
    // Two candidates: without the order lock each dispatch could pick one.
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    await makeRider({ lat: 12.98, lng: 77.6, online: true });
    const order = await makeOrder();

    const results = await Promise.all([dispatchOrder(deps, order), dispatchOrder(deps, order)]);

    expect(results.sort()).toEqual(["offered", "skipped"]);
    expect(await pendingOffers(order)).toHaveLength(1);
  });
});

describe("enqueueDispatch", () => {
  it("dedupes on the per-order job id", async () => {
    const orderId = randomUUID();

    await enqueueDispatch(dispatchQueue, orderId);
    await enqueueDispatch(dispatchQueue, orderId);

    const jobs = await dispatchQueue.getJobs(["wait", "delayed"]);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(dispatchJobId(orderId));
    expect(jobs[0].data).toEqual({ orderId });
  });
});

describe("reconcileReadyOrders", () => {
  it("enqueues a READY order whose dispatch enqueue was lost", async () => {
    const order = await makeOrder({ status: "READY" });
    // The READY hook failed, so no job exists for the order.
    expect(await dispatchQueue.getJob(dispatchJobId(order))).toBeUndefined();

    const enqueued = await reconcileReadyOrders({ db, dispatchQueue });

    expect(enqueued).toContain(order);
    expect(await dispatchQueue.getJob(dispatchJobId(order))).toBeDefined();
    // The per-order job id keeps a second sweep a no-op.
    expect(await reconcileReadyOrders({ db, dispatchQueue })).not.toContain(order);
  });

  it("skips assigned orders, live offers, unpaid orders and already scheduled dispatches", async () => {
    const rider = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const assigned = await makeOrder({ riderId: rider });
    const withLiveOffer = await makeOrder();
    await db.query(
      "INSERT INTO offers (order_id, rider_id, status, expires_at) VALUES ($1, $2, 'pending', now() + interval '30 seconds')",
      [withLiveOffer, rider],
    );
    const unpaid = await makeOrder({ paymentStatus: "pending" });
    const alreadyQueued = await makeOrder();
    await dispatchQueue.add(
      "dispatch",
      { orderId: alreadyQueued },
      { delay: 60_000, jobId: dispatchRetryJobId(alreadyQueued, 1) },
    );

    const enqueued = await reconcileReadyOrders({ db, dispatchQueue });

    expect(enqueued).not.toContain(assigned);
    expect(enqueued).not.toContain(withLiveOffer);
    expect(enqueued).not.toContain(unpaid);
    expect(enqueued).not.toContain(alreadyQueued);
  });
});

describe("startDispatchReconciler", () => {
  it("unrefs its timer so it does not keep the process alive", () => {
    const realSetInterval = globalThis.setInterval;
    const timers: NodeJS.Timeout[] = [];
    const spy = vi.spyOn(globalThis, "setInterval").mockImplementation(((
      ...args: Parameters<typeof setInterval>
    ) => {
      const timer = realSetInterval(...args);
      timers.push(timer);
      return timer;
    }) as typeof setInterval);

    const stop = startDispatchReconciler({ db, dispatchQueue }, 60_000);
    try {
      expect(timers).toHaveLength(1);
      expect(timers[0].hasRef()).toBe(false);
    } finally {
      stop();
      spy.mockRestore();
    }
  });
});

describe("processDispatchJob", () => {
  it("runs a dispatch job and ignores other job names", async () => {
    await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
    const order = await makeOrder();

    expect(
      await processDispatchJob(deps, { name: "dispatch", data: { orderId: order } }),
    ).toBe("offered");
    expect(
      await processDispatchJob(deps, { name: "offer-timeout", data: { orderId: order } }),
    ).toBeUndefined();
  });
});

describe("dispatchOnReady wiring", () => {
  it("enqueues dispatch after an order becomes READY", async () => {
    const order = await makeOrder({ status: "ACCEPTED" });
    const hook = vi.fn(async () => {});
    setDispatchOnReady(hook);

    const json = await changeStatus({ db }, order, "READY", {
      userId: restaurantOwnerId,
      role: "restaurant",
    });

    expect(json.status).toBe("READY");
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(order);
  });

  it("re-dispatches when READY is re-posted as a no-op", async () => {
    const order = await makeOrder({ status: "READY" });
    const hook = vi.fn(async () => {});
    setDispatchOnReady(hook);

    const json = await changeStatus({ db }, order, "READY", {
      userId: restaurantOwnerId,
      role: "restaurant",
    });

    expect(json.status).toBe("READY");
    expect(hook).toHaveBeenCalledWith(order);
  });

  it("does not fail the READY change when the enqueue throws, and retries on re-post", async () => {
    const order = await makeOrder({ status: "ACCEPTED" });
    const failing = vi.fn(async () => {
      throw new Error("redis down");
    });
    setDispatchOnReady(failing);

    // The READY change is committed; a failed enqueue must not become a 500.
    const json = await changeStatus({ db }, order, "READY", {
      userId: restaurantOwnerId,
      role: "restaurant",
    });
    expect(json.status).toBe("READY");
    expect(failing).toHaveBeenCalledTimes(1);

    // A same-status READY re-post is the documented retry path.
    const retry = vi.fn(async () => {});
    setDispatchOnReady(retry);
    await changeStatus({ db }, order, "READY", {
      userId: restaurantOwnerId,
      role: "restaurant",
    });
    expect(retry).toHaveBeenCalledWith(order);
  });
});
