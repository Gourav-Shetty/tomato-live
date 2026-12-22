import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import { amountMatches } from "../../src/modules/payments/service.js";
import { orderChannel } from "../../src/modules/tracking/pubsub.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Payment webhook processing and payment gating.
 *
 * Runs against its own database (`_process` suffix) and Redis database 1.
 * Covers the full webhook pipeline (verify -> parse -> idempotent effect) and
 * the two gates it feeds: PLACED -> ACCEPTED and dispatch.
 */

const SECRET = "whsec_aiopen_r2_test";
const ORDER_TOTAL_CENTS = 12_000;

let app: FastifyInstance;
let stores: TestStores;
let customerId: string;
let restaurantUserId: string;
let restaurantId: string;
let restaurantToken: string;

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@process.test`, "not-a-real-hash", role, `Process ${role}`],
  );
  return id;
}

/** An order in PLACED, unpaid, for the seeded restaurant. */
async function createOrder(totalCents = ORDER_TOTAL_CENTS): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO orders (id, customer_id, restaurant_id, total_cents) VALUES ($1, $2, $3, $4)",
    [id, customerId, restaurantId, totalCents],
  );
  return id;
}

function webhookBody(
  orderId: string,
  eventId = "evt_1",
  amount: number | string = ORDER_TOTAL_CENTS,
  type = "payment.succeeded",
): Buffer {
  return Buffer.from(JSON.stringify({ id: eventId, type, data: { order_id: orderId, amount } }));
}

/** The provider's header format: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. */
function sign(raw: Buffer, timestamp = nowSec(), secret = SECRET): string {
  const hmac = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");
  return `t=${timestamp},v1=${hmac}`;
}

/** Flip one hex character of the signature so the MAC no longer matches. */
function forge(header: string): string {
  const [tPart, v1Part] = header.split(",");
  const hex = v1Part.slice("v1=".length);
  const flipped = (hex[0] === "a" ? "b" : "a") + hex.slice(1);
  return `${tPart},v1=${flipped}`;
}

async function postSigned(
  raw: Buffer,
  opts: { tamper?: boolean; timestamp?: number } = {},
): Promise<Awaited<ReturnType<FastifyInstance["inject"]>>> {
  const header = opts.tamper ? forge(sign(raw)) : sign(raw, opts.timestamp);
  return app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: { "content-type": "application/json", "x-signature": header },
    payload: raw,
  });
}

async function getOrderRow(
  orderId: string,
): Promise<{ status: string; payment_status: string }> {
  const res = await stores.db.query<{ status: string; payment_status: string }>(
    "SELECT status, payment_status FROM orders WHERE id = $1",
    [orderId],
  );
  return res.rows[0];
}

async function countPayments(orderId: string): Promise<number> {
  const res = await stores.db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM payments WHERE order_id = $1",
    [orderId],
  );
  return res.rows[0].n;
}

async function countWebhookEvents(eventId: string): Promise<number> {
  const res = await stores.db.query<{ n: number }>(
    "SELECT count(*)::int AS n FROM webhook_events WHERE provider_event_id = $1",
    [eventId],
  );
  return res.rows[0].n;
}

function setStatus(
  orderId: string,
  status: string,
  token: string,
): ReturnType<FastifyInstance["inject"]> {
  return app.inject({
    method: "POST",
    url: `/api/orders/${orderId}/status`,
    payload: { status },
    headers: { authorization: `Bearer ${token}` },
  });
}

/** Real Postgres/Redis, stub queues: the unpaid path never touches a queue. */
function dispatchDeps(): DispatchDeps {
  return {
    db: stores.db,
    redis: stores.redis,
    dispatchQueue: { add: async () => undefined } as unknown as Queue,
    offerTimeoutQueue: { add: async () => undefined } as unknown as Queue,
    offerTimeoutMs: 30_000,
  };
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: "_process", poolMax: 10 });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl("_process"),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "process-test-secret",
      WEBHOOK_SECRET: SECRET,
    }),
  );

  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Process Test Restaurant", 12.97, 77.59],
  );
  restaurantToken = signToken(app, restaurantUserId, "restaurant");
});

beforeEach(async () => {
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await app?.close();
  await closeTestStores(stores);
});

describe("amountMatches", () => {
  const order = { total_cents: 12_000 };

  it("accepts paise, rupees and any value that rounds to the total in paise", () => {
    expect(amountMatches(order, 12_000)).toBe(true);
    expect(amountMatches(order, 120)).toBe(true);
    expect(amountMatches(order, 120.001)).toBe(true);
  });

  it("rejects anything that matches no interpretation", () => {
    expect(amountMatches(order, 119.99)).toBe(false);
    expect(amountMatches(order, 12_001)).toBe(false);
    expect(amountMatches(order, Number.NaN)).toBe(false);
  });
});

describe("POST /api/payments/webhook processing", () => {
  it("marks the order paid once", async () => {
    const order = await createOrder();
    const res = await postSigned(webhookBody(order, "evt_1"));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true });
    expect((await getOrderRow(order)).payment_status).toBe("paid");
    expect(await countPayments(order)).toBe(1);
  });

  it("is idempotent on replay", async () => {
    const order = await createOrder();
    await postSigned(webhookBody(order, "evt_replay"));

    const res = await postSigned(webhookBody(order, "evt_replay"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, duplicate: true });
    expect(await countPayments(order)).toBe(1);
  });

  it("rejects a forged webhook without changing state", async () => {
    const order = await createOrder();
    const res = await postSigned(webhookBody(order, "evt_2"), { tamper: true });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("INVALID_SIGNATURE");
    expect((await getOrderRow(order)).payment_status).toBe("pending");
    expect(await countPayments(order)).toBe(0);
  });

  it("rejects a replayed stale timestamp", async () => {
    const order = await createOrder();
    const res = await postSigned(webhookBody(order, "evt_stale"), {
      timestamp: nowSec() - 600,
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("STALE_TIMESTAMP");
    expect((await getOrderRow(order)).payment_status).toBe("pending");
    expect(await countPayments(order)).toBe(0);
  });

  it("rejects an amount that matches no unit interpretation", async () => {
    const order = await createOrder();
    const res = await postSigned(webhookBody(order, "evt_bad_amount", 999));

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("CONFLICT");
    expect((await getOrderRow(order)).payment_status).toBe("pending");
    expect(await countPayments(order)).toBe(0);
    // The event row rolls back with the failed transaction, so a corrected
    // retry with the same provider event id can still succeed.
    expect(await countWebhookEvents("evt_bad_amount")).toBe(0);
  });

  it("accepts a numeric string amount", async () => {
    const order = await createOrder();
    const res = await postSigned(
      webhookBody(order, "evt_amount_string", String(ORDER_TOTAL_CENTS)),
    );

    expect(res.statusCode).toBe(200);
    expect((await getOrderRow(order)).payment_status).toBe("paid");
    expect(await countPayments(order)).toBe(1);
  });

  it("rejects a non-numeric amount", async () => {
    const order = await createOrder();
    const res = await postSigned(webhookBody(order, "evt_amount_bad", "not-a-number"));

    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect((await getOrderRow(order)).payment_status).toBe("pending");
    expect(await countPayments(order)).toBe(0);
  });

  it("accepts the rupee form of the order total", async () => {
    const order = await createOrder();
    const res = await postSigned(webhookBody(order, "evt_rupees", ORDER_TOTAL_CENTS / 100));

    expect(res.statusCode).toBe(200);
    expect((await getOrderRow(order)).payment_status).toBe("paid");
    expect(await countPayments(order)).toBe(1);
  });

  it("returns 404 for an unknown order", async () => {
    const res = await postSigned(webhookBody(randomUUID(), "evt_unknown"));

    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("ignores event types other than payment.succeeded", async () => {
    const order = await createOrder();
    const res = await postSigned(
      webhookBody(order, "evt_failed", ORDER_TOTAL_CENTS, "payment.failed"),
    );

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ignored: true });
    expect((await getOrderRow(order)).payment_status).toBe("pending");
    expect(await countPayments(order)).toBe(0);
  });

  it("publishes order_paid after the payment commits", async () => {
    const order = await createOrder();
    const subscriber = stores.redis.duplicate();
    const messages: string[] = [];
    subscriber.on("message", (_channel: string, message: string) => messages.push(message));
    await subscriber.subscribe(orderChannel(order));
    try {
      await postSigned(webhookBody(order, "evt_publish"));
      await vi.waitFor(() => expect(messages).toHaveLength(1));
      expect(JSON.parse(messages[0])).toMatchObject({
        type: "order_paid",
        data: { order_id: order },
      });
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });

  it("applies parallel replays once", async () => {
    const order = await createOrder();
    const raw = webhookBody(order, "evt_parallel");

    const responses = await Promise.all([postSigned(raw), postSigned(raw), postSigned(raw)]);

    expect(responses.map((res) => res.statusCode)).toEqual([200, 200, 200]);
    expect(responses.filter((res) => res.json().duplicate === true).length).toBe(2);
    expect(await countPayments(order)).toBe(1);
    expect((await getOrderRow(order)).payment_status).toBe("paid");
  });
});

describe("payment gating", () => {
  it("blocks acceptance until paid", async () => {
    const order = await createOrder();
    const res = await setStatus(order, "ACCEPTED", restaurantToken);

    expect(res.statusCode).toBe(402);
    expect(res.json().error.code).toBe("PAYMENT_REQUIRED");
    expect((await getOrderRow(order)).status).toBe("PLACED");
  });

  it("allows acceptance once paid", async () => {
    const order = await createOrder();
    expect((await postSigned(webhookBody(order, "evt_accept"))).statusCode).toBe(200);

    const res = await setStatus(order, "ACCEPTED", restaurantToken);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("ACCEPTED");
  });

  it("blocks dispatch until paid", async () => {
    const order = await createOrder();
    await stores.db.query("UPDATE orders SET status = 'READY' WHERE id = $1", [order]);

    expect(await dispatchOrder(dispatchDeps(), order)).toBe("skipped");

    expect((await postSigned(webhookBody(order, "evt_dispatch"))).statusCode).toBe(200);
    // No rider exists in this suite, so a paid order reaches the rider search
    // instead of being skipped at the payment gate.
    expect(await dispatchOrder(dispatchDeps(), order)).toBe("no_rider");
  });
});
