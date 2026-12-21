import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { requireRole, signToken } from "../../src/auth/guards.js";

/**
 * Eval actor factory integration test.
 *
 * Runs against its own database (TEST_DATABASE_URL with an `_eval` suffix) so
 * it can reset its schema without racing the other integration tests.
 */
const TEST_DATABASE_URL = (() => {
  const base =
    process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/tomato_test";
  const url = new URL(base);
  url.pathname = `${url.pathname}_eval`;
  return url.toString();
})();

const MIGRATIONS_DIR = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

/** Centre used when the request omits `near`. */
const DEFAULT_NEAR = { lat: 12.97, lng: 77.59 };
/** Half-width of the ~1 km spread: (Math.random() - 0.5) * 0.01. */
const SPREAD = 0.005;

let app: FastifyInstance;
let setupPool: Pool;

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

/** Decode a JWT payload without verifying it (the route already trusts it). */
function claims(token: string): { sub?: string; role?: string } {
  const payload = token.split(".")[1];
  return JSON.parse(Buffer.from(payload, "base64url").toString());
}

async function countRows(table: "users" | "riders" | "restaurants"): Promise<number> {
  const res = await app.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return res.rows[0].n;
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
      JWT_SECRET: "eval-test-secret",
      EVAL_MODE: "true",
    }),
  );

  // Test-only route: proves riders[].id is riders.id and that the rider token
  // authenticates as the rider's user. Never registered in production code.
  app.get<{ Params: { id: string } }>(
    "/__test/rider/:id",
    { preHandler: [app.authenticate, requireRole("rider")] },
    async (request, reply) => {
      const res = await app.db.query<{ id: string }>(
        "SELECT id FROM riders WHERE id = $1 AND user_id = $2",
        [request.params.id, request.user.sub],
      );
      if (res.rowCount === 0) {
        return reply
          .code(404)
          .send({ error: { code: "NOT_FOUND", message: "Rider not found", details: null } });
      }
      return { rider_id: res.rows[0].id };
    },
  );
});

afterAll(async () => {
  await app?.close();
  await setupPool?.end();
});

describe("POST /api/eval/actors", () => {
  it("creates actors with tokens", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: {
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.97, lng: 77.59 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(200);

    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(["customers", "restaurants", "riders"]);
    expect(body.riders).toHaveLength(2);
    expect(body.restaurants).toHaveLength(1);
    expect(body.customers).toHaveLength(1);

    expect(body.riders[0]).toEqual({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 2,
    });
    expect(Object.keys(body.riders[0]).sort()).toEqual(["capacity", "id", "token"]);
    expect(Object.keys(body.restaurants[0]).sort()).toEqual(["id", "token"]);
    expect(Object.keys(body.customers[0]).sort()).toEqual(["id", "token"]);

    // Rider id is riders.id; the token subject is the rider's user id.
    const rider = body.riders[0];
    const riderRow = await app.db.query<{ user_id: string }>(
      "SELECT user_id FROM riders WHERE id = $1",
      [rider.id],
    );
    expect(riderRow.rowCount).toBe(1);
    expect(claims(rider.token)).toMatchObject({ sub: riderRow.rows[0].user_id, role: "rider" });
    expect(rider.id).not.toBe(riderRow.rows[0].user_id);

    // Restaurant id is restaurants.id; the token subject is its user id.
    const restaurant = body.restaurants[0];
    const restaurantRow = await app.db.query<{ user_id: string }>(
      "SELECT user_id FROM restaurants WHERE id = $1",
      [restaurant.id],
    );
    expect(restaurantRow.rowCount).toBe(1);
    expect(claims(restaurant.token)).toMatchObject({
      sub: restaurantRow.rows[0].user_id,
      role: "restaurant",
    });

    // Customer id is the user id (orders reference users(id)).
    const customer = body.customers[0];
    const customerRow = await app.db.query<{ role: string }>(
      "SELECT role FROM users WHERE id = $1",
      [customer.id],
    );
    expect(customerRow.rows[0].role).toBe("customer");
    expect(claims(customer.token)).toMatchObject({ sub: customer.id, role: "customer" });

    // Rider id works on a rider route; the token authenticates as rider.
    const riderRoute = await app.inject({
      method: "GET",
      url: `/__test/rider/${rider.id}`,
      headers: { authorization: `Bearer ${rider.token}` },
    });
    expect(riderRoute.statusCode).toBe(200);
    expect(riderRoute.json()).toEqual({ rider_id: rider.id });
  });

  it("defaults near to Bengaluru centre and rider capacity to 2", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1, restaurants: 1, customers: 1 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.riders[0].capacity).toBe(2);

    const riderRow = await app.db.query<{ capacity: number }>(
      "SELECT capacity FROM riders WHERE id = $1",
      [body.riders[0].id],
    );
    expect(riderRow.rows[0].capacity).toBe(2);

    // Restaurants carry coordinates, so the default centre is observable there.
    const restaurantRow = await app.db.query<{ lat: number; lng: number }>(
      "SELECT lat, lng FROM restaurants WHERE id = $1",
      [body.restaurants[0].id],
    );
    const { lat, lng } = restaurantRow.rows[0];
    expect(lat).toBeGreaterThanOrEqual(DEFAULT_NEAR.lat - SPREAD);
    expect(lat).toBeLessThanOrEqual(DEFAULT_NEAR.lat + SPREAD);
    expect(lng).toBeGreaterThanOrEqual(DEFAULT_NEAR.lng - SPREAD);
    expect(lng).toBeLessThanOrEqual(DEFAULT_NEAR.lng + SPREAD);
  });

  it("uses rider_capacity and the requested near point", async () => {
    const near = { lat: 13.01, lng: 77.62 };
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1, restaurants: 1, customers: 0, near, rider_capacity: 3 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.riders[0].capacity).toBe(3);

    const restaurantRow = await app.db.query<{ lat: number; lng: number }>(
      "SELECT lat, lng FROM restaurants WHERE id = $1",
      [body.restaurants[0].id],
    );
    const { lat, lng } = restaurantRow.rows[0];
    expect(lat).toBeGreaterThanOrEqual(near.lat - SPREAD);
    expect(lat).toBeLessThanOrEqual(near.lat + SPREAD);
    expect(lng).toBeGreaterThanOrEqual(near.lng - SPREAD);
    expect(lng).toBeLessThanOrEqual(near.lng + SPREAD);
  });

  it("creates distinct eval identities on every call", async () => {
    const payload = { riders: 1, restaurants: 1, customers: 1 };
    const first = (await app.inject({ method: "POST", url: "/api/eval/actors", payload })).json();
    const second = (await app.inject({ method: "POST", url: "/api/eval/actors", payload })).json();
    expect(first.riders[0].id).not.toBe(second.riders[0].id);
    expect(first.restaurants[0].id).not.toBe(second.restaurants[0].id);
    expect(first.customers[0].id).not.toBe(second.customers[0].id);
  });

  it("validates the request body", async () => {
    const missing = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: 1 },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error.code).toBe("VALIDATION_ERROR");

    const negative = await app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: { riders: -1, restaurants: 0, customers: 0 },
    });
    expect(negative.statusCode).toBe(400);
    expect(negative.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("rolls back so a partial payload is never returned", async () => {
    const { createActors } = await import("../../src/modules/eval/service.js");
    const usersBefore = await countRows("users");
    const ridersBefore = await countRows("riders");

    let riderSigns = 0;
    await expect(
      createActors(
        {
          db: app.db,
          signToken: (userId, role) => {
            if (role === "rider" && ++riderSigns === 2) throw new Error("boom");
            return signToken(app, userId, role);
          },
        },
        { riders: 2, restaurants: 1, customers: 1, near: DEFAULT_NEAR },
      ),
    ).rejects.toThrow("boom");

    expect(await countRows("users")).toBe(usersBefore);
    expect(await countRows("riders")).toBe(ridersBefore);
  });
});

describe("EVAL_MODE gate", () => {
  it("is hidden when eval mode is off", async () => {
    const disabled = await buildApp(loadConfig({ EVAL_MODE: "false" }));
    try {
      const res = await disabled.inject({
        method: "POST",
        url: "/api/eval/actors",
        payload: { riders: 1, restaurants: 1, customers: 1 },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("NOT_FOUND");
    } finally {
      await disabled.close();
    }
  });
});
