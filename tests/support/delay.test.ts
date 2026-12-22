import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import type { OrderRow } from "../../src/modules/orders/serializer.js";
import { sweepOfflineRiders } from "../../src/modules/riders/offlineSweeper.js";
import { RIDERS_GEO_KEY, RIDERS_LAST_PING_KEY } from "../../src/modules/riders/presence.js";
import {
  classifyDelay,
  DELAY_THRESHOLDS,
  type ClassifyDelayInput,
  type DelayOrder,
  type DelayReason,
  type OrderEvent,
} from "../../src/modules/support/delayClassifier.js";
import {
  closeTestStores,
  createTestStores,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Delay classification tests.
 *
 * The classifier section is pure: one fixture per reason plus a healthy order,
 * all relative to a frozen `now`. The route section runs against its own
 * database (`_delay` suffix) and Redis database 1 to check the admin-only
 * wiring of `POST /api/ops/classify-delay`.
 */

const ORDER_ID = "00000000-0000-4000-8000-000000000001";
const RIDER_ID = "00000000-0000-4000-8000-000000000004";
const now = new Date("2026-12-22T12:00:00Z");
const MINUTE = 60_000;

function minutesAgo(minutes: number): Date {
  return new Date(now.getTime() - minutes * MINUTE);
}

function order(overrides: Partial<DelayOrder> = {}): DelayOrder {
  const base: OrderRow = {
    id: ORDER_ID,
    customer_id: "00000000-0000-4000-8000-000000000002",
    restaurant_id: "00000000-0000-4000-8000-000000000003",
    status: "PLACED",
    total_cents: 12_000,
    delivery_lat: 12.99,
    delivery_lng: 77.6,
    rider_id: null,
    created_at: minutesAgo(2),
  };
  return { ...base, payment_status: "paid", ...overrides };
}

function event(
  to: string,
  atMinutesAgo: number,
  from: string | null = null,
): OrderEvent {
  return {
    id: randomUUID(),
    order_id: ORDER_ID,
    from_status: from,
    to_status: to,
    actor_id: null,
    created_at: minutesAgo(atMinutesAgo),
  };
}

type DelayCase = {
  name: string;
  input: ClassifyDelayInput;
  reason: DelayReason;
  confidence: number;
  evidenceIncludes?: string[];
};

const cases: DelayCase[] = [
  {
    name: "unpaid 6 minutes after placement",
    input: {
      order: order({ status: "PLACED", payment_status: "pending", created_at: minutesAgo(6) }),
      events: [event("PLACED", 6)],
      now,
    },
    reason: "PAYMENT_PENDING",
    confidence: 0.9,
    evidenceIncludes: ["payment_status pending", "6m0s"],
  },
  {
    name: "READY 9m12s with no accepted offer",
    input: {
      order: order({ status: "READY", rider_id: null, created_at: minutesAgo(20) }),
      events: [event("PLACED", 20), event("ACCEPTED", 15, "PLACED"), event("READY", 9.2, "ACCEPTED")],
      now,
    },
    reason: "NO_RIDER_AVAILABLE",
    confidence: 0.8,
    evidenceIncludes: ["READY for 9m12s with 0 accepted offers"],
  },
  {
    name: "ACCEPTED to READY took 30 minutes",
    input: {
      order: order({ status: "READY", rider_id: RIDER_ID, created_at: minutesAgo(40) }),
      events: [event("PLACED", 40), event("ACCEPTED", 35, "PLACED"), event("READY", 5, "ACCEPTED")],
      now,
    },
    reason: "RESTAURANT_PREP_SLOW",
    confidence: 0.75,
    evidenceIncludes: ["ACCEPTED to READY took 30m0s"],
  },
  {
    name: "picked up with a rider silent for 3 minutes",
    input: {
      order: order({ status: "PICKED_UP", rider_id: RIDER_ID, created_at: minutesAgo(45) }),
      events: [
        event("PLACED", 45),
        event("ACCEPTED", 40, "PLACED"),
        event("READY", 35, "ACCEPTED"),
        event("PICKED_UP", 10, "READY"),
      ],
      riderLastSeen: minutesAgo(3),
      now,
    },
    reason: "RIDER_DELAYED",
    confidence: 0.7,
    evidenceIncludes: ["rider silent for 3m0s"],
  },
  {
    name: "picked up 40 minutes ago with an active rider",
    input: {
      order: order({ status: "PICKED_UP", rider_id: RIDER_ID, created_at: minutesAgo(50) }),
      events: [
        event("PLACED", 50),
        event("ACCEPTED", 48, "PLACED"),
        event("READY", 45, "ACCEPTED"),
        event("PICKED_UP", 40, "READY"),
      ],
      riderLastSeen: new Date(now.getTime() - 5_000),
      now,
    },
    reason: "TRAFFIC",
    confidence: 0.35,
    evidenceIncludes: ["PICKED_UP for 40m0s", "rider seen 5s ago"],
  },
  {
    name: "healthy order 2 minutes after placement",
    input: {
      order: order({ status: "PLACED", created_at: minutesAgo(2) }),
      events: [event("PLACED", 2)],
      now,
    },
    reason: "UNKNOWN",
    confidence: 0,
    evidenceIncludes: ["no delay rule matched"],
  },
];

describe("classifyDelay", () => {
  it.each(cases)("$name -> $reason", ({ input, reason, confidence, evidenceIncludes }) => {
    const result = classifyDelay(input);
    expect(result.reason).toBe(reason);
    expect(result.confidence).toBe(confidence);
    for (const fragment of evidenceIncludes ?? []) {
      expect(result.evidence.join(" | ")).toContain(fragment);
    }
  });

  it("does not raise PAYMENT_PENDING before the grace period", () => {
    const result = classifyDelay({
      order: order({ status: "PLACED", payment_status: "pending", created_at: minutesAgo(4) }),
      events: [event("PLACED", 4)],
      now,
    });
    expect(result.reason).toBe("UNKNOWN");
  });

  it("keeps PAYMENT_PENDING ahead of every other rule", () => {
    const result = classifyDelay({
      order: order({
        status: "READY",
        payment_status: "failed",
        rider_id: null,
        created_at: minutesAgo(30),
      }),
      events: [event("PLACED", 30), event("ACCEPTED", 20, "PLACED"), event("READY", 15, "ACCEPTED")],
      now,
    });
    expect(result.reason).toBe("PAYMENT_PENDING");
  });

  it("treats a delivered order as healthy even when payment is not paid", () => {
    const result = classifyDelay({
      order: order({ status: "DELIVERED", payment_status: "pending", created_at: minutesAgo(60) }),
      events: [
        event("PLACED", 60),
        event("ACCEPTED", 55, "PLACED"),
        event("READY", 50, "ACCEPTED"),
        event("PICKED_UP", 40, "READY"),
        event("DELIVERED", 10, "PICKED_UP"),
      ],
      now,
    });
    expect(result.reason).toBe("UNKNOWN");
    expect(result.confidence).toBe(0);
  });

  it("does not report slow prep on a delivered order", () => {
    const result = classifyDelay({
      order: order({ status: "DELIVERED", created_at: minutesAgo(90) }),
      events: [
        event("PLACED", 90),
        event("ACCEPTED", 80, "PLACED"),
        event("READY", 40, "ACCEPTED"),
        event("PICKED_UP", 30, "READY"),
        event("DELIVERED", 10, "PICKED_UP"),
      ],
      now,
    });
    expect(result.reason).toBe("UNKNOWN");
    expect(result.confidence).toBe(0);
  });

  it("treats an assigned rider with no presence as delayed", () => {
    const result = classifyDelay({
      order: order({ status: "PICKED_UP", rider_id: RIDER_ID, created_at: minutesAgo(45) }),
      events: [
        event("PLACED", 45),
        event("ACCEPTED", 40, "PLACED"),
        event("READY", 35, "ACCEPTED"),
        event("PICKED_UP", 10, "READY"),
      ],
      riderOnline: false,
      now,
    });
    expect(result.reason).toBe("RIDER_DELAYED");
    expect(result.evidence.join(" | ")).toContain("rider offline");
  });

  it("exposes the thresholds it classifies against", () => {
    expect(DELAY_THRESHOLDS).toMatchObject({
      paymentGraceMs: 5 * MINUTE,
      noRiderMs: 8 * MINUTE,
      prepSlowMs: 25 * MINUTE,
      riderSilentMs: 60_000,
      trafficMs: 30 * MINUTE,
    });
  });
});

// ---------------------------------------------------------------------------
// Route wiring: POST /api/ops/classify-delay (admin only)
// ---------------------------------------------------------------------------

let app: FastifyInstance;
let stores: TestStores;
let adminToken: string;
let customerToken: string;
let customerId: string;
let restaurantId: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, $3, $4, $5)",
    [id, `${role}-${id}@delay.test`, "not-a-real-hash", role, `Delay ${role}`],
  );
  return id;
}

/** Insert an order directly, with an optional pending payment and age. */
async function insertOrder(
  overrides: { status?: string; paymentStatus?: string; ageMinutes?: number; riderId?: string | null } = {},
): Promise<string> {
  const id = randomUUID();
  const createdAt = new Date(Date.now() - (overrides.ageMinutes ?? 1) * MINUTE);
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      customerId,
      restaurantId,
      overrides.status ?? "PLACED",
      overrides.paymentStatus ?? "paid",
      12_000,
      overrides.riderId ?? null,
      createdAt,
    ],
  );
  await stores.db.query(
    "INSERT INTO order_events (order_id, from_status, to_status, created_at) VALUES ($1, NULL, 'PLACED', $2)",
    [id, createdAt],
  );
  return id;
}

function classify(token: string | undefined, payload: unknown) {
  return app.inject({
    method: "POST",
    url: "/api/ops/classify-delay",
    payload: payload as Record<string, unknown>,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: "_delay" });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl("_delay"),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "delay-test-secret",
    }),
  );

  const adminId = await insertUser("admin");
  customerId = await insertUser("customer");
  const restaurantUserId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, $3, $4, $5)",
    [restaurantId, restaurantUserId, "Delay Test Restaurant", 12.97, 77.59],
  );

  adminToken = signToken(app, adminId, "admin");
  customerToken = signToken(app, customerId, "customer");
});

afterAll(async () => {
  await app?.close();
  await closeTestStores(stores);
});

describe("POST /api/ops/classify-delay", () => {
  it("classifies an order for an admin", async () => {
    const orderId = await insertOrder({ paymentStatus: "pending", ageMinutes: 6 });

    const res = await classify(adminToken, { order_id: orderId });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      reason: "PAYMENT_PENDING",
      confidence: 0.9,
    });
    expect(res.json().evidence.join(" | ")).toContain("payment_status pending");
  });

  it("classifies a picked-up order whose silent rider was swept offline", async () => {
    const riderId = randomUUID();
    const riderUserId = await insertUser("rider");
    await stores.db.query(
      "INSERT INTO riders (id, user_id, status) VALUES ($1, $2, 'busy')",
      [riderId, riderUserId],
    );
    const orderId = await insertOrder({
      status: "PICKED_UP",
      riderId,
      ageMinutes: 45,
    });
    await stores.db.query(
      "INSERT INTO order_events (order_id, from_status, to_status, created_at) VALUES ($1, 'READY', 'PICKED_UP', $2)",
      [orderId, new Date(Date.now() - 10 * MINUTE)],
    );
    // The rider pinged 3 minutes ago: its presence key has long expired, so
    // the offline sweeper prunes it from the ping index before ops asks.
    await stores.redis.geoadd(RIDERS_GEO_KEY, 77.59, 12.97, riderId);
    await stores.redis.zadd(RIDERS_LAST_PING_KEY, Date.now() - 3 * MINUTE, riderId);
    const swept = await sweepOfflineRiders({ redis: stores.redis, db: stores.db, now: new Date() });
    expect(swept).toContain(riderId);
    expect(await stores.redis.zscore(RIDERS_LAST_PING_KEY, riderId)).toBeNull();

    const res = await classify(adminToken, { order_id: orderId });

    expect(res.statusCode).toBe(200);
    expect(res.json().reason).toBe("RIDER_DELAYED");
  });

  it("rejects a non-admin token with 403", async () => {
    const orderId = await insertOrder();
    const res = await classify(customerToken, { order_id: orderId });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe("FORBIDDEN");
  });

  it("requires a bearer token", async () => {
    const orderId = await insertOrder();
    const res = await classify(undefined, { order_id: orderId });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
  });

  it("returns 404 for an unknown order", async () => {
    const res = await classify(adminToken, { order_id: randomUUID() });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("validates the order_id body", async () => {
    const res = await classify(adminToken, { order_id: "not-a-uuid" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });
});
