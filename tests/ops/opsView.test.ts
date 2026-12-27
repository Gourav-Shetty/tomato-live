import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import { publishOutboxEvent } from "../../src/modules/outbox/outbox.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * /ops God-View tests: the static page and h3 bundle are served, the state
 * snapshot carries hexes/riders/orders/invariants, and the SSE stream forwards
 * the global ops:live-stream channel.
 */

const SUFFIX = "_opsview";
let stores: TestStores;
let app: FastifyInstance;
let origin: string;

let adminId: string;
let customerId: string;
let restaurantUserId: string;
let restaurantId: string;
let adminToken: string;
let customerToken: string;

type SseFrame = { type: string; data: unknown };

function createFrameReader(reader: ReadableStreamDefaultReader<Uint8Array>): {
  next: () => Promise<SseFrame>;
} {
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(): Promise<SseFrame> {
      for (;;) {
        const separator = buffer.indexOf("\n\n");
        if (separator >= 0) {
          const raw = buffer.slice(0, separator);
          buffer = buffer.slice(separator + 2);
          let type = "message";
          const data: string[] = [];
          for (const line of raw.split("\n")) {
            if (line.startsWith("event:")) type = line.slice("event:".length).trim();
            else if (line.startsWith("data:")) data.push(line.slice("data:".length).trimStart());
          }
          if (type === "ping") continue;
          return { type, data: data.length > 0 ? (JSON.parse(data.join("\n")) as unknown) : null };
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE stream ended before a complete frame");
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
  };
}

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', $3, $4)",
    [id, `${role}-${id}@opsview.test`, role, `OpsView ${role}`],
  );
  return id;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "opsview-test-secret",
    }),
  );
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP address");
  origin = `http://127.0.0.1:${address.port}`;

  adminId = await insertUser("admin");
  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'OpsView Kitchen', 12.9716, 77.5946)",
    [restaurantId, restaurantUserId],
  );
  await stores.db.query(
    "INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents) VALUES ($1, $2, $3, 'READY', 'paid', 12000)",
    [randomUUID(), customerId, restaurantId],
  );
  adminToken = signToken(app, adminId, "admin");
  customerToken = signToken(app, customerId, "customer");
});

beforeEach(async () => {
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await app?.close();
  await closeTestStores(stores);
});

describe("/ops God-View", () => {
  it("serves the dashboard page and the h3-js browser bundle", async () => {
    const page = await app.inject({ method: "GET", url: "/ops" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain("Tomato Live");
    expect(page.body).toContain("/api/ops/state");

    const bundle = await app.inject({ method: "GET", url: "/ops/h3.js" });
    expect(bundle.statusCode).toBe(200);
    expect(bundle.headers["content-type"]).toContain("javascript");
    expect(bundle.body.length).toBeGreaterThan(10_000);
  });

  it("returns the state snapshot with H3 hexes, orders and live invariants", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/ops/state",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.hexes).toHaveLength(19);
    expect(body.hexes[0]).toMatchObject({
      cell: expect.any(String),
      boundary: expect.any(Array),
      demand: expect.any(Number),
      supply: expect.any(Number),
      surge: expect.any(Number),
    });
    expect(body.orders.length).toBeGreaterThanOrEqual(1);
    expect(body.invariants).toMatchObject({ double_assignments: 0, capacity_violations: 0, ok: true });
    expect(body.sim).toMatchObject({ running: false });
  });

  it("does not count a cancelled-then-redispatched delivery as a double assignment", async () => {
    const riderUserId = await insertUser("rider");
    const riderId = randomUUID();
    await stores.db.query("INSERT INTO riders (id, user_id, capacity) VALUES ($1, $2, 2)", [riderId, riderUserId]);
    const orderId = randomUUID();
    await stores.db.query(
      "INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents) VALUES ($1, $2, $3, 'READY', 'paid', 15000)",
      [orderId, customerId, restaurantId],
    );
    // The audit trail keeps the released delivery next to the one that succeeded.
    await stores.db.query(
      "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'cancelled'), ($1, $2, 'delivered')",
      [orderId, riderId],
    );

    const res = await app.inject({
      method: "GET",
      url: "/api/ops/state",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().invariants).toMatchObject({ double_assignments: 0, ok: true });
  });

  it("refuses non-admins on state and stream", async () => {
    const state = await app.inject({
      method: "GET",
      url: "/api/ops/state",
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(state.statusCode).toBe(403);
    const stream = await app.inject({
      method: "GET",
      url: `/api/ops/stream?token=${customerToken}`,
    });
    expect(stream.statusCode).toBe(403);
  });

  it("streams outbox events on /api/ops/stream", async () => {
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const res = await fetch(`${origin}/api/ops/stream?token=${encodeURIComponent(adminToken)}`, {
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      reader = res.body!.getReader();
      const frames = createFrameReader(reader);
      const hello = await frames.next();
      expect(hello.type).toBe("hello");

      await publishOutboxEvent(stores.redis, "order.status", {
        order_id: randomUUID(),
        status: "READY",
        at: new Date().toISOString(),
      });
      const event = await frames.next();
      expect(event.type).toBe("order.status");
      expect(event.data).toMatchObject({ data: { status: "READY" } });
    } finally {
      controller.abort();
      await reader?.cancel().catch(() => undefined);
    }
  });
});
