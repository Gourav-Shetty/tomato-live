import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { recordPing } from "../../src/modules/riders/locationService.js";
import {
  startOfflineSweeper,
  sweepOfflineRiders,
} from "../../src/modules/riders/offlineSweeper.js";

/**
 * Offline sweeper integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with an `_offline` suffix)
 * and Redis database 1 (never the app's default database 0), flushing only that
 * database, so it cannot touch the app's data.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_offline`;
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

let riderId: string;
let otherRiderId: string;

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

async function insertUser(): Promise<string> {
  const id = randomUUID();
  await app.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `rider-${id}@offline.test`, "not-a-real-hash", "rider", "Offline Rider"],
  );
  return id;
}

async function insertRider(): Promise<string> {
  const userId = await insertUser();
  const res = await app.db.query<{ id: string }>(
    "INSERT INTO riders (user_id) VALUES ($1) RETURNING id",
    [userId],
  );
  return res.rows[0].id;
}

async function getRider(id: string): Promise<{ status: string }> {
  const res = await app.db.query<{ status: string }>("SELECT status FROM riders WHERE id = $1", [
    id,
  ]);
  return res.rows[0];
}

async function setRiderStatus(id: string, status: string): Promise<void> {
  await app.db.query("UPDATE riders SET status = $1 WHERE id = $2", [status, id]);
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
      JWT_SECRET: "offline-test-secret",
    }),
  );

  riderId = await insertRider();
  otherRiderId = await insertRider();
});

beforeEach(async () => {
  // Only database 1 is ever flushed; other suites may use database 0.
  await app.redis.flushdb();
});

afterAll(async () => {
  await app?.redis.flushdb();
  await app?.close();
  await setupPool?.end();
});

describe("sweepOfflineRiders", () => {
  it("marks silent riders offline and removes them from geo", async () => {
    const stale = new Date(Date.now() - 120_000);
    await recordPing(app.redis, riderId, 12.97, 77.59, stale);
    // Keep the ping score stale and simulate the presence TTL expiring.
    await app.redis.zadd("riders:last_ping", stale.getTime(), riderId);
    await app.redis.del(`riders:online:${riderId}`);
    await setRiderStatus(riderId, "available");

    const offline = await sweepOfflineRiders({
      redis: app.redis,
      db: app.db,
      now: new Date(),
    });

    expect(offline).toContain(riderId);
    expect(await app.redis.zscore("riders:geo", riderId)).toBeNull();
    expect(await app.redis.zscore("riders:last_ping", riderId)).toBeNull();
    expect((await getRider(riderId)).status).toBe("offline");
  });

  it("keeps recently pinged riders", async () => {
    // 10 s old ping: still inside the 60 s presence window.
    await recordPing(app.redis, riderId, 12.97, 77.59, new Date(Date.now() - 10_000));
    await setRiderStatus(riderId, "available");

    const offline = await sweepOfflineRiders({
      redis: app.redis,
      db: app.db,
      now: new Date(),
    });

    expect(offline).not.toContain(riderId);
    expect(await app.redis.zscore("riders:geo", riderId)).not.toBeNull();
    expect(await app.redis.zscore("riders:last_ping", riderId)).not.toBeNull();
    expect((await getRider(riderId)).status).toBe("available");
  });

  it("keeps a rider whose presence key still exists even with a stale ping score", async () => {
    // Presence is the source of truth: an inconsistent old ZSET score alone
    // must not mark a rider offline.
    await app.redis.zadd("riders:last_ping", Date.now() - 120_000, riderId);
    await app.redis.geoadd("riders:geo", 77.59, 12.97, riderId);
    await app.redis.set(`riders:online:${riderId}`, "1", "EX", 60);
    await setRiderStatus(riderId, "available");

    const offline = await sweepOfflineRiders({
      redis: app.redis,
      db: app.db,
      now: new Date(),
    });

    expect(offline).not.toContain(riderId);
    expect(await app.redis.zscore("riders:last_ping", riderId)).not.toBeNull();
    expect(await app.redis.zscore("riders:geo", riderId)).not.toBeNull();
    expect((await getRider(riderId)).status).toBe("available");
  });

  it("sweeps every silent rider in one batch and returns their ids", async () => {
    const stale = new Date(Date.now() - 120_000);
    for (const id of [riderId, otherRiderId]) {
      await recordPing(app.redis, id, 12.97, 77.59, stale);
      await app.redis.zadd("riders:last_ping", stale.getTime(), id);
      await app.redis.del(`riders:online:${id}`);
      await setRiderStatus(id, "busy");
    }

    const offline = await sweepOfflineRiders({
      redis: app.redis,
      db: app.db,
      now: new Date(),
    });

    expect(new Set(offline)).toEqual(new Set([riderId, otherRiderId]));
    expect((await getRider(riderId)).status).toBe("offline");
    expect((await getRider(otherRiderId)).status).toBe("offline");
  });

  it("retries on the next sweep when the Postgres update fails", async () => {
    const stale = new Date(Date.now() - 120_000);
    await recordPing(app.redis, riderId, 12.97, 77.59, stale);
    await app.redis.zadd("riders:last_ping", stale.getTime(), riderId);
    await app.redis.del(`riders:online:${riderId}`);
    await setRiderStatus(riderId, "available");

    // Simulate a transient DB failure on the batched UPDATE.
    const failingDb = {
      query: vi.fn().mockRejectedValueOnce(new Error("db blip")),
    } as unknown as Pool;
    await expect(
      sweepOfflineRiders({ redis: app.redis, db: failingDb, now: new Date() }),
    ).rejects.toThrow("db blip");

    // Nothing was garbage-collected, so the next sweep can retry the same ids.
    expect(await app.redis.zscore("riders:last_ping", riderId)).not.toBeNull();
    expect(await app.redis.zscore("riders:geo", riderId)).not.toBeNull();
    expect((await getRider(riderId)).status).toBe("available");

    const offline = await sweepOfflineRiders({
      redis: app.redis,
      db: app.db,
      now: new Date(),
    });

    expect(offline).toContain(riderId);
    expect(await app.redis.zscore("riders:last_ping", riderId)).toBeNull();
    expect(await app.redis.zscore("riders:geo", riderId)).toBeNull();
    expect((await getRider(riderId)).status).toBe("offline");
  });

  it("returns an empty list when no rider is stale", async () => {
    await recordPing(app.redis, riderId, 12.97, 77.59, new Date());

    const offline = await sweepOfflineRiders({
      redis: app.redis,
      db: app.db,
      now: new Date(),
    });

    expect(offline).toEqual([]);
  });
});

describe("startOfflineSweeper", () => {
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

    const redis = { zrangebyscore: vi.fn().mockResolvedValue([]) } as unknown as Redis;
    const db = { query: vi.fn() } as unknown as Pool;
    const stop = startOfflineSweeper({ redis, db }, 60_000);
    try {
      expect(timers).toHaveLength(1);
      expect(timers[0].hasRef()).toBe(false);
    } finally {
      stop();
      spy.mockRestore();
    }
  });

  it("sweeps on every interval and stops when the stop function runs", async () => {
    const zrangebyscore = vi.fn().mockResolvedValue([]);
    const redis = { zrangebyscore } as unknown as Redis;
    const db = { query: vi.fn() } as unknown as Pool;

    const stop = startOfflineSweeper({ redis, db }, 10);
    try {
      await vi.waitFor(() => expect(zrangebyscore.mock.calls.length).toBeGreaterThan(0));
    } finally {
      stop();
    }

    const callsAfterStop = zrangebyscore.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(zrangebyscore.mock.calls.length).toBe(callsAfterStop);
  });

  it("reports a failed sweep and keeps the interval running", async () => {
    const zrangebyscore = vi
      .fn()
      .mockRejectedValueOnce(new Error("redis down"))
      .mockResolvedValue([]);
    const onError = vi.fn();
    const redis = { zrangebyscore } as unknown as Redis;
    const db = { query: vi.fn() } as unknown as Pool;

    const stop = startOfflineSweeper({ redis, db, onError }, 10);
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(zrangebyscore.mock.calls.length).toBeGreaterThan(1));
    } finally {
      stop();
    }
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});
