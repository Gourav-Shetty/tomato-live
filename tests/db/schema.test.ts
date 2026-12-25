import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { createPool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";

/**
 * Integration test for the Postgres schema and the migration runner.
 *
 * Uses TEST_DATABASE_URL when set, otherwise the local docker-compose
 * Postgres with a dedicated `tomato_test` database. The database is created
 * on demand and its public schema is reset before the migrations run, so
 * every run starts from a clean slate.
 */

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://postgres:postgres@localhost:5432/tomato_test";

const MIGRATIONS_DIR = fileURLToPath(
  new URL("../../src/db/migrations", import.meta.url),
);

const REQUIRED_INDEXES = [
  "one_pending_offer_per_order",
  "deliveries_rider_active",
  "deliveries_order_unique",
  "payments_event_unique",
  "webhook_events_event_unique",
  "idempotency_unique",
  "orders_status_idx",
  "riders_user_idx",
];

let pool: Pool;
let applied: string[];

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

async function insertUser(role: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    "INSERT INTO users (email, password_hash, role, name) VALUES ($1, $2, $3, $4) RETURNING id",
    [`${randomUUID()}@example.test`, "hash", role, `Test ${role}`],
  );
  return res.rows[0].id;
}

async function insertRestaurant(): Promise<string> {
  const userId = await insertUser("restaurant");
  const res = await pool.query<{ id: string }>(
    "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id",
    [userId, "Test Kitchen", 12.9716, 77.5946],
  );
  return res.rows[0].id;
}

async function insertOrder(): Promise<string> {
  const customerId = await insertUser("customer");
  const restaurantId = await insertRestaurant();
  const res = await pool.query<{ id: string }>(
    `INSERT INTO orders (customer_id, restaurant_id, total_cents, delivery_lat, delivery_lng)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [customerId, restaurantId, 25000, 12.98, 77.6],
  );
  return res.rows[0].id;
}

async function insertRider(capacity = 2): Promise<string> {
  const userId = await insertUser("rider");
  const res = await pool.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity) VALUES ($1, $2) RETURNING id",
    [userId, capacity],
  );
  return res.rows[0].id;
}

beforeAll(async () => {
  // createPool does not connect yet, so the pool always exists for afterAll.
  pool = createPool(TEST_DATABASE_URL);
  await ensureDatabase(TEST_DATABASE_URL);
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await pool.query("CREATE SCHEMA public");
  applied = await runMigrations(pool, MIGRATIONS_DIR);
});

afterAll(async () => {
  await pool?.end();
});

describe("migration runner", () => {
  it("applies every migration once and records it", async () => {
    const expected = readdirSync(MIGRATIONS_DIR)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(expected.length).toBeGreaterThanOrEqual(7);
    expect(applied).toEqual(expected);

    const rows = await pool.query<{ name: string }>(
      "SELECT name FROM schema_migrations ORDER BY name",
    );
    expect(rows.rows.map((row) => row.name)).toEqual(expected);
  });

  it("is idempotent: a second run applies nothing", async () => {
    await expect(runMigrations(pool, MIGRATIONS_DIR)).resolves.toEqual([]);
  });
});

describe("schema", () => {
  it("declares every required enum value", async () => {
    const res = await pool.query<{ typname: string; labels: string[] }>(
      `SELECT t.typname, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
         FROM pg_type t
         JOIN pg_enum e ON e.enumtypid = t.oid
        WHERE t.typname IN ('user_role', 'order_status', 'payment_status', 'offer_status', 'delivery_status')
        GROUP BY t.typname`,
    );
    const enums = Object.fromEntries(res.rows.map((row) => [row.typname, row.labels]));

    expect(enums.user_role).toEqual(["customer", "restaurant", "rider", "admin"]);
    expect(enums.order_status).toEqual([
      "PLACED",
      "ACCEPTED",
      "READY",
      "PICKED_UP",
      "DELIVERED",
      "CANCELLED",
    ]);
    expect(enums.payment_status).toEqual(["pending", "paid", "failed", "refunded"]);
    expect(enums.offer_status).toEqual(["pending", "accepted", "expired", "declined", "cancelled"]);
    expect(enums.delivery_status).toEqual(["assigned", "picked_up", "delivered", "cancelled"]);
  });

  it("creates the dispatch-safety indexes", async () => {
    const res = await pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE schemaname = 'public'",
    );
    const names = res.rows.map((row) => row.indexname);
    for (const index of REQUIRED_INDEXES) {
      expect(names).toContain(index);
    }
  });

  it("allows at most one pending offer per order", async () => {
    const order = await insertOrder();
    const rider = await insertRider();

    await pool.query(
      "INSERT INTO offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'pending',now()+interval '30 seconds')",
      [order, rider],
    );

    await expect(
      pool.query(
        "INSERT INTO offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'pending',now()+interval '30 seconds')",
        [order, rider],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("allows a new pending offer after the previous one expired", async () => {
    const order = await insertOrder();
    const rider = await insertRider();

    await pool.query(
      "INSERT INTO offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'expired',now()-interval '1 second')",
      [order, rider],
    );
    await expect(
      pool.query(
        "INSERT INTO offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'pending',now()+interval '30 seconds')",
        [order, rider],
      ),
    ).resolves.toBeDefined();
  });

  it("allows only one delivery per order", async () => {
    const order = await insertOrder();
    const rider = await insertRider();

    await pool.query("INSERT INTO deliveries(order_id,rider_id) VALUES($1,$2)", [order, rider]);
    await expect(
      pool.query("INSERT INTO deliveries(order_id,rider_id) VALUES($1,$2)", [order, rider]),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("rejects duplicate payment events", async () => {
    const order = await insertOrder();
    const eventId = `evt_${randomUUID()}`;
    const insert = () =>
      pool.query(
        "INSERT INTO payments(order_id,provider_event_id,amount_cents) VALUES($1,$2,$3)",
        [order, eventId, 25000],
      );

    await insert();
    await expect(insert()).rejects.toMatchObject({ code: "23505" });
  });
});
