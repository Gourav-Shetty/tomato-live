import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { DEMO_ACCOUNTS, seedDemoLogins } from "./seed.js";

/**
 * Deterministic E2E seed + manifest.
 *
 * Upserts the four demo accounts and a fixed restaurant, then drives the real
 * API to create three fixed scenarios and writes the generated ids to a
 * git-ignored manifest (`e2e-seed-manifest.json`) that tests read:
 *
 *   S1 paid_ready  - paid, ACCEPTED, READY (waiting for dispatch)
 *   S2 unpaid      - PLACED, unpaid (the 402 payment gate path)
 *   S3 delivered   - paid, ACCEPTED, READY, rider accepted, PICKED_UP, DELIVERED
 *
 * Idempotent: accounts/restaurant are reused by email/name and each scenario
 * reuses an existing order in the same state instead of duplicating it.
 * Refuses a non-local API_URL unless E2E_ALLOW_REMOTE=1.
 */

/** Fixed restaurant the scenarios use. */
export const E2E_RESTAURANT = { name: "Tomato Test Kitchen", lat: 12.9716, lng: 77.5946 };
/** Fixed delivery point for the scenarios. */
export const E2E_DELIVERY = { lat: 12.98, lng: 77.6 };

/** Refuse non-local targets unless explicitly allowed. */
export function assertLocalTarget(apiUrl: string, allowRemote: boolean): void {
  let host: string;
  try {
    host = new URL(apiUrl).hostname;
  } catch {
    throw new Error(`Invalid API_URL: ${apiUrl}`);
  }
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!local && !allowRemote) {
    throw new Error(
      `Refusing to seed a non-local API_URL (${host}); set E2E_ALLOW_REMOTE=1 to override`,
    );
  }
}

/** Shape of the manifest written for tests. */
export type E2eManifest = {
  apiUrl: string;
  generated_at: string;
  accounts: Record<string, { email: string; password: string }>;
  restaurantId: string;
  riderId: string;
  orders: { paid_ready: string | null; unpaid: string | null; delivered: string | null };
};

type Json = Record<string, unknown>;

async function api(
  baseUrl: string,
  method: string,
  route: string,
  token: string | undefined,
  body?: unknown,
): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: Json = {};
  try {
    json = text === "" ? {} : (JSON.parse(text) as Json);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function login(baseUrl: string, email: string, password: string): Promise<string> {
  const res = await api(baseUrl, "POST", "/api/auth/login", undefined, { email, password });
  if (res.status !== 200 || typeof res.json.token !== "string") {
    throw new Error(`Login failed for ${email}: ${res.status} ${JSON.stringify(res.json)}`);
  }
  return res.json.token;
}

/** Ensure the fixed restaurant exists for the restaurant demo user. */
async function ensureRestaurant(pool: Pool): Promise<string> {
  const owner = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
    "restaurant@tomato.test",
  ]);
  const ownerId = owner.rows[0].id;
  const existing = await pool.query<{ id: string }>(
    "SELECT id FROM restaurants WHERE user_id = $1 AND name = $2 LIMIT 1",
    [ownerId, E2E_RESTAURANT.name],
  );
  if ((existing.rowCount ?? 0) > 0) return existing.rows[0].id;
  const inserted = await pool.query<{ id: string }>(
    "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id",
    [ownerId, E2E_RESTAURANT.name, E2E_RESTAURANT.lat, E2E_RESTAURANT.lng],
  );
  return inserted.rows[0].id;
}

async function ensureRider(pool: Pool): Promise<string> {
  const user = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
    "rider@tomato.test",
  ]);
  const userId = user.rows[0].id;
  const existing = await pool.query<{ id: string }>("SELECT id FROM riders WHERE user_id = $1 LIMIT 1", [
    userId,
  ]);
  if ((existing.rowCount ?? 0) > 0) return existing.rows[0].id;
  const inserted = await pool.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity) VALUES ($1, 2) RETURNING id",
    [userId],
  );
  return inserted.rows[0].id;
}

/** Find an existing scenario order in the given state, or null. */
async function findScenarioOrder(
  pool: Pool,
  customerId: string,
  restaurantId: string,
  status: string,
  paymentStatus: string,
): Promise<string | null> {
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM orders
      WHERE customer_id = $1 AND restaurant_id = $2 AND status = $3 AND payment_status = $4
      ORDER BY created_at DESC LIMIT 1`,
    [customerId, restaurantId, status, paymentStatus],
  );
  return res.rows[0]?.id ?? null;
}

async function createOrderViaApi(
  baseUrl: string,
  customerToken: string,
  restaurantId: string,
): Promise<string> {
  const res = await api(baseUrl, "POST", "/api/orders", customerToken, {
    restaurant_id: restaurantId,
    items: [{ name: "Masala Dosa", qty: 1, unit_price: 120 }],
    delivery: E2E_DELIVERY,
  });
  if (res.status !== 200 || typeof res.json.id !== "string") {
    throw new Error(`Order creation failed: ${res.status} ${JSON.stringify(res.json)}`);
  }
  return res.json.id;
}

async function payViaApi(baseUrl: string, adminToken: string, orderId: string): Promise<void> {
  const res = await api(baseUrl, "POST", "/api/eval/payments/simulate", adminToken, {
    order_id: orderId,
    outcome: "paid",
  });
  if (res.status !== 200) {
    throw new Error(`Payment simulation failed: ${res.status} ${JSON.stringify(res.json)}`);
  }
}

async function setStatus(
  baseUrl: string,
  orderId: string,
  status: string,
  token: string,
): Promise<void> {
  const res = await api(baseUrl, "POST", `/api/orders/${orderId}/status`, token, { status });
  if (res.status !== 200) {
    throw new Error(`Status ${status} failed: ${res.status} ${JSON.stringify(res.json)}`);
  }
}

async function main(): Promise<void> {
  const apiUrl = (process.env.API_URL ?? "http://localhost:3000").replace(/\/+$/, "");
  assertLocalTarget(apiUrl, process.env.E2E_ALLOW_REMOTE === "1");

  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  try {
    await seedDemoLogins(pool);
    const restaurantId = await ensureRestaurant(pool);
    const riderId = await ensureRider(pool);
    const customer = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
      "customer@tomato.test",
    ]);
    const customerId = customer.rows[0].id;

    const tokens: Record<string, string> = {};
    for (const account of DEMO_ACCOUNTS) {
      tokens[account.role] = await login(apiUrl, account.email, account.password);
    }

    // S1: paid + READY (waiting for dispatch).
    let paidReady = await findScenarioOrder(pool, customerId, restaurantId, "READY", "paid");
    if (paidReady === null) {
      paidReady = await createOrderViaApi(apiUrl, tokens.customer, restaurantId);
      await payViaApi(apiUrl, tokens.admin, paidReady);
      await setStatus(apiUrl, paidReady, "ACCEPTED", tokens.restaurant);
      await setStatus(apiUrl, paidReady, "READY", tokens.restaurant);
    }

    // S2: unpaid PLACED (the 402 payment gate path).
    let unpaid = await findScenarioOrder(pool, customerId, restaurantId, "PLACED", "pending");
    if (unpaid === null) {
      unpaid = await createOrderViaApi(apiUrl, tokens.customer, restaurantId);
    }

    // S3: delivered end to end.
    let delivered = await findScenarioOrder(pool, customerId, restaurantId, "DELIVERED", "paid");
    if (delivered === null) {
      delivered = await createOrderViaApi(apiUrl, tokens.customer, restaurantId);
      await payViaApi(apiUrl, tokens.admin, delivered);
      await setStatus(apiUrl, delivered, "ACCEPTED", tokens.restaurant);
      await setStatus(apiUrl, delivered, "READY", tokens.restaurant);
      // Assign the demo rider through the real offer/accept path.
      const offer = await pool.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'pending', now() + interval '30 seconds')
         RETURNING id`,
        [delivered, riderId],
      );
      const accepted = await api(
        apiUrl,
        "POST",
        `/api/riders/${riderId}/offers/${offer.rows[0].id}/accept`,
        tokens.rider,
      );
      if (accepted.status !== 200) {
        throw new Error(`Offer accept failed: ${accepted.status} ${JSON.stringify(accepted.json)}`);
      }
      await setStatus(apiUrl, delivered, "PICKED_UP", tokens.rider);
      await setStatus(apiUrl, delivered, "DELIVERED", tokens.rider);
    }

    const manifest: E2eManifest = {
      apiUrl,
      generated_at: new Date().toISOString(),
      accounts: Object.fromEntries(
        DEMO_ACCOUNTS.map((account) => [account.role, { email: account.email, password: account.password }]),
      ),
      restaurantId,
      riderId,
      orders: { paid_ready: paidReady, unpaid, delivered },
    };
    const manifestPath = process.env.E2E_MANIFEST ?? "e2e-seed-manifest.json";
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    console.log(`Wrote ${manifestPath}`);
    console.log(JSON.stringify(manifest, null, 2));
  } finally {
    await pool.end();
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(path.resolve(entrypoint)).href) {
  await main();
}
