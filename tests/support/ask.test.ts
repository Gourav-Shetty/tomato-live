import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import { guardRephrase } from "../../src/modules/support/service.js";
import {
  onlineKey,
  PRESENCE_TTL_SEC,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
} from "../../src/modules/riders/presence.js";
import {
  closeTestStores,
  createTestStores,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Grounded AI support tests.
 *
 * Runs against its own database (`_ask` suffix) and Redis database 1 so the
 * fixtures never collide with other integration suites. Every assertion is
 * about real data the endpoint read: a status word that exists in Postgres, a
 * rider location that exists in Redis, a delay reason from the classifier.
 */

let app: FastifyInstance;
let stores: TestStores;

let customerId: string;
let otherCustomerId: string;
let noOrdersCustomerId: string;
let implicitOrdersCustomerId: string;
let riderId: string;
let restaurantId: string;

let customerToken: string;
let otherCustomerToken: string;
let noOrdersToken: string;
let implicitOrdersToken: string;

const MINUTE = 60_000;

/** LLM env saved by beforeAll so a developer's exported key can't leak in. */
let savedLlmEnv: { apiKey: string | undefined; provider: string | undefined } = {
  apiKey: undefined,
  provider: undefined,
};

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@ask.test`, "not-a-real-hash", role, `Ask ${role}`],
  );
  return id;
}

type InsertOrderOptions = {
  customerId?: string;
  status?: string;
  paymentStatus?: string;
  ageMinutes?: number;
  riderId?: string | null;
  delivery?: { lat: number; lng: number };
};

/** Insert an order (plus its PLACED event) directly, stamped in the past. */
async function insertOrder(options: InsertOrderOptions = {}): Promise<string> {
  const id = randomUUID();
  const createdAt = new Date(Date.now() - (options.ageMinutes ?? 2) * MINUTE);
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status,
                         total_cents, delivery_lat, delivery_lng, rider_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
    [
      id,
      options.customerId ?? customerId,
      restaurantId,
      options.status ?? "PLACED",
      options.paymentStatus ?? "paid",
      12_000,
      options.delivery?.lat ?? 12.99,
      options.delivery?.lng ?? 77.6,
      options.riderId ?? null,
      createdAt,
    ],
  );
  await stores.db.query(
    "INSERT INTO order_events (order_id, from_status, to_status, created_at) VALUES ($1, NULL, 'PLACED', $2)",
    [id, createdAt],
  );
  return id;
}

async function insertEvent(
  orderId: string,
  to: string,
  minutesAgo: number,
  from: string,
): Promise<void> {
  await stores.db.query(
    "INSERT INTO order_events (order_id, from_status, to_status, created_at) VALUES ($1, $2, $3, $4)",
    [orderId, from, to, new Date(Date.now() - minutesAgo * MINUTE)],
  );
}

function ask(token: string | undefined, question: string, orderId?: string) {
  return app.inject({
    method: "POST",
    url: "/api/support/ask",
    payload: {
      question,
      ...(orderId === undefined ? {} : { order_id: orderId }),
    } as Record<string, unknown>,
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  });
}

beforeAll(async () => {
  // The LLM branch is env-gated at request time: clear it so this suite never
  // touches the network even when the developer or CI has a key exported.
  savedLlmEnv = {
    apiKey: process.env.LLM_API_KEY,
    provider: process.env.LLM_PROVIDER,
  };
  delete process.env.LLM_API_KEY;
  delete process.env.LLM_PROVIDER;

  stores = await createTestStores({ suffix: "_ask" });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl("_ask"),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "ask-test-secret",
    }),
  );

  customerId = await insertUser("customer");
  otherCustomerId = await insertUser("customer");
  noOrdersCustomerId = await insertUser("customer");
  implicitOrdersCustomerId = await insertUser("customer");

  const restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Ask Test Restaurant", 12.97, 77.59],
  );

  const riderUserId = await insertUser("rider");
  riderId = (
    await stores.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;

  customerToken = signToken(app, customerId, "customer");
  otherCustomerToken = signToken(app, otherCustomerId, "customer");
  noOrdersToken = signToken(app, noOrdersCustomerId, "customer");
  implicitOrdersToken = signToken(app, implicitOrdersCustomerId, "customer");
});

afterAll(async () => {
  await app?.close();
  await closeTestStores(stores);
  if (savedLlmEnv.apiKey !== undefined) process.env.LLM_API_KEY = savedLlmEnv.apiKey;
  if (savedLlmEnv.provider !== undefined) process.env.LLM_PROVIDER = savedLlmEnv.provider;
});

describe("POST /api/support/ask", () => {
  it("answers where-is-my-order from the database", async () => {
    const orderId = await insertOrder({ status: "READY", ageMinutes: 20 });

    const res = await ask(customerToken, "where is my order?", orderId);

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.answer).toContain("READY");
    expect(body.tools_used).toContain("getOrderStatus");
    expect(body.order_id).toBe(orderId);
    expect(body.grounded).toBe(true);
  });

  it("answers why-is-it-late with a delay reason", async () => {
    // READY for 10 minutes with no rider ever accepting it.
    const orderId = await insertOrder({ status: "READY", ageMinutes: 15 });
    await insertEvent(orderId, "READY", 10, "ACCEPTED");

    const res = await ask(customerToken, "why is my order late?", orderId);

    expect(res.statusCode).toBe(200);
    expect(res.json().answer.toLowerCase()).toContain("rider");
    expect(res.json().tools_used).toContain("getDelayReason");
  });

  it("never invents a status when there is no order", async () => {
    const res = await ask(noOrdersToken, "where is my order?");

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.order_id).toBeNull();
    expect(body.answer).not.toMatch(/PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED/);
    expect(body.answer.toLowerCase()).toContain("don't have");
    expect(body.tools_used).toEqual([]);
  });

  it("refuses another customer's order", async () => {
    const orderId = await insertOrder({ status: "PLACED" });

    const res = await ask(otherCustomerToken, "where is my order?", orderId);

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("resolves the latest active order when no order id is given", async () => {
    await insertOrder({
      customerId: implicitOrdersCustomerId,
      status: "DELIVERED",
      ageMinutes: 30,
    });
    const active = await insertOrder({
      customerId: implicitOrdersCustomerId,
      status: "ACCEPTED",
      ageMinutes: 5,
    });

    const res = await ask(implicitOrdersToken, "what is my order status?");

    expect(res.statusCode).toBe(200);
    expect(res.json().order_id).toBe(active);
    expect(res.json().tools_used).toContain("getOrderStatus");
  });

  it("reports the rider's real location from redis", async () => {
    const orderId = await insertOrder({ status: "PICKED_UP", riderId, ageMinutes: 10 });
    await stores.redis.geoadd(RIDERS_GEO_KEY, 77.59, 12.97, riderId);
    await stores.redis.set(onlineKey(riderId), String(Date.now()), "EX", PRESENCE_TTL_SEC);
    await stores.redis.zadd(RIDERS_LAST_PING_KEY, Date.now(), riderId);

    const res = await ask(customerToken, "where is my rider?", orderId);

    expect(res.statusCode).toBe(200);
    expect(res.json().tools_used).toContain("getRiderLocation");
    expect(res.json().answer).toContain("12.9700");
    expect(res.json().answer).toContain("77.5900");
  });

  it("estimates an eta with the tracking model", async () => {
    const orderId = await insertOrder({
      status: "PICKED_UP",
      riderId,
      ageMinutes: 10,
      delivery: { lat: 12.99, lng: 77.6 },
    });
    await stores.redis.geoadd(RIDERS_GEO_KEY, 77.59, 12.97, riderId);

    const res = await ask(customerToken, "what is the eta?", orderId);

    expect(res.statusCode).toBe(200);
    expect(res.json().tools_used).toContain("getEta");
    expect(res.json().answer.toLowerCase()).toContain("minute");
  });

  it("requires authentication", async () => {
    const orderId = await insertOrder();
    const res = await ask(undefined, "where is my order?", orderId);
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("validates the order id", async () => {
    const res = await ask(customerToken, "where is my order?", "not-a-uuid");
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("returns 404 for an unknown order", async () => {
    const res = await ask(customerToken, "where is my order?", randomUUID());
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("keeps the template when a configured model tries to add a fact", async () => {
    const orderId = await insertOrder({ status: "READY", ageMinutes: 20 });
    // The template for this order has no numbers; the fake model adds one and
    // must be rejected by the guard, leaving the deterministic answer.
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content:
                "Your order is READY - it is ready at the restaurant, about 3 km away.",
            },
          },
        ],
      }),
    }));
    vi.stubEnv("LLM_API_KEY", "test-key");
    vi.stubEnv("LLM_PROVIDER", "test-provider");
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await ask(customerToken, "where is my order?", orderId);

      expect(res.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(res.json().answer).not.toContain("3 km");
      expect(res.json().answer).toBe("Your order is READY - it is ready at the restaurant.");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});

describe("guardRephrase", () => {
  const template =
    "Your order is READY - it is ready at the restaurant. " +
    "Your rider was last at 12.9700, 77.5900, seen just now.";

  it("rejects a rephrase that adds a number", () => {
    const candidate =
      "Your order is READY - it is ready at the restaurant. " +
      "Your rider was last at 12.9700, 77.5900, seen just now, about 3 km away.";
    expect(guardRephrase(template, candidate)).toBe(template);
  });

  it("rejects a rephrase that drops a number", () => {
    const candidate = "Your order is READY - it is ready at the restaurant.";
    expect(guardRephrase(template, candidate)).toBe(template);
  });

  it("rejects a rephrase that changes a status", () => {
    const candidate = template.replace("READY", "DELIVERED");
    expect(guardRephrase(template, candidate)).toBe(template);
  });

  it("rejects a rephrase that drops the reason sentence but keeps the evidence", () => {
    const delayTemplate =
      "Your payment is still pending, so the order can't move forward yet " +
      "(payment_status pending 6m0s after PLACED).";
    const candidate = "Your order is being processed (payment_status pending 6m0s after PLACED).";
    expect(guardRephrase(delayTemplate, candidate)).toBe(delayTemplate);
  });

  it("accepts a rephrase that only adds connective prose", () => {
    const delayTemplate =
      "Your payment is still pending, so the order can't move forward yet " +
      "(payment_status pending 6m0s after PLACED).";
    const candidate = `Here is what I found. ${delayTemplate}`;
    expect(guardRephrase(delayTemplate, candidate)).toBe(candidate);
  });
});
