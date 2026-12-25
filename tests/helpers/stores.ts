import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import type { Redis } from "ioredis";
import { runMigrations } from "../../src/db/migrate.js";
import { createRedis, closeRedis } from "../../src/redis/client.js";
import { h3CellFor, queueH3Supply, riderH3Key } from "../../src/modules/dispatch/h3.js";
import { onlineKey, RIDERS_GEO_KEY } from "../../src/modules/riders/presence.js";

/**
 * Real Postgres + Redis setup for integration suites.
 *
 * Each suite gets its own database (a suffix on `TEST_DATABASE_URL`) so
 * migrations and fixtures never collide, and Redis database 1 is the only
 * Redis database ever flushed: `flushTestRedis` refuses anything else.
 */

export const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

/** The database name inside a Postgres URL. */
export function databaseName(databaseUrl: string): string {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ""));
  if (!name) throw new Error(`No database name in ${databaseUrl}`);
  return name;
}

/** `TEST_DATABASE_URL` with `suffix` appended to the database name. */
export function testDatabaseUrl(suffix: string): string {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}${suffix}`;
  return url.toString();
}

/** Redis URL forced to database index 1 for test isolation. */
export function testRedisUrl(): string {
  const base = process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? "redis://localhost:6379";
  const url = new URL(base);
  url.pathname = "/1";
  return url.toString();
}

/** Connect to the maintenance database and CREATE DATABASE when missing. */
export async function ensureDatabase(databaseUrl: string): Promise<void> {
  const adminUrl = new URL(databaseUrl);
  const name = databaseName(databaseUrl);
  adminUrl.pathname = "/postgres";
  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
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

/** The two stores a suite shares: a Postgres pool and one Redis client. */
export type TestStores = { db: Pool; redis: Redis };

/**
 * Create the suite's database (fresh schema, all migrations applied) and its
 * Redis client on database 1.
 *
 * `poolMax` exists for race tests: every racer holds one connection while it
 * waits at the race barrier, so the pool must be at least as large as the
 * number of racers.
 */
export async function createTestStores(opts: {
  suffix: string;
  poolMax?: number;
}): Promise<TestStores> {
  const databaseUrl = testDatabaseUrl(opts.suffix);
  await ensureDatabase(databaseUrl);

  const setupPool = new Pool({ connectionString: databaseUrl, max: 1 });
  try {
    await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await setupPool.query("CREATE SCHEMA public");
    await runMigrations(setupPool, MIGRATIONS_DIR);
  } finally {
    await setupPool.end();
  }

  const db = new Pool({ connectionString: databaseUrl, max: opts.poolMax ?? 5 });
  const redis = createRedis(testRedisUrl());
  return { db, redis };
}

/**
 * Index a rider for dispatch the way a real ping does: GEO position, presence
 * TTL key, and H3 cell membership (the spatial brain dispatch expands rings
 * over). `online: false` keeps only the GEO entry, like an expired presence.
 */
export async function indexRider(
  redis: Redis,
  riderId: string,
  lat: number,
  lng: number,
  online = true,
): Promise<void> {
  const pipeline = redis.pipeline();
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  if (online) {
    const now = new Date();
    const cell = h3CellFor({ lat, lng });
    pipeline.set(onlineKey(riderId), String(now.getTime()), "EX", 60);
    pipeline.set(riderH3Key(riderId), cell);
    queueH3Supply(pipeline, cell, riderId, now, 60);
  }
  await pipeline.exec();
}

/** FLUSHDB on database 1 only; a client on any other database is a bug. */
export async function flushTestRedis(redis: Redis): Promise<void> {
  if (redis.options.db !== 1) {
    throw new Error(`Refusing FLUSHDB on Redis database ${String(redis.options.db)}`);
  }
  await redis.flushdb();
}

/** Flush test Redis, then close Redis and Postgres. Safe on partial setup. */
export async function closeTestStores(stores: Partial<TestStores>): Promise<void> {
  if (stores.redis) {
    try {
      await flushTestRedis(stores.redis);
    } catch {
      // Redis already gone; still disconnect below.
    }
    await closeRedis(stores.redis);
  }
  await stores.db?.end();
}
