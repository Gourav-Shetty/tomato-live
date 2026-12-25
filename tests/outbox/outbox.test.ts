import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  type TestStores,
} from "../helpers/stores.js";
import {
  drainOutboxOnce,
  OUTBOX_LOCK_NAME,
  publishOutboxEvent,
  stageEvent,
  type OutboxPublisher,
} from "../../src/modules/outbox/outbox.js";
import { OPS_LIVE_CHANNEL } from "../../src/modules/tracking/pubsub.js";

/**
 * Transactional outbox tests: staging is transactional, the relay publishes in
 * id order, a failed publish stops the batch and is retried, and the advisory
 * lock keeps a second relay out.
 */

const SUFFIX = "_outbox";
let stores: TestStores;

async function insertOrder(): Promise<string> {
  const customer = randomUUID();
  const owner = randomUUID();
  const restaurant = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', 'customer', 'C')",
    [customer, `c-${customer}@outbox.test`],
  );
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', 'restaurant', 'R')",
    [owner, `r-${owner}@outbox.test`],
  );
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Outbox Kitchen', 12.97, 77.59)",
    [restaurant, owner],
  );
  const order = randomUUID();
  await stores.db.query(
    "INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents) VALUES ($1, $2, $3, 'READY', 'paid', 1000)",
    [order, customer, restaurant],
  );
  return order;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
});

beforeEach(async () => {
  await stores.db.query("DELETE FROM outbox_events");
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await closeTestStores(stores);
});

describe("stageEvent", () => {
  it("commits with the caller's transaction and rolls back with it", async () => {
    const orderId = await insertOrder();
    const client = await stores.db.connect();
    try {
      await client.query("BEGIN");
      await stageEvent(client, "order.status", `${orderId}:order.status:ACCEPTED`, {
        order_id: orderId,
        status: "ACCEPTED",
      });
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect((await stores.db.query("SELECT 1 FROM outbox_events")).rowCount).toBe(0);

    const client2 = await stores.db.connect();
    try {
      await client2.query("BEGIN");
      await stageEvent(client2, "order.status", `${orderId}:order.status:ACCEPTED`, {
        order_id: orderId,
        status: "ACCEPTED",
      });
      await client2.query("COMMIT");
    } finally {
      client2.release();
    }
    expect((await stores.db.query("SELECT 1 FROM outbox_events")).rowCount).toBe(1);
  });

  it("is idempotent on a duplicate event_id", async () => {
    const orderId = await insertOrder();
    const client = await stores.db.connect();
    try {
      await client.query("BEGIN");
      await stageEvent(client, "order.status", `${orderId}:order.status:ACCEPTED`, { order_id: orderId });
      await stageEvent(client, "order.status", `${orderId}:order.status:ACCEPTED`, { order_id: orderId });
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect((await stores.db.query("SELECT 1 FROM outbox_events")).rowCount).toBe(1);
  });
});

describe("drainOutboxOnce", () => {
  async function stage(topic: string, eventId: string, payload: Record<string, unknown>): Promise<void> {
    const client = await stores.db.connect();
    try {
      await client.query("BEGIN");
      await stageEvent(client, topic, eventId, payload);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  }

  it("publishes in id order and marks rows published", async () => {
    const orderId = await insertOrder();
    await stage("order.status", `${orderId}:a`, { order_id: orderId, status: "ACCEPTED" });
    await stage("order.status", `${orderId}:b`, { order_id: orderId, status: "READY" });

    const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const publish: OutboxPublisher = async (topic, payload) => {
      published.push({ topic, payload });
    };
    expect(await drainOutboxOnce({ db: stores.db, publish })).toBe(2);
    expect(published.map((event) => event.payload.status)).toEqual(["ACCEPTED", "READY"]);

    const rows = await stores.db.query<{ published_at: Date | null }>(
      "SELECT published_at FROM outbox_events ORDER BY id",
    );
    expect(rows.rows.every((row) => row.published_at !== null)).toBe(true);
    expect(await drainOutboxOnce({ db: stores.db, publish })).toBe(0);
  });

  it("stops at the first failure, records attempts/last_error, and retries from that row", async () => {
    const orderId = await insertOrder();
    await stage("order.status", `${orderId}:a`, { order_id: orderId, status: "ACCEPTED" });
    await stage("order.status", `${orderId}:b`, { order_id: orderId, status: "READY" });
    await stage("order.status", `${orderId}:c`, { order_id: orderId, status: "PICKED_UP" });

    let calls = 0;
    const failing: OutboxPublisher = async () => {
      calls += 1;
      if (calls === 2) throw new Error("redis down");
    };
    expect(await drainOutboxOnce({ db: stores.db, publish: failing })).toBe(1);

    const rows = await stores.db.query<{ event_id: string; published_at: Date | null; attempts: number; last_error: string | null }>(
      "SELECT event_id, published_at, attempts, last_error FROM outbox_events ORDER BY id",
    );
    expect(rows.rows[0].published_at).not.toBeNull();
    expect(rows.rows[1].published_at).toBeNull();
    expect(rows.rows[1].attempts).toBe(1);
    expect(rows.rows[1].last_error).toBe("redis down");
    expect(rows.rows[2].published_at).toBeNull();
    expect(rows.rows[2].attempts).toBe(0);

    // Next drain publishes from the failed row, in order, without overtaking.
    const order: string[] = [];
    const ok: OutboxPublisher = async (_topic, payload) => {
      order.push(String(payload.status));
    };
    expect(await drainOutboxOnce({ db: stores.db, publish: ok })).toBe(2);
    expect(order).toEqual(["READY", "PICKED_UP"]);
  });

  it("does nothing while another relay holds the advisory lock", async () => {
    const orderId = await insertOrder();
    await stage("order.status", `${orderId}:a`, { order_id: orderId, status: "ACCEPTED" });

    const holder = await stores.db.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtext($1))", [OUTBOX_LOCK_NAME]);
      const published: string[] = [];
      expect(
        await drainOutboxOnce({ db: stores.db, publish: async (topic) => void published.push(topic) }),
      ).toBe(0);
      expect(published).toHaveLength(0);
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }

    expect(await drainOutboxOnce({ db: stores.db, publish: async () => undefined })).toBe(1);
  });
});

describe("publishOutboxEvent", () => {
  it("publishes the catalog shapes to order/rider channels and a uniform envelope to ops:live-stream", async () => {
    const subscriber = stores.redis.duplicate();
    const messages: Array<{ channel: string; payload: Record<string, unknown> }> = [];
    subscriber.on("message", (channel: string, raw: string) => {
      messages.push({ channel, payload: JSON.parse(raw) as Record<string, unknown> });
    });
    const orderId = randomUUID();
    const riderId = randomUUID();
    await subscriber.subscribe(`order:${orderId}`, `rider:${riderId}`, OPS_LIVE_CHANNEL);
    try {
      await publishOutboxEvent(stores.redis, "order.status", {
        order_id: orderId,
        status: "READY",
        at: "2026-12-26T10:00:00.000Z",
      });
      await publishOutboxEvent(stores.redis, "offer.created", {
        order_id: orderId,
        offer_id: "offer-1",
        rider_id: riderId,
        expires_at: "2026-12-26T10:00:30.000Z",
      });
      // Pub/sub delivery to the subscriber is asynchronous: wait for all five.
      await vi.waitFor(() => expect(messages).toHaveLength(5));

      const byChannel = (channel: string) =>
        messages.filter((message) => message.channel === channel).map((message) => message.payload);
      expect(byChannel(`order:${orderId}`)).toEqual([
        { type: "status", data: { order_id: orderId, status: "READY", at: "2026-12-26T10:00:00.000Z" } },
        {
          type: "offer_created",
          order_id: orderId,
          offer_id: "offer-1",
          rider_id: riderId,
          expires_at: "2026-12-26T10:00:30.000Z",
        },
      ]);
      expect(byChannel(`rider:${riderId}`)).toHaveLength(1);
      expect(byChannel(`rider:${riderId}`)[0]).toMatchObject({ type: "offer_created", offer_id: "offer-1" });
      const ops = byChannel(OPS_LIVE_CHANNEL);
      expect(ops.map((message) => message.type)).toEqual(["order.status", "offer.created"]);
      expect(ops[0]).toMatchObject({ type: "order.status", data: { order_id: orderId, status: "READY" } });
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });
});
