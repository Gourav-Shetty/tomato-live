import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { createRedis, closeRedis } from "../../src/redis/client.js";
import { recordPing } from "../../src/modules/riders/locationService.js";
import { serializeOrder } from "../../src/modules/orders/serializer.js";
import { createOrder } from "../../src/modules/orders/service.js";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import {
  CELL_DECIMALS,
  SURGE_CACHE_TTL_SEC,
  SURGE_MAX,
  SURGE_MIN,
  SURGE_WINDOW_SEC,
  cellFor,
  cellKey,
  clampSurge,
  computeSurge,
  rankCandidate,
  rankCandidates,
  recordOrderDemand,
  surgeCacheKey,
  surgeDemandKey,
  surgeSupplyKey,
} from "../../src/modules/dispatch/surge.js";
import { indexRider } from "../helpers/stores.js";
import { h3CellFor, h3DemandKey, h3Disk, h3RidersKey } from "../../src/modules/dispatch/h3.js";

/**
 * Surge-aware assignment tests.
 *
 * The counters are seeded directly in Redis so every multiplier is exact:
 * demand is a sorted set of order timestamps per grid cell, supply a sorted
 * set of rider ids scored by last ping. Redis database 1 only, flushed between
 * tests. The dispatch ranking test runs against its own Postgres database
 * (`_surge` suffix), the same pattern as dispatch.test.ts.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_surge`;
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

/** A point well inside its grid cell; the restaurant of the dispatch test. */
const POINT = { lat: 12.9716, lng: 77.5946 };
const RESTAURANT_AT = { lat: 12.97, lng: 77.59 };

let setupPool: Pool;
let db: Pool;
let redis: Redis;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let deps: DispatchDeps;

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

/**
 * Seed the surge counters for one cell: `orders` demand entries and `riders`
 * supply entries, all timestamped just now so they are inside both windows.
 */
async function seed(
  point: { lat: number; lng: number },
  orders: number,
  riders: number,
  now = Date.now(),
): Promise<void> {
  const demand = surgeDemandKey(point);
  const supply = surgeSupplyKey(point);
  for (let i = 0; i < orders; i += 1) await redis.zadd(demand, now - i, `order-${i}`);
  for (let i = 0; i < riders; i += 1) await redis.zadd(supply, now - i, `rider-${i}`);
}

async function insertUser(role: "customer" | "restaurant" | "rider"): Promise<string> {
  const id = randomUUID();
  await db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@surge.test`, "not-a-real-hash", role, `Surge ${role}`],
  );
  return id;
}

async function makeRestaurant(lat = RESTAURANT_AT.lat, lng = RESTAURANT_AT.lng): Promise<string> {
  const ownerUserId = await insertUser("restaurant");
  const id = randomUUID();
  await db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [id, ownerUserId, "Surge Test Restaurant", lat, lng],
  );
  return id;
}

/** A rider row plus its GEO entry and presence key, like a live ping. */
async function makeRider(opts: { lat: number; lng: number }): Promise<string> {
  const userId = await insertUser("rider");
  const res = await db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity, status) VALUES ($1, $2, $3) RETURNING id",
    [userId, 2, "available"],
  );
  const riderId = res.rows[0].id;
  await indexRider(redis, riderId, opts.lat, opts.lng, true);
  return riderId;
}

async function makeOrder(): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents)
     VALUES ($1, $2, $3, 'READY', 'paid', $4)`,
    [id, customerId, restaurantId, 10_000],
  );
  return id;
}

async function pendingOfferRider(orderId: string): Promise<string | null> {
  const res = await db.query<{ rider_id: string }>(
    "SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'pending'",
    [orderId],
  );
  return res.rows[0]?.rider_id ?? null;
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
    offerTimeoutMs: 30_000,
    retryDelayMs: 5_000,
  };

  customerId = await insertUser("customer");
  restaurantId = await makeRestaurant();
});

beforeEach(async () => {
  // Only database 1 is ever flushed; other suites may use database 0.
  await redis.flushdb();
});

afterAll(async () => {
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await redis?.flushdb();
  if (redis) await closeRedis(redis);
  await db?.end();
  await setupPool?.end();
});

describe("cell key", () => {
  it("is a deterministic ~1 km grid key", () => {
    // 0.01 degrees of latitude is ~1.11 km; longitude shrinks with cos(lat).
    expect(CELL_DECIMALS).toBe(2);
    expect(cellFor(POINT)).toEqual({ lat: 12.97, lng: 77.59 });
    expect(cellFor({ lat: -0.001, lng: -0.001 })).toEqual({ lat: 0, lng: 0 });
    expect(cellKey(POINT)).toBe(cellKey({ lat: 12.9749, lng: 77.5949 }));
    expect(cellKey(POINT)).not.toBe(cellKey({ lat: 12.9811, lng: 77.5946 }));
    expect(cellKey(POINT)).toBe("12.97:77.59");
  });
});

describe("computeSurge", () => {
  it("is demand divided by supply", async () => {
    await seed(POINT, 6, 3);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(2);
  });

  it("clamps 10 orders over 2 riders to the 2.5 maximum", async () => {
    await seed(POINT, 10, 2);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(SURGE_MAX);
  });

  it("clamps 1 order over 5 riders to the 1 minimum", async () => {
    await seed(POINT, 1, 5);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(SURGE_MIN);
  });

  it("is 1 with no demand and no riders, 2.5 with demand but no riders", async () => {
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(1);

    await redis.del(surgeCacheKey(POINT));
    await seed(POINT, 3, 0);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(2.5);
  });

  it("ignores demand older than the 5 minute window", async () => {
    const now = Date.now();
    await redis.zadd(surgeDemandKey(POINT), now - (SURGE_WINDOW_SEC * 1000 + 1_000), "old-order");
    await seed(POINT, 2, 1, now);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(2);
  });

  it("caches the result for 30 seconds", async () => {
    await seed(POINT, 10, 2);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(2.5);

    const ttl = await redis.ttl(surgeCacheKey(POINT));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(SURGE_CACHE_TTL_SEC);

    // Change the counters underneath the cache: the cached value still wins.
    await redis.del(surgeDemandKey(POINT), surgeSupplyKey(POINT));
    await seed(POINT, 1, 5);
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(2.5);

    // Once the cache is gone the fresh ratio is used.
    await redis.del(surgeCacheKey(POINT));
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(1);
  });

  it("is deterministic for the same seed", async () => {
    await seed(POINT, 10, 2);
    const first = await computeSurge({ redis }, POINT, new Date());
    await redis.del(surgeCacheKey(POINT));
    expect(await computeSurge({ redis }, POINT, new Date())).toBe(first);
  });
});

describe("clampSurge", () => {
  it("clamps to [1, 2.5]", () => {
    expect(clampSurge(0.2)).toBe(1);
    expect(clampSurge(5)).toBe(2.5);
    expect(clampSurge(1.7)).toBe(1.7);
  });
});

describe("counter writes", () => {
  it("recordOrderDemand adds the order to its cell's 5 minute window", async () => {
    const now = new Date();
    await recordOrderDemand(redis, POINT, "order-1", now);

    expect(await redis.zscore(surgeDemandKey(POINT), "order-1")).toBe(String(now.getTime()));
    const ttl = await redis.ttl(surgeDemandKey(POINT));
    expect(ttl).toBeGreaterThan(SURGE_WINDOW_SEC);
  });

  it("recordPing counts the rider as supply in its cell", async () => {
    const riderId = randomUUID();
    const now = new Date();
    await recordPing(redis, riderId, POINT.lat, POINT.lng, now);

    expect(await redis.zscore(surgeSupplyKey(POINT), riderId)).toBe(String(now.getTime()));
    expect(await redis.zcard(surgeSupplyKey(POINT))).toBe(1);
  });

  it("recordPing trims supply entries older than the presence window", async () => {
    await redis.zadd(surgeSupplyKey(POINT), Date.now() - 120_000, "stale-rider");

    await recordPing(redis, randomUUID(), POINT.lat, POINT.lng, new Date());
    expect(await redis.zscore(surgeSupplyKey(POINT), "stale-rider")).toBeNull();
  });
});

describe("rankCandidate", () => {
  it("divides distance by surge", () => {
    expect(rankCandidate(1_000, 2.5)).toBe(400);
    expect(rankCandidate(1_000, 1)).toBe(1_000);
    expect(rankCandidate(0, 2.5)).toBe(0);
  });

  it("sorts candidates by distance/surge, lower first", () => {
    const candidates = [
      { id: "near", distanceMeters: 400, surge: 1 },
      { id: "surged", distanceMeters: 720, surge: 2.5 },
      { id: "mid", distanceMeters: 600, surge: 1.5 },
    ];
    expect(rankCandidates(candidates).map((candidate) => candidate.id)).toEqual([
      "surged",
      "near",
      "mid",
    ]);
  });

  it("is deterministic and stable for equal ranks", () => {
    const candidates = [
      { id: "a", distanceMeters: 100, surge: 1 },
      { id: "b", distanceMeters: 200, surge: 2 },
      { id: "c", distanceMeters: 300, surge: 1 },
    ];
    // a and b tie at rank 100; a stable sort keeps the input order.
    const once = rankCandidates(candidates).map((candidate) => candidate.id);
    expect(once).toEqual(["a", "b", "c"]);
    expect(rankCandidates(candidates).map((candidate) => candidate.id)).toEqual(once);
  });
});

describe("order JSON and demand", () => {
  it("serializes the surge multiplier, defaulting to 1", () => {
    const row = {
      id: randomUUID(),
      customer_id: randomUUID(),
      restaurant_id: randomUUID(),
      status: "PLACED",
      total_cents: 1_000,
      delivery_lat: null,
      delivery_lng: null,
      rider_id: null,
      created_at: new Date(),
    };
    expect(serializeOrder(row, [], 2.5).surge).toBe(2.5);
    expect(serializeOrder(row, []).surge).toBe(1);
  });

  it("records an order's demand in its restaurant's cell on creation", async () => {
    const { order } = await createOrder({ db, redis }, customerId, {
      restaurant_id: restaurantId,
      total_cents: 12_345,
    });

    expect(order.surge).toBe(1);
    expect(await redis.zscore(surgeDemandKey(RESTAURANT_AT), order.id)).not.toBeNull();
  });
});

describe("dispatch ranking (H3 hex surge)", () => {
  /** Cache reads during one dispatch: one per distinct H3 cell when memoized. */
  async function surgeCacheReads<T>(run: () => Promise<T>): Promise<{ result: T; reads: number }> {
    const get = vi.spyOn(redis, "get");
    try {
      const result = await run();
      const reads = get.mock.calls.filter(([key]) =>
        String(key).startsWith("h3:cell:") && String(key).endsWith(":surge"),
      ).length;
      return { result, reads };
    } finally {
      get.mockRestore();
    }
  }

  /** Seed H3 demand/supply counters for one cell. */
  async function seedH3(cell: string, orders: number, riders: number, now = Date.now()): Promise<void> {
    for (let i = 0; i < orders; i += 1) await redis.zadd(h3DemandKey(cell), now - i, `order-${cell}-${i}`);
    for (let i = 0; i < riders; i += 1) await redis.zadd(h3RidersKey(cell), now - i, `rider-${cell}-${i}`);
  }

  it("computes surge once per H3 cell for several candidates in the same cell", async () => {
    // Three riders, all inside H3 cell 8860145b4bfffff (~460 m hexagon).
    await makeRider({ lat: 12.9701, lng: 77.5901 });
    await makeRider({ lat: 12.9698, lng: 77.5902 });
    await makeRider({ lat: 12.9706, lng: 77.5899 });
    await seedH3(h3CellFor({ lat: 12.97, lng: 77.59 }), 1, 5);

    const order = await makeOrder();
    const { result, reads } = await surgeCacheReads(() => dispatchOrder(deps, order));

    expect(result).toBe("offered");
    // Memoized by H3 cell: three candidates, one surge computation.
    expect(reads).toBe(1);
  });

  it("offers a farther rider when distance/surge ranks it better", async () => {
    // ~400 m from the restaurant, in a well-supplied cell: surge clamps to 1.
    const near = await makeRider({ lat: 12.9736, lng: 77.59 });
    // ~720 m away, in a starved neighbouring cell: surge climbs to 2.5.
    const surged = await makeRider({ lat: 12.9765, lng: 77.59 });
    const nearCell = h3CellFor({ lat: 12.9736, lng: 77.59 });
    const surgedCell = h3CellFor({ lat: 12.9765, lng: 77.59 });
    const nearRing = new Set(h3Disk(nearCell, 1));
    const surgedRing = h3Disk(surgedCell, 1);
    // Demand only in the surged cell's ring-1 cells that are NOT in the near
    // cell's ring; supply only in the near cell's ring-only cells.
    for (const cell of surgedRing.filter((c) => !nearRing.has(c))) await seedH3(cell, 10, 0);
    for (const cell of [...nearRing].filter((c) => !surgedRing.includes(c))) await seedH3(cell, 0, 10);

    const order = await makeOrder();
    const { result, reads } = await surgeCacheReads(() => dispatchOrder(deps, order));

    expect(result).toBe("offered");
    // Two distinct H3 cells: each is computed once, and the rank still reorders.
    expect(reads).toBe(2);
    // Plain distance would pick `near`; distance/surge picks `surged`.
    expect(await pendingOfferRider(order)).toBe(surged);
    expect(surged).not.toBe(near);
  });
});
