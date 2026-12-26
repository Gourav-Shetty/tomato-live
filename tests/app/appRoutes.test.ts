import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken } from "../../src/auth/guards.js";
import {
  closeTestStores,
  createTestStores,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * App read models used by the React UI: kitchens + menus, profile context,
 * role-scoped order list, enriched order detail, demo checkout and the rider
 * offer board. The graded contract routes are covered by their own suites.
 */

const SUFFIX = "_approutes";
let stores: TestStores;
let app: FastifyInstance;

let customerId: string;
let otherCustomerId: string;
let restaurantUserId: string;
let riderUserId: string;
let adminId: string;
let restaurantId: string;
let emptyRestaurantId: string;
let riderId: string;

let customerToken: string;
let otherCustomerToken: string;
let restaurantToken: string;
let riderToken: string;
let adminToken: string;

let orderId: string;
let offerId: string;

function auth(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

async function insertUser(role: "customer" | "restaurant" | "rider" | "admin", name: string): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', $3, $4)",
    [id, `${role}-${id}@approutes.test`, role, name],
  );
  return id;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "approutes-test-secret",
    }),
  );

  customerId = await insertUser("customer", "Asha Customer");
  otherCustomerId = await insertUser("customer", "Other Customer");
  restaurantUserId = await insertUser("restaurant", "Kitchen Owner");
  riderUserId = await insertUser("rider", "Ravi Rider");
  adminId = await insertUser("admin", "Ops Admin");

  restaurantId = randomUUID();
  emptyRestaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Menu Kitchen', 12.9716, 77.5946)",
    [restaurantId, restaurantUserId],
  );
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Empty Kitchen', 12.98, 77.60)",
    [emptyRestaurantId, restaurantUserId],
  );
  await stores.db.query(
    `INSERT INTO menu_items (restaurant_id, name, description, price_cents, category, veg, sort_order)
     VALUES ($1, 'Masala Dosa', 'Crisp', 12000, 'Dosas', true, 0),
            ($1, 'Filter Coffee', 'Hot', 6000, 'Drinks', true, 1)`,
    [restaurantId],
  );

  riderId = randomUUID();
  await stores.db.query("INSERT INTO riders (id, user_id, capacity) VALUES ($1, $2, 2)", [riderId, riderUserId]);

  customerToken = signToken(app, customerId, "customer");
  otherCustomerToken = signToken(app, otherCustomerId, "customer");
  restaurantToken = signToken(app, restaurantUserId, "restaurant");
  riderToken = signToken(app, riderUserId, "rider");
  adminToken = signToken(app, adminId, "admin");

  // One real order placed and paid through the API.
  const created = await app.inject({
    method: "POST",
    url: "/api/orders",
    headers: auth(customerToken),
    payload: {
      restaurant_id: restaurantId,
      items: [
        { name: "Masala Dosa", qty: 2, unit_price: 120 },
        { name: "Filter Coffee", qty: 1, unit_price: 60 },
      ],
      delivery: { lat: 12.9784, lng: 77.6408 },
    },
  });
  expect(created.statusCode).toBe(200);
  orderId = created.json().id as string;

  const paid = await app.inject({
    method: "POST",
    url: `/api/orders/${orderId}/pay`,
    headers: auth(customerToken),
    payload: { outcome: "paid" },
  });
  expect(paid.statusCode).toBe(200);
  expect(paid.json()).toEqual({ order_id: orderId, payment_status: "paid" });

  offerId = randomUUID();
  await stores.db.query(
    "INSERT INTO offers (id, order_id, rider_id, status, expires_at) VALUES ($1, $2, $3, 'pending', now() + interval '30 seconds')",
    [offerId, orderId, riderId],
  );
});

afterAll(async () => {
  await app?.close();
  await closeTestStores(stores);
});

describe("app read models", () => {
  it("lists kitchens with menus and hides empty kitchens from customers", async () => {
    const asCustomer = await app.inject({ method: "GET", url: "/api/restaurants", headers: auth(customerToken) });
    expect(asCustomer.statusCode).toBe(200);
    const kitchens = asCustomer.json().restaurants as Array<{ id: string; name: string; menu: unknown[] }>;
    expect(kitchens.map((k) => k.name)).toEqual(["Menu Kitchen"]);
    expect(kitchens[0].menu).toHaveLength(2);

    const asOwner = await app.inject({ method: "GET", url: "/api/restaurants", headers: auth(restaurantToken) });
    const owned = asOwner.json().restaurants as Array<{ id: string; is_mine: boolean }>;
    expect(owned.map((k) => k.id).sort()).toEqual([emptyRestaurantId, restaurantId].sort());
    expect(owned.every((k) => k.is_mine)).toBe(true);
  });

  it("returns the signed-in user's rider or restaurant context", async () => {
    const asRider = await app.inject({ method: "GET", url: "/api/me/context", headers: auth(riderToken) });
    expect(asRider.statusCode).toBe(200);
    expect(asRider.json()).toMatchObject({
      user: { id: riderUserId, role: "rider", name: "Ravi Rider" },
      rider: { id: riderId, capacity: 2, online: false },
      restaurants: [],
    });

    const asOwner = await app.inject({ method: "GET", url: "/api/me/context", headers: auth(restaurantToken) });
    expect(asOwner.json().restaurants).toHaveLength(2);
    expect(asOwner.json().rider).toBeNull();
  });

  it("scopes the order list by role and enriches each row", async () => {
    const own = await app.inject({ method: "GET", url: "/api/orders", headers: auth(customerToken) });
    expect(own.statusCode).toBe(200);
    const ownOrders = own.json().orders as Array<Record<string, unknown>>;
    expect(ownOrders).toHaveLength(1);
    expect(ownOrders[0]).toMatchObject({
      id: orderId,
      status: "PLACED",
      payment_status: "paid",
      total: 300,
      restaurant: { id: restaurantId, name: "Menu Kitchen" },
      customer: { id: customerId, name: "Asha Customer" },
      delivery: { lat: 12.9784, lng: 77.6408 },
    });
    expect(ownOrders[0].items).toHaveLength(2);

    const stranger = await app.inject({ method: "GET", url: "/api/orders", headers: auth(otherCustomerToken) });
    expect(stranger.json().orders).toEqual([]);

    const kitchen = await app.inject({ method: "GET", url: "/api/orders", headers: auth(restaurantToken) });
    expect(kitchen.json().orders).toHaveLength(1);

    const rider = await app.inject({ method: "GET", url: "/api/orders", headers: auth(riderToken) });
    expect(rider.json().orders).toEqual([]);

    const admin = await app.inject({ method: "GET", url: "/api/orders", headers: auth(adminToken) });
    expect(admin.json().orders).toHaveLength(1);
  });

  it("serves the enriched detail with the same access rules as GET /api/orders/:id", async () => {
    const own = await app.inject({ method: "GET", url: `/api/orders/${orderId}/detail`, headers: auth(customerToken) });
    expect(own.statusCode).toBe(200);
    expect(own.json()).toMatchObject({ id: orderId, restaurant: { name: "Menu Kitchen" }, payment_status: "paid" });

    const stranger = await app.inject({ method: "GET", url: `/api/orders/${orderId}/detail`, headers: auth(otherCustomerToken) });
    expect(stranger.statusCode).toBe(403);

    const admin = await app.inject({ method: "GET", url: `/api/orders/${orderId}/detail`, headers: auth(adminToken) });
    expect(admin.statusCode).toBe(200);

    const missing = await app.inject({ method: "GET", url: `/api/orders/${randomUUID()}/detail`, headers: auth(adminToken) });
    expect(missing.statusCode).toBe(404);
  });

  it("settles only the caller's own order through the demo checkout", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: auth(customerToken),
      payload: { restaurant_id: restaurantId, items: [{ name: "Filter Coffee", qty: 1, unit_price: 60 }] },
    });
    const secondOrderId = created.json().id as string;

    const stranger = await app.inject({
      method: "POST",
      url: `/api/orders/${secondOrderId}/pay`,
      headers: auth(otherCustomerToken),
      payload: { outcome: "paid" },
    });
    expect(stranger.statusCode).toBe(403);

    const paid = await app.inject({
      method: "POST",
      url: `/api/orders/${secondOrderId}/pay`,
      headers: auth(customerToken),
      payload: { outcome: "paid" },
    });
    expect(paid.statusCode).toBe(200);
    expect(paid.json().payment_status).toBe("paid");

    const detail = await app.inject({ method: "GET", url: `/api/orders/${secondOrderId}/detail`, headers: auth(customerToken) });
    expect(detail.json().payment_status).toBe("paid");

    // Replaying the checkout is idempotent.
    const again = await app.inject({
      method: "POST",
      url: `/api/orders/${secondOrderId}/pay`,
      headers: auth(customerToken),
      payload: { outcome: "paid" },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().payment_status).toBe("paid");
  });

  it("returns the rider's offer board while the contract offers route keeps its exact shape", async () => {
    const board = await app.inject({ method: "GET", url: `/api/riders/${riderId}/offer-board`, headers: auth(riderToken) });
    expect(board.statusCode).toBe(200);
    const offers = board.json().offers as Array<Record<string, unknown>>;
    expect(offers).toHaveLength(1);
    expect(offers[0]).toMatchObject({
      offer_id: offerId,
      order_id: orderId,
      total: 300,
      restaurant: { id: restaurantId, name: "Menu Kitchen" },
      delivery: { lat: 12.9784, lng: 77.6408 },
    });
    expect(offers[0].items).toHaveLength(2);
    expect(offers[0].expires_at).toEqual(expect.any(String));

    const contract = await app.inject({ method: "GET", url: `/api/riders/${riderId}/offers`, headers: auth(riderToken) });
    expect(contract.statusCode).toBe(200);
    expect(contract.json()).toEqual({ offers: [{ offer_id: offerId, order_id: orderId }] });

    const forbidden = await app.inject({ method: "GET", url: `/api/riders/${riderId}/offer-board`, headers: auth(customerToken) });
    expect(forbidden.statusCode).toBe(403);

    const admin = await app.inject({ method: "GET", url: `/api/riders/${riderId}/offer-board`, headers: auth(adminToken) });
    expect(admin.statusCode).toBe(200);
  });
});
