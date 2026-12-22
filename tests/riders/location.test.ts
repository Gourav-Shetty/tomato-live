import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import { recordPing } from "../../src/modules/riders/locationService.js";
import { isOnline } from "../../src/modules/riders/presence.js";

/**
 * Rider location integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with a `_location` suffix)
 * and Redis database 1 (never the app's default database 0), flushing only
 * that database, so it cannot race the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_location`;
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

let riderUserId: string;
let otherRiderUserId: string;
let adminUserId: string;
let customerUserId: string;

let riderId: string;
let otherRiderId: string;

let riderToken: string;
let otherRiderToken: string;
let adminToken: string;
let customerToken: string;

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
    [id, `${role}-${id}@location.test`, "not-a-real-hash", role, `Location ${role}`],
  );
  return id;
}

async function insertRider(userId: string): Promise<string> {
  const res = await app.db.query<{ id: string }>(
    "INSERT INTO riders (user_id) VALUES ($1) RETURNING id",
    [userId],
  );
  return res.rows[0].id;
}

function postLocation(rider: string, payload: unknown, token?: string) {
  return app.inject({
    method: "POST",
    url: `/api/riders/${rider}/location`,
    payload: payload as Record<string, unknown>,
    headers: token ? { authorization: `Bearer ${token}` } : {},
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
      JWT_SECRET: "location-test-secret",
      // Longer than the 60 s default so the route test can observe the knob.
      PRESENCE_TTL_SEC: "120",
    }),
  );

  riderUserId = await insertUser("rider");
  otherRiderUserId = await insertUser("rider");
  adminUserId = await insertUser("admin");
  customerUserId = await insertUser("customer");

  riderId = await insertRider(riderUserId);
  otherRiderId = await insertRider(otherRiderUserId);

  riderToken = signToken(app, riderUserId, "rider");
  otherRiderToken = signToken(app, otherRiderUserId, "rider");
  adminToken = signToken(app, adminUserId, "admin");
  customerToken = signToken(app, customerUserId, "customer");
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

describe("recordPing / isOnline", () => {
  it("stores the ping in geo and sets a 60s presence key", async () => {
    const now = new Date();
    await recordPing(app.redis, riderId, 12.97, 77.59, now);

    const pos = await app.redis.geopos("riders:geo", riderId);
    // Redis GEO stores (longitude, latitude).
    expect(Number(pos[0][0])).toBeCloseTo(77.59, 5);
    expect(Number(pos[0][1])).toBeCloseTo(12.97, 5);

    const ttl = await app.redis.ttl(`riders:online:${riderId}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    expect(await isOnline(app.redis, riderId)).toBe(true);

    // The last-ping sorted set scores by ping time.
    expect(Number(await app.redis.zscore("riders:last_ping", riderId))).toBe(now.getTime());
  });

  it("refreshes the presence ttl on every ping", async () => {
    await recordPing(app.redis, riderId, 12.97, 77.59, new Date());
    expect(await isOnline(app.redis, riderId)).toBe(true);

    // A second ping keeps the rider online instead of expiring.
    await recordPing(app.redis, riderId, 12.98, 77.6, new Date());
    expect(await isOnline(app.redis, riderId)).toBe(true);
  });

  it("reports an unknown rider as offline", async () => {
    expect(await isOnline(app.redis, randomUUID())).toBe(false);
  });
});

describe("POST /api/riders/:id/location", () => {
  it("accepts a ping from the rider and returns 200 {ok:true}", async () => {
    const res = await postLocation(riderId, { lat: 12.97, lng: 77.59 }, riderToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const pos = await app.redis.geopos("riders:geo", riderId);
    expect(Number(pos[0][0])).toBeCloseTo(77.59, 5);
    expect(Number(pos[0][1])).toBeCloseTo(12.97, 5);
    expect(await isOnline(app.redis, riderId)).toBe(true);
  });

  it("uses the configured presence TTL for pings", async () => {
    const res = await postLocation(riderId, { lat: 12.97, lng: 77.59 }, riderToken);
    expect(res.statusCode).toBe(200);

    // The app was built with PRESENCE_TTL_SEC=120; the 60 s default would fail.
    const ttl = await app.redis.ttl(`riders:online:${riderId}`);
    expect(ttl).toBeGreaterThan(60);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it("accepts the latitude/longitude spelling", async () => {
    const res = await postLocation(riderId, { latitude: 12.97, longitude: 77.59 }, riderToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });

    const pos = await app.redis.geopos("riders:geo", riderId);
    expect(Number(pos[0][0])).toBeCloseTo(77.59, 5);
  });

  it("rejects a rider token for another rider with 403", async () => {
    const res = await postLocation(riderId, { lat: 12.97, lng: 77.59 }, otherRiderToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
    expect(await isOnline(app.redis, riderId)).toBe(false);
  });

  it("rejects a non-rider role with 403", async () => {
    const res = await postLocation(riderId, { lat: 12.97, lng: 77.59 }, customerToken);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("lets an admin ping for any rider", async () => {
    const res = await postLocation(otherRiderId, { lat: 12.5, lng: 77.5 }, adminToken);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(await isOnline(app.redis, otherRiderId)).toBe(true);
  });

  it("returns 404 for an unknown rider", async () => {
    const res = await postLocation(randomUUID(), { lat: 12.97, lng: 77.59 }, adminToken);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("rejects out-of-range coordinates with 400 VALIDATION_ERROR", async () => {
    const latTooHigh = await postLocation(riderId, { lat: 91, lng: 77.59 }, riderToken);
    expect(latTooHigh.statusCode).toBe(400);
    expect(latTooHigh.json().error.code).toBe("VALIDATION_ERROR");

    const latTooLow = await postLocation(riderId, { lat: -91, lng: 77.59 }, riderToken);
    expect(latTooLow.statusCode).toBe(400);

    const lngTooHigh = await postLocation(riderId, { lat: 12.97, lng: 181 }, riderToken);
    expect(lngTooHigh.statusCode).toBe(400);

    const lngTooLow = await postLocation(riderId, { lat: 12.97, lng: -181 }, riderToken);
    expect(lngTooLow.statusCode).toBe(400);
  });

  it("accepts the coordinate range boundaries", async () => {
    for (const payload of [
      { lat: 90, lng: 180 },
      { lat: -90, lng: -180 },
    ]) {
      const res = await postLocation(riderId, payload, riderToken);
      expect(res.statusCode).toBe(200);
    }
  });

  it("validates the body and the rider id", async () => {
    const missing = await postLocation(riderId, {}, riderToken);
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("VALIDATION_ERROR");

    const onlyLat = await postLocation(riderId, { lat: 12.97 }, riderToken);
    expect(onlyLat.statusCode).toBe(400);

    const notANumber = await postLocation(riderId, { lat: "abc", lng: 77.59 }, riderToken);
    expect(notANumber.statusCode).toBe(400);

    const badId = await postLocation("not-a-uuid", { lat: 12.97, lng: 77.59 }, riderToken);
    expect(badId.statusCode).toBe(400);
  });

  it("requires authentication", async () => {
    const res = await postLocation(riderId, { lat: 12.97, lng: 77.59 });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });
});
