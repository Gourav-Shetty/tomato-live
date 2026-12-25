import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import { recordPing } from "../../src/modules/riders/locationService.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Geo-fenced proof of delivery tests.
 *
 * The rider's last Redis ping is compared with the drop-off when the order is
 * marked DELIVERED. Audit-only by default; with DELIVERY_GEO_ENFORCE=true a
 * far delivery is rejected with 409 GEO_MISMATCH (unless overridden).
 */

const SUFFIX = "_proof";
const RESTAURANT = { lat: 12.97, lng: 77.59 };
const CUSTOMER = { lat: 12.98, lng: 77.6 };

let stores: TestStores;
let app: FastifyInstance;
let enforced: FastifyInstance;

let customerId: string;
let restaurantUserId: string;
let riderUserId: string;
let restaurantId: string;
let riderId: string;
let customerToken: string;
let restaurantToken: string;
let riderToken: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@proof.test`, "not-a-real-hash", role, `Proof ${role}`],
  );
  return id;
}

/** An order already PICKED_UP by the test rider, ready to be delivered. */
async function pickedUpOrder(): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents,
                         delivery_lat, delivery_lng, rider_id)
     VALUES ($1, $2, $3, 'PICKED_UP', 'paid', 12000, $4, $5, $6)`,
    [id, customerId, restaurantId, CUSTOMER.lat, CUSTOMER.lng, riderId],
  );
  await stores.db.query(
    "INSERT INTO deliveries (order_id, rider_id, status, picked_up_at) VALUES ($1, $2, 'picked_up', now())",
    [id, riderId],
  );
  return id;
}

function deliver(instance: FastifyInstance, orderId: string, override?: boolean) {
  return instance.inject({
    method: "POST",
    url: `/api/orders/${orderId}/status`,
    payload: { status: "DELIVERED", ...(override === undefined ? {} : { override }) },
    headers: { authorization: `Bearer ${riderToken}` },
  });
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  const baseEnv = {
    DATABASE_URL: testDatabaseUrl(SUFFIX),
    REDIS_URL: testRedisUrl(),
    JWT_SECRET: "proof-test-secret",
  };
  app = await buildApp(loadConfig(baseEnv));
  enforced = await buildApp(loadConfig({ ...baseEnv, DELIVERY_GEO_ENFORCE: "true" }));

  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Proof Kitchen', $3, $4)",
    [restaurantId, restaurantUserId, RESTAURANT.lat, RESTAURANT.lng],
  );
  riderId = (
    await stores.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;

  customerToken = signToken(app, customerId, "customer");
  restaurantToken = signToken(app, restaurantUserId, "restaurant");
  riderToken = signToken(app, riderUserId, "rider");
});

beforeEach(async () => {
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await enforced?.close();
  await app?.close();
  await closeTestStores(stores);
});

describe("geo-verified proof of delivery", () => {
  it("records geo_match=true when the rider's last ping is within the radius", async () => {
    const orderId = await pickedUpOrder();
    await recordPing(stores.redis, riderId, CUSTOMER.lat + 0.0005, CUSTOMER.lng, new Date());

    const res = await deliver(app, orderId);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("DELIVERED");

    const proof = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}/proof`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(proof.statusCode).toBe(200);
    expect(proof.json()).toMatchObject({
      order_id: orderId,
      rider_id: riderId,
      geo_match: true,
      radius_m: 200,
    });
    expect(proof.json().distance_m).toBeLessThan(200);
  });

  it("records geo_match=false but still delivers by default (audit only)", async () => {
    const orderId = await pickedUpOrder();
    // ~1.1 km away from the customer.
    await recordPing(stores.redis, riderId, CUSTOMER.lat + 0.01, CUSTOMER.lng, new Date());

    const res = await deliver(app, orderId);
    expect(res.statusCode).toBe(200);

    const proof = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}/proof`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(proof.json().geo_match).toBe(false);
    expect(proof.json().distance_m).toBeGreaterThan(200);
  });

  it("rejects a far delivery with 409 GEO_MISMATCH when enforcement is on, leaving the order PICKED_UP", async () => {
    const orderId = await pickedUpOrder();
    await recordPing(stores.redis, riderId, CUSTOMER.lat + 0.01, CUSTOMER.lng, new Date());

    const res = await deliver(enforced, orderId);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("GEO_MISMATCH");
    expect(res.json().error.details.distance_m).toBeGreaterThan(200);

    const order = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].status).toBe("PICKED_UP");
    const proofs = await stores.db.query("SELECT 1 FROM delivery_proofs WHERE order_id = $1", [orderId]);
    expect(proofs.rowCount).toBe(0);
  });

  it("accepts an explicit override when enforcement is on", async () => {
    const orderId = await pickedUpOrder();
    await recordPing(stores.redis, riderId, CUSTOMER.lat + 0.01, CUSTOMER.lng, new Date());

    const res = await deliver(enforced, orderId, true);
    expect(res.statusCode).toBe(200);
    const proof = await enforced.inject({
      method: "GET",
      url: `/api/orders/${orderId}/proof`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(proof.json().geo_match).toBe(false);
  });

  it("flags no_rider_location when the rider never pinged", async () => {
    const orderId = await pickedUpOrder();
    const res = await deliver(app, orderId);
    expect(res.statusCode).toBe(200);
    const proof = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}/proof`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(proof.json().geo_match).toBe(false);
    expect(proof.json().flags).toMatchObject({ no_rider_location: true });
  });

  it("returns 404 for an order without a proof and 403 for a stranger", async () => {
    const orderId = await pickedUpOrder();
    const missing = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}/proof`,
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(missing.statusCode).toBe(404);

    const strangerId = await insertUser("customer");
    const strangerToken = signToken(app, strangerId, "customer");
    const forbidden = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}/proof`,
      headers: { authorization: `Bearer ${strangerToken}` },
    });
    expect(forbidden.statusCode).toBe(403);
  });
});
