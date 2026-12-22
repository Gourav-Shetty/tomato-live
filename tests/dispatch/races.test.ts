import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { Role } from "../../src/auth/guards.js";
import { onlineKey, RIDERS_GEO_KEY } from "../../src/modules/riders/presence.js";
import { acceptOffer } from "../../src/modules/riders/acceptService.js";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Dispatch race integration tests (G1).
 *
 * Every race holds all its racers behind one barrier: each racer must have its
 * own Postgres connection open before any of them starts a transaction, so a
 * test can never pass merely because the requests did not overlap. Each race
 * then asserts the double-assignment invariants straight from the database.
 */
const TEST_SUFFIX = "_races";
/** Size of the race pool: at least the largest barrier (ten accepts). */
const POOL_MAX = 20;

let stores: TestStores;
let db: Pool;
let redis: Redis;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;

let customerId: string;
let restaurantId: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@races.test`, "not-a-real-hash", role, `Races ${role}`],
  );
  return id;
}

/** A rider row; online riders also get a GEO entry and a presence TTL key. */
async function makeRider(opts: { capacity?: number; online?: boolean } = {}): Promise<string> {
  const capacity = opts.capacity ?? 2;
  const online = opts.online ?? true;
  const userId = await insertUser("rider");
  const res = await db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity, status) VALUES ($1, $2, $3) RETURNING id",
    [userId, capacity, online ? "available" : "offline"],
  );
  const riderId = res.rows[0].id;
  if (online) {
    await redis.geoadd(RIDERS_GEO_KEY, 77.59, 12.97, riderId);
    await redis.set(onlineKey(riderId), String(Date.now()), "EX", 60);
  }
  return riderId;
}

async function makeOrder(opts: { status?: string; riderId?: string | null } = {}): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, 'paid', $5, $6)`,
    [id, customerId, restaurantId, opts.status ?? "READY", 10_000, opts.riderId ?? null],
  );
  return id;
}

/** A pending offer that expires in 30 s, like a real dispatch would create. */
async function insertOffer(riderId: string, orderId: string): Promise<string> {
  const id = randomUUID();
  await db.query(
    "INSERT INTO offers (id, order_id, rider_id, status, expires_at) VALUES ($1, $2, $3, 'pending', now() + interval '30 seconds')",
    [id, orderId, riderId],
  );
  return id;
}

async function pendingOffers(orderId: string): Promise<Array<{ id: string; rider_id: string }>> {
  const res = await db.query<{ id: string; rider_id: string }>(
    "SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'",
    [orderId],
  );
  return res.rows;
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

async function deliveriesFor(orderId: string): Promise<Array<{ rider_id: string; status: string }>> {
  const res = await db.query<{ rider_id: string; status: string }>(
    "SELECT rider_id, status FROM deliveries WHERE order_id = $1",
    [orderId],
  );
  return res.rows;
}

async function activeDeliveries(riderId: string): Promise<number> {
  const res = await db.query<{ active: number }>(
    `SELECT count(*)::int AS active FROM deliveries
      WHERE rider_id = $1 AND status IN ('assigned', 'picked_up')`,
    [riderId],
  );
  return res.rows[0].active;
}

/**
 * The double-assignment invariants, read directly from Postgres:
 * one delivery per order, at most one accepted offer per order, an assigned
 * order's delivery belongs to the same rider, and a rider's active deliveries
 * never exceed its capacity.
 */
async function expectAssignmentInvariants(
  orderIds: string[],
  riderIds: string[],
): Promise<void> {
  const multiDelivery = await db.query<{ order_id: string }>(
    `SELECT order_id FROM deliveries
      WHERE order_id = ANY($1::uuid[])
      GROUP BY order_id HAVING count(*) > 1`,
    [orderIds],
  );
  expect(multiDelivery.rows).toEqual([]);

  const multiAccepted = await db.query<{ order_id: string }>(
    `SELECT order_id FROM offers
      WHERE order_id = ANY($1::uuid[]) AND status = 'accepted'
      GROUP BY order_id HAVING count(*) > 1`,
    [orderIds],
  );
  expect(multiAccepted.rows).toEqual([]);

  const mismatched = await db.query<{ order_id: string }>(
    `SELECT o.id AS order_id FROM orders o
       JOIN deliveries d ON d.order_id = o.id
      WHERE o.id = ANY($1::uuid[]) AND o.rider_id IS DISTINCT FROM d.rider_id`,
    [orderIds],
  );
  expect(mismatched.rows).toEqual([]);

  const riders = await db.query<{ rider_id: string; active: number; capacity: number }>(
    `SELECT r.id AS rider_id,
            (SELECT count(*) FROM deliveries d
              WHERE d.rider_id = r.id AND d.status IN ('assigned', 'picked_up'))::int AS active,
            r.capacity
       FROM riders r
      WHERE r.id = ANY($1::uuid[])`,
    [riderIds],
  );
  for (const rider of riders.rows) {
    expect(rider.active).toBeLessThanOrEqual(rider.capacity);
  }
}

/** Releases exactly `parties` callers together - the race is real by construction. */
class Barrier {
  private arrivals = 0;
  private readonly gate: Promise<void>;
  private readonly open: () => void;

  constructor(private readonly parties: number) {
    let open!: () => void;
    this.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.open = open;
  }

  async wait(timeoutMs = 10_000): Promise<void> {
    this.arrivals += 1;
    if (this.arrivals >= this.parties) this.open();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.gate,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`race barrier timed out after ${timeoutMs} ms`)),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

/**
 * Wrap a pool so every `connect()` waits at one shared barrier: all racers hold
 * a real connection before any of them begins its transaction.
 */
function barrierPool(pool: Pool, parties: number): Pool {
  const barrier = new Barrier(parties);
  return new Proxy(pool, {
    get(target, property) {
      if (property === "connect") {
        return async () => {
          const client = await target.connect();
          await barrier.wait();
          return client;
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Pool;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: TEST_SUFFIX, poolMax: POOL_MAX });
  db = stores.db;
  redis = stores.redis;
  const redisUrl = testRedisUrl();
  dispatchQueue = createDispatchQueue(redisUrl);
  offerTimeoutQueue = createOfferTimeoutQueue(redisUrl);

  customerId = await insertUser("customer");
  const restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Races Test Restaurant", 12.97, 77.59],
  );
});

beforeEach(async () => {
  // Only database 1 is ever flushed; other suites may use database 0.
  await flushTestRedis(redis);
});

afterAll(async () => {
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await closeTestStores(stores);
});

describe("dispatch races", () => {
  it("only one of ten parallel accepts wins", async () => {
    const rider = await makeRider();
    const order = await makeOrder();
    const offer = await insertOffer(rider, order);
    const racingDb = barrierPool(db, 10);

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => acceptOffer({ db: racingDb, redis }, rider, offer)),
    );

    const fulfilled = results.filter((result) => result.status === "fulfilled");
    expect(fulfilled).toHaveLength(1);

    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected).toHaveLength(9);
    for (const result of rejected) {
      expect(result.reason).toMatchObject({ code: "OFFER_ALREADY_HANDLED", status: 409 });
    }

    // The same offer can only ever produce one delivery and one accepted offer.
    expect(await deliveriesFor(order)).toHaveLength(1);
    expect(await offerStatus(offer)).toBe("accepted");
    const accepted = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM offers WHERE order_id = $1 AND status = 'accepted'",
      [order],
    );
    expect(accepted.rows[0].count).toBe(1);
    await expectAssignmentInvariants([order], [rider]);
  });

  it("parallel dispatch creates exactly one pending offer", async () => {
    // Two candidates: without the order lock each dispatch could pick one.
    const riderA = await makeRider();
    const riderB = await makeRider();
    const order = await makeOrder();
    const racingDb = barrierPool(db, 3);
    const deps: DispatchDeps = {
      db: racingDb,
      redis,
      dispatchQueue,
      offerTimeoutQueue,
      offerTimeoutMs: 30_000,
      retryDelayMs: 5_000,
    };

    const results = await Promise.all([
      dispatchOrder(deps, order),
      dispatchOrder(deps, order),
      dispatchOrder(deps, order),
    ]);

    expect(results.sort()).toEqual(["offered", "skipped", "skipped"]);
    expect(await pendingOffers(order)).toHaveLength(1);
    const offers = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM offers WHERE order_id = $1",
      [order],
    );
    expect(offers.rows[0].count).toBe(1);
    await expectAssignmentInvariants([order], [riderA, riderB]);
  });

  it("capacity 1: two parallel accepts for one rider on different offers yield one delivery", async () => {
    // R22: the real capacity race - same rider, two different offers, one slot.
    const rider = await makeRider({ capacity: 1 });
    const order1 = await makeOrder();
    const order2 = await makeOrder();
    const offer1 = await insertOffer(rider, order1);
    const offer2 = await insertOffer(rider, order2);
    const racingDb = barrierPool(db, 2);

    const results = await Promise.allSettled([
      acceptOffer({ db: racingDb, redis }, rider, offer1),
      acceptOffer({ db: racingDb, redis }, rider, offer2),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: "RIDER_AT_CAPACITY", status: 409 });

    // Exactly one active delivery exists for the rider.
    expect(await activeDeliveries(rider)).toBe(1);
    const total = await db.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM deliveries WHERE rider_id = $1",
      [rider],
    );
    expect(total.rows[0].count).toBe(1);

    const winner = results.findIndex((result) => result.status === "fulfilled");
    const [winnerOrder, loserOrder] = winner === 0 ? [order1, order2] : [order2, order1];
    const [winnerOffer, loserOffer] = winner === 0 ? [offer1, offer2] : [offer2, offer1];
    expect(await orderRiderId(winnerOrder)).toBe(rider);
    expect(await orderRiderId(loserOrder)).toBeNull();
    expect(await offerStatus(winnerOffer)).toBe("accepted");
    // The losing offer is truthfully expired, never left pending.
    expect(await offerStatus(loserOffer)).toBe("expired");

    await expectAssignmentInvariants([order1, order2], [rider]);
  });
});
