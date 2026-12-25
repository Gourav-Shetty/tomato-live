import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import { acceptOffer } from "../../src/modules/riders/acceptService.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  indexRider,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Order timeline integration tests.
 *
 * Runs against its own database (`_timeline` suffix) and Redis database 1.
 * Every state change appends sequenced rows inside the same transaction; the
 * endpoint returns them newest first with a keyset cursor.
 */

const SUFFIX = "_timeline";
let stores: TestStores;
let app: FastifyInstance;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let deps: DispatchDeps;

let customerId: string;
let restaurantUserId: string;
let riderUserId: string;
let adminUserId: string;
let restaurantId: string;
let riderId: string;
let customerToken: string;
let restaurantToken: string;
let riderToken: string;
let adminToken: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@timeline.test`, "not-a-real-hash", role, `Timeline ${role}`],
  );
  return id;
}

async function createOrder(): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/orders",
    payload: { restaurant_id: restaurantId, items: [{ name: "Dosa", qty: 2, unit_price: 60 }] },
    headers: { authorization: `Bearer ${customerToken}` },
  });
  expect(res.statusCode).toBe(200);
  const id: string = res.json().id;
  await stores.db.query("UPDATE orders SET payment_status = 'paid' WHERE id = $1", [id]);
  return id;
}

async function setStatus(orderId: string, status: string, token: string): Promise<void> {
  const res = await app.inject({
    method: "POST",
    url: `/api/orders/${orderId}/status`,
    payload: { status },
    headers: { authorization: `Bearer ${token}` },
  });
  expect(res.statusCode).toBe(200);
}

async function getTimeline(
  orderId: string,
  query = "",
  token = customerToken,
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const res = await app.inject({
    method: "GET",
    url: `/api/orders/${orderId}/timeline${query}`,
    headers: { authorization: `Bearer ${token}` },
  });
  return { statusCode: res.statusCode, body: res.json() as Record<string, unknown> };
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "timeline-test-secret",
    }),
  );
  dispatchQueue = createDispatchQueue(testRedisUrl());
  offerTimeoutQueue = createOfferTimeoutQueue(testRedisUrl());
  deps = {
    db: stores.db,
    redis: stores.redis,
    dispatchQueue,
    offerTimeoutQueue,
    offerTimeoutMs: 30_000,
  };

  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  adminUserId = await insertUser("admin");

  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Timeline Test Kitchen", 12.97, 77.59],
  );
  riderId = (
    await stores.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;

  customerToken = signToken(app, customerId, "customer");
  restaurantToken = signToken(app, restaurantUserId, "restaurant");
  riderToken = signToken(app, riderUserId, "rider");
  adminToken = signToken(app, adminUserId, "admin");
});

beforeEach(async () => {
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await app?.close();
  await closeTestStores(stores);
});

describe("GET /api/orders/:id/timeline", () => {
  it("records the full lifecycle in order: placed, paid, accepted, ready, offer, accepted, assigned, picked up, delivered", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);

    await indexRider(stores.redis, riderId, 12.9701, 77.5901, true);
    expect(await dispatchOrder(deps, orderId)).toBe("offered");
    const offer = await stores.db.query<{ id: string }>(
      "SELECT id FROM offers WHERE order_id = $1 AND status = 'pending'",
      [orderId],
    );
    await acceptOffer({ db: stores.db, redis: stores.redis, offerTimeoutQueue }, riderId, offer.rows[0].id);
    await setStatus(orderId, "PICKED_UP", riderToken);
    await setStatus(orderId, "DELIVERED", riderToken);

    const { statusCode, body } = await getTimeline(orderId);
    expect(statusCode).toBe(200);
    expect(body.order_id).toBe(orderId);
    expect(body.next_cursor).toBeNull();
    const kinds = (body.events as Array<{ kind: string }>).map((event) => event.kind).reverse();
    expect(kinds).toEqual([
      "order_placed",
      "order_accepted",
      "order_ready",
      "dispatch_ring_searched",
      "surge_applied",
      "offer_created",
      "offer_accepted",
      "rider_assigned",
      "order_picked_up",
      "delivery_proof_recorded",
      "order_delivered",
    ]);
    const events = body.events as Array<Record<string, unknown>>;
    expect(events[0]).toMatchObject({ kind: "order_delivered", from: "PICKED_UP", to: "DELIVERED" });
    expect(events[0].at).toEqual(expect.any(String));
  });

  it("paginates with limit and next_cursor until the last page", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);
    await setStatus(orderId, "READY", restaurantToken);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = `?limit=2${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const { statusCode, body } = await getTimeline(orderId, query);
      expect(statusCode).toBe(200);
      const events = body.events as Array<{ kind: string }>;
      expect(events.length).toBeLessThanOrEqual(2);
      seen.push(...events.map((event) => event.kind));
      cursor = body.next_cursor as string | null;
      pages += 1;
      if (cursor !== null) expect(events.length).toBe(2);
    } while (cursor !== null && pages < 20);

    expect(pages).toBeGreaterThan(1);
    expect(seen).toEqual(["order_ready", "order_accepted", "order_placed"]);
  });

  it("orders events with the same created_at stably by sequence", async () => {
    const orderId = await createOrder();
    const ts = new Date("2026-12-26T10:00:00Z");
    await stores.db.query(
      `INSERT INTO order_timeline_events (order_id, sequence, kind, payload, created_at)
       VALUES ($1, 100, 'ai_tool_call', '{"tool":"a"}'::jsonb, $2),
              ($1, 101, 'ai_tool_call', '{"tool":"b"}'::jsonb, $2)`,
      [orderId, ts],
    );
    const { body } = await getTimeline(orderId, "?kinds=ai_tool_call");
    const events = body.events as Array<{ kind: string; tool: string }>;
    expect(events.map((event) => event.tool)).toEqual(["b", "a"]);
  });

  it("filters by kinds and rejects an unknown kind with 400 INVALID_QUERY", async () => {
    const orderId = await createOrder();
    await setStatus(orderId, "ACCEPTED", restaurantToken);

    const filtered = await getTimeline(orderId, "?kinds=order_accepted");
    expect(filtered.statusCode).toBe(200);
    expect((filtered.body.events as Array<{ kind: string }>).map((event) => event.kind)).toEqual([
      "order_accepted",
    ]);

    const bad = await getTimeline(orderId, "?kinds=not_a_kind");
    expect(bad.statusCode).toBe(400);
    expect((bad.body.error as { code: string }).code).toBe("INVALID_QUERY");
  });

  it("rejects a malformed cursor with 400, a stranger with 403 and an unknown order with 404", async () => {
    const orderId = await createOrder();
    const badCursor = await getTimeline(orderId, "?cursor=not-a-cursor");
    expect(badCursor.statusCode).toBe(400);
    expect((badCursor.body.error as { code: string }).code).toBe("INVALID_QUERY");

    const strangerId = await insertUser("customer");
    const strangerToken = signToken(app, strangerId, "customer");
    const forbidden = await getTimeline(orderId, "", strangerToken);
    expect(forbidden.statusCode).toBe(403);

    const missing = await getTimeline(randomUUID());
    expect(missing.statusCode).toBe(404);
  });

  it("rolls back the timeline row with the state change when a transition is illegal", async () => {
    const orderId = await createOrder();
    const before = await stores.db.query<{ count: string }>(
      "SELECT count(*) FROM order_timeline_events WHERE order_id = $1",
      [orderId],
    );
    const res = await app.inject({
      method: "POST",
      url: `/api/orders/${orderId}/status`,
      payload: { status: "DELIVERED" },
      headers: { authorization: `Bearer ${restaurantToken}` },
    });
    expect(res.statusCode).toBe(409);
    const after = await stores.db.query<{ count: string }>(
      "SELECT count(*) FROM order_timeline_events WHERE order_id = $1",
      [orderId],
    );
    expect(after.rows[0].count).toBe(before.rows[0].count);
  });
});
