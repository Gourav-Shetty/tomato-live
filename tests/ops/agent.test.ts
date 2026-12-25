import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Queue } from "bullmq";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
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
 * Grounded Ops & Triage Agent tests.
 *
 * Read tools cite real data; guardrailed action tools execute only when their
 * code guardrail passes (stalled rider, SLA missed by > 15 min, HITL ticket
 * for risky cancels) and refuse otherwise without changing anything.
 */

const SUFFIX = "_agent";
let stores: TestStores;
let app: FastifyInstance;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;

let adminId: string;
let customerId: string;
let restaurantUserId: string;
let riderUserId: string;
let restaurantId: string;
let riderId: string;
let adminToken: string;
let customerToken: string;

async function insertUser(role: Role): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', $3, $4)",
    [id, `${role}-${id}@agent.test`, role, `Agent ${role}`],
  );
  return id;
}

async function makeOrder(opts: {
  status?: string;
  rider?: string | null;
  promisedAt?: Date | null;
} = {}): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id, promised_at)
     VALUES ($1, $2, $3, $4, 'paid', 12000, $5, $6)`,
    [id, customerId, restaurantId, opts.status ?? "READY", opts.rider ?? null, opts.promisedAt ?? null],
  );
  return id;
}

function ask(question: string, orderId?: string, token = adminToken) {
  return app.inject({
    method: "POST",
    url: "/api/ops/agent",
    payload: { question, ...(orderId === undefined ? {} : { order_id: orderId }) },
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  dispatchQueue = createDispatchQueue(testRedisUrl());
  offerTimeoutQueue = createOfferTimeoutQueue(testRedisUrl());
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "agent-test-secret",
    }),
    { dispatchQueue, offerTimeoutQueue },
  );

  adminId = await insertUser("admin");
  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Agent Kitchen', 12.97, 77.59)",
    [restaurantId, restaurantUserId],
  );
  riderId = (
    await stores.db.query<{ id: string }>("INSERT INTO riders (user_id) VALUES ($1) RETURNING id", [
      riderUserId,
    ])
  ).rows[0].id;
  adminToken = signToken(app, adminId, "admin");
  customerToken = signToken(app, customerId, "customer");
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

describe("POST /api/ops/agent", () => {
  it("answers an order question from the diagnosis tool, grounded in real data", async () => {
    const orderId = await makeOrder({ status: "READY" });
    const res = await ask("Why is this order late?", orderId);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.grounded).toBe(true);
    expect(body.order_id).toBe(orderId);
    expect(body.tool_calls.map((call: { tool: string }) => call.tool)).toContain("diagnoseOrderHealth");
    expect(body.answer).toContain("Order is READY");
    expect(body.citations.length).toBeGreaterThan(0);

    // The tool call was appended to the order timeline.
    const timeline = await stores.db.query<{ kind: string }>(
      "SELECT kind FROM order_timeline_events WHERE order_id = $1 AND kind = 'ai_tool_call'",
      [orderId],
    );
    expect((timeline.rowCount ?? 0) >= 1).toBe(true);
  });

  it("answers a zone surge question with H3 hex numbers", async () => {
    const res = await ask("Why is this zone surging?");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.tool_calls.map((call: { tool: string }) => call.tool)).toContain("getZoneSurgeStats");
    expect(body.answer).toContain("surge");
    expect(body.answer).toMatch(/Zone [0-9a-f]+ \(ring of 7 hexes\)/);
  });

  it("refuses to invent an order when no order_id is given", async () => {
    const res = await ask("Why is this order late?");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.order_id).toBeNull();
    expect(body.answer).toContain("order_id");
    expect(body.tool_calls).toEqual([]);
  });

  it("re-dispatches a stalled ACCEPTED rider (guardrail passes) and refuses a healthy one", async () => {
    // Stalled: assigned rider has no ping on record.
    const stalledOrder = await makeOrder({ status: "ACCEPTED", rider: riderId });
    await stores.db.query(
      "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'assigned')",
      [stalledOrder, riderId],
    );
    const res = await ask("The rider is stalled, redispatch the order", stalledOrder);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const action = body.policy_actions.find(
      (entry: { action: string }) => entry.action === "triggerStalledRiderRedispatch",
    );
    expect(action.executed).toBe(true);
    const order = await stores.db.query<{ rider_id: string | null; status: string }>(
      "SELECT rider_id, status FROM orders WHERE id = $1",
      [stalledOrder],
    );
    expect(order.rows[0]).toEqual({ rider_id: null, status: "ACCEPTED" });

    // Healthy: the rider just pinged, so the guardrail refuses.
    const healthyOrder = await makeOrder({ status: "ACCEPTED", rider: riderId });
    await stores.db.query(
      "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, 'assigned')",
      [healthyOrder, riderId],
    );
    await recordPing(stores.redis, riderId, 12.9701, 77.5901, new Date());
    const refused = await ask("redispatch the stalled rider", healthyOrder);
    const refusedAction = refused
      .json()
      .policy_actions.find((entry: { action: string }) => entry.action === "triggerStalledRiderRedispatch");
    expect(refusedAction.executed).toBe(false);
    const still = await stores.db.query<{ rider_id: string | null }>(
      "SELECT rider_id FROM orders WHERE id = $1",
      [healthyOrder],
    );
    expect(still.rows[0].rider_id).toBe(riderId);
  });

  it("issues an SLA credit only when promised_at was missed by more than 15 minutes, idempotently", async () => {
    const lateOrder = await makeOrder({
      status: "PICKED_UP",
      rider: riderId,
      promisedAt: new Date(Date.now() - 20 * 60 * 1000),
    });
    const first = await ask("issue a delay credit for this order", lateOrder);
    const firstAction = first
      .json()
      .policy_actions.find((entry: { action: string }) => entry.action === "issueSlaDelayCredit");
    expect(firstAction.executed).toBe(true);
    expect(firstAction.detail).toContain("Issued SLA credit");

    const second = await ask("issue a delay credit for this order", lateOrder);
    const secondAction = second
      .json()
      .policy_actions.find((entry: { action: string }) => entry.action === "issueSlaDelayCredit");
    expect(secondAction.executed).toBe(true);
    expect(secondAction.detail).toContain("already issued");
    const credits = await stores.db.query("SELECT 1 FROM sla_credits WHERE order_id = $1", [lateOrder]);
    expect(credits.rowCount).toBe(1);

    // Not late enough: refused, no row.
    const onTimeOrder = await makeOrder({
      status: "PICKED_UP",
      rider: riderId,
      promisedAt: new Date(Date.now() + 10 * 60 * 1000),
    });
    const refused = await ask("issue a delay credit for this order", onTimeOrder);
    const refusedAction = refused
      .json()
      .policy_actions.find((entry: { action: string }) => entry.action === "issueSlaDelayCredit");
    expect(refusedAction.executed).toBe(false);
    expect((await stores.db.query("SELECT 1 FROM sla_credits WHERE order_id = $1", [onTimeOrder])).rowCount).toBe(0);
  });

  it("proposes a HITL ticket for a force-cancel without cancelling the order", async () => {
    const orderId = await makeOrder({ status: "READY" });
    const res = await ask("force cancel this order", orderId);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.hitl_tickets).toHaveLength(1);
    expect(body.hitl_tickets[0].status).toBe("pending");
    expect(body.hitl_tickets[0].approval_id).toMatch(/^apr_/);

    const order = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].status).toBe("READY");
  });

  it("refuses non-admins with 403", async () => {
    const res = await ask("why is this order late?", undefined, customerToken);
    expect(res.statusCode).toBe(403);
  });
});
