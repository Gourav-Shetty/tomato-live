import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { runMigrations } from "../../src/db/migrate.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  MIGRATIONS_DIR,
  ensureDatabase,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
} from "../helpers/stores.js";
import {
  activeTrackingStreams,
  createFrameQueue,
  createSseWriter,
  formatSse,
  FRAME_QUEUE_CAPACITY,
  toTrackingEvent,
  type FrameSink,
} from "../../src/modules/tracking/sse.js";
import { publishOrderEvent } from "../../src/modules/tracking/pubsub.js";
import { publishLiveTracking } from "../../src/modules/riders/locationService.js";
import {
  BATCH_STOP_PENALTY_SEC,
  HANDOFF_BUFFER_SEC,
  haversineMeters,
} from "../../src/modules/tracking/eta.js";

/**
 * SSE tracking gateway tests.
 *
 * A real streaming test: the app listens on an ephemeral port, the client
 * reads frames from the response body, an event is published through Redis
 * pub/sub, and aborting the request must unsubscribe and clear the heartbeat.
 * Runs against its own database (`_track` suffix) like the other integration
 * suites.
 */
const TEST_DATABASE_URL = testDatabaseUrl("_track");

let app: FastifyInstance;
let setupPool: Pool;
let origin: string;

let customerId: string;
let otherCustomerId: string;
let restaurantUserId: string;
let restaurantId: string;

let customerToken: string;
let otherCustomerToken: string;

type SseFrame = { type: string; data: unknown };

/** Read SSE frames from a fetch body, carrying partial frames between reads. */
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
          // Keep-alives are not interesting to the assertions.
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
  await app.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@track.test`, "not-a-real-hash", role, `Track ${role}`],
  );
  return id;
}

/** Place an order through the API as the owner customer. */
async function createOrder(): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/orders",
    payload: {
      restaurant_id: restaurantId,
      items: [{ name: "Dosa", qty: 1, unit_price: 50 }],
    },
    headers: { authorization: `Bearer ${customerToken}` },
  });
  expect(res.statusCode).toBe(200);
  return (res.json() as { id: string }).id;
}

beforeAll(async () => {
  await ensureDatabase(TEST_DATABASE_URL);
  setupPool = new Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
  await setupPool.query("DROP SCHEMA IF EXISTS public CASCADE");
  await setupPool.query("CREATE SCHEMA public");
  await runMigrations(setupPool, MIGRATIONS_DIR);

  app = await buildApp(
    loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "track-test-secret",
    }),
  );
  await app.listen({ port: 0, host: "127.0.0.1" });
  const address = app.server.address();
  if (address === null || typeof address === "string") {
    throw new Error("expected the app to listen on a TCP address");
  }
  origin = `http://127.0.0.1:${address.port}`;
  await flushTestRedis(app.redis);

  customerId = await insertUser("customer");
  otherCustomerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");

  restaurantId = randomUUID();
  await app.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Track Test Restaurant", 12.97, 77.59],
  );

  customerToken = signToken(app, customerId, "customer");
  otherCustomerToken = signToken(app, otherCustomerId, "customer");
});

afterAll(async () => {
  if (app) {
    try {
      await flushTestRedis(app.redis);
    } catch {
      // Redis already gone; app.close still cleans up below.
    }
    await app.close();
  }
  await setupPool?.end();
});

describe("formatSse", () => {
  it("formats an sse frame", () => {
    expect(formatSse({ type: "status", data: { status: "READY" } })).toBe(
      'event: status\ndata: {"status":"READY"}\n\n',
    );
  });

  it("normalizes catalog envelopes and flat legacy payloads alike", () => {
    expect(toTrackingEvent({ type: "eta", data: { eta_seconds: 300 } })).toEqual({
      type: "eta",
      data: { eta_seconds: 300 },
    });
    expect(toTrackingEvent({ type: "offer_created", order_id: "o1", rider_id: "r1" })).toEqual({
      type: "offer_created",
      data: { order_id: "o1", rider_id: "r1" },
    });
    expect(toTrackingEvent({ not_an_event: true })).toBeNull();
  });
});

describe("bounded frame queue", () => {
  it("keeps one latest frame per coalescible type and never drops the snapshot", () => {
    const queue = createFrameQueue(4);
    queue.push("snapshot", "snap");
    for (let i = 0; i < 10; i++) {
      queue.push("status", `status-${i}`);
      queue.push("eta", `eta-${i}`);
      queue.push("rider_location", `location-${i}`);
      queue.push("ping", `ping-${i}`);
    }

    expect(queue.size()).toBeLessThanOrEqual(4);
    // The snapshot stays first even though it was pushed before the flood.
    expect(queue.shift()?.frame).toBe("snap");

    const remaining: Array<{ type: string; frame: string }> = [];
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) remaining.push(next);
    expect(remaining.filter((frame) => frame.type === "status")).toHaveLength(1);
    expect(remaining.find((frame) => frame.type === "status")?.frame).toBe("status-9");
  });

  it("bounds pending frames for a stalled client and delivers the latest status after the stall", async () => {
    const { sink, written, release } = createStalledSink();
    const writer = createSseWriter(sink);

    writer.send("snapshot", formatSse({ type: "snapshot", data: { order_id: "o1" } }));
    writer.start();
    for (let i = 0; i < 100; i++) {
      writer.send("status", formatSse({ type: "status", data: { seq: i } }));
      // Non-coalescible filler: without the cap these would all be retained.
      writer.send("offer_created", formatSse({ type: "offer_created", data: { seq: i } }));
      writer.send("ping", formatSse({ type: "ping", data: {} }));
    }

    // The first write is stuck on drain: everything else waits in the queue.
    expect(writer.pending()).toBeLessThanOrEqual(FRAME_QUEUE_CAPACITY);

    release();
    await writer.idle();

    expect(written[0]).toContain("event: snapshot");
    const statuses = written.filter((frame) => frame.startsWith("event: status"));
    expect(statuses.at(-1)).toContain('"seq":99');
    expect(writer.pending()).toBe(0);
    writer.close();
  });
});

/** A sink whose first write stalls until `release()`, like a client that stopped reading. */
function createStalledSink(): { sink: FrameSink; written: string[]; release: () => void } {
  const written: string[] = [];
  let stalled = true;
  let drain: (() => void) | null = null;

  const sink: FrameSink = {
    writableEnded: false,
    destroyed: false,
    write(chunk: string): boolean {
      written.push(chunk);
      return !stalled;
    },
    once(event, listener) {
      if (event === "drain") drain = listener;
    },
    off(event, listener) {
      if (event === "drain" && drain === listener) drain = null;
    },
  };

  return {
    sink,
    written,
    release() {
      stalled = false;
      const listener = drain;
      drain = null;
      listener?.();
    },
  };
}

describe("GET /api/orders/:id/track", () => {
  it("streams a snapshot and then published events", async () => {
    const orderId = await createOrder();
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const res = await fetch(`${origin}/api/orders/${orderId}/track`, {
        headers: { authorization: `Bearer ${customerToken}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      expect(res.headers.get("cache-control")).toBe("no-cache");

      reader = res.body!.getReader();
      const frames = createFrameReader(reader);

      const first = await frames.next();
      expect(first.type).toBe("snapshot");
      expect(first.data).toMatchObject({ order_id: orderId, status: "PLACED", rider: null });

      await publishOrderEvent(app.redis, orderId, {
        type: "status",
        data: { order_id: orderId, status: "ACCEPTED", at: new Date().toISOString() },
      });

      const second = await frames.next();
      expect(second.type).toBe("status");
      expect(second.data).toMatchObject({ order_id: orderId, status: "ACCEPTED" });
    } finally {
      // Abort and consume the resulting error so the body stream settles.
      const settled = reader?.read().catch(() => ({ done: true }));
      controller.abort();
      await settled;
      // Cleanup is only finished after unsubscribe and the subscriber quit.
      await vi.waitFor(() => expect(activeTrackingStreams()).toBe(0));
    }
  });

  it("includes the batch penalty in the snapshot eta, matching the live event", async () => {
    const orderId = await createOrder();
    const riderPoint = { lat: 12.98, lng: 77.6 };
    const customerPoint = { lat: 12.981, lng: 77.6 };
    const batchGroup = randomUUID();

    // A rider carrying two batched deliveries: this order, picked up, plus a
    // second active order in the same batch group.
    const riderUserId = await insertUser("rider");
    const riderId = (
      await app.db.query<{ id: string }>(
        "INSERT INTO riders (user_id, capacity, status) VALUES ($1, 2, 'available') RETURNING id",
        [riderUserId],
      )
    ).rows[0].id;
    await app.db.query(
      `UPDATE orders SET status = 'PICKED_UP', rider_id = $2,
                          delivery_lat = $3, delivery_lng = $4
        WHERE id = $1`,
      [orderId, riderId, customerPoint.lat, customerPoint.lng],
    );
    await app.db.query(
      `INSERT INTO deliveries (order_id, rider_id, status, batch_group_id)
       VALUES ($1, $2, 'assigned', $3)`,
      [orderId, riderId, batchGroup],
    );
    const secondOrderId = randomUUID();
    await app.db.query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, total_cents, rider_id)
       VALUES ($1, $2, $3, 'PICKED_UP', 1000, $4)`,
      [secondOrderId, customerId, restaurantId, riderId],
    );
    await app.db.query(
      `INSERT INTO deliveries (order_id, rider_id, status, batch_group_id)
       VALUES ($1, $2, 'assigned', $3)`,
      [secondOrderId, riderId, batchGroup],
    );
    await app.redis.geoadd("riders:geo", riderPoint.lng, riderPoint.lat, riderId);

    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const res = await fetch(`${origin}/api/orders/${orderId}/track`, {
        headers: { authorization: `Bearer ${customerToken}` },
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      reader = res.body!.getReader();
      const frames = createFrameReader(reader);

      // The snapshot opens the stream; its ETA must already count the second
      // stop, otherwise it would visibly jump when the first ping event lands.
      const snapshot = await frames.next();
      expect(snapshot.type).toBe("snapshot");
      const expected = Math.round(
        haversineMeters(riderPoint, customerPoint) / 5 +
          HANDOFF_BUFFER_SEC +
          BATCH_STOP_PENALTY_SEC,
      );
      expect((snapshot.data as { eta_seconds: number }).eta_seconds).toBe(expected);

      // The live event for the same rider must agree with the snapshot.
      await publishLiveTracking(
        { db: app.db, redis: app.redis },
        riderId,
        riderPoint,
        new Date(),
      );
      const location = await frames.next();
      expect(location.type).toBe("rider_location");
      const liveEta = await frames.next();
      expect(liveEta.type).toBe("eta");
      expect((liveEta.data as { eta_seconds: number }).eta_seconds).toBe(expected);
    } finally {
      const settled = reader?.read().catch(() => ({ done: true }));
      controller.abort();
      await settled;
    }
    await vi.waitFor(() => expect(activeTrackingStreams()).toBe(0));
  });

  it("accepts the token as a query parameter", async () => {
    const orderId = await createOrder();
    const controller = new AbortController();
    try {
      const res = await fetch(
        `${origin}/api/orders/${orderId}/track?token=${encodeURIComponent(customerToken)}`,
        { signal: controller.signal },
      );
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const frames = createFrameReader(reader);
      const first = await frames.next();
      expect(first.type).toBe("snapshot");
      expect(first.data).toMatchObject({ order_id: orderId });

      const settled = reader.read().catch(() => ({ done: true }));
      controller.abort();
      await settled;
    } finally {
      controller.abort();
    }
    await vi.waitFor(() => expect(activeTrackingStreams()).toBe(0));
  });

  it("rejects a customer who does not own the order", async () => {
    const orderId = await createOrder();
    const res = await fetch(`${origin}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${otherCustomerToken}` },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("FORBIDDEN");
  });

  it("requires authentication", async () => {
    const orderId = await createOrder();
    const res = await app.inject({ method: "GET", url: `/api/orders/${orderId}/track` });
    expect(res.statusCode).toBe(401);
  });
});
