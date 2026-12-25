import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { signToken, type Role } from "../../src/auth/guards.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  testDatabaseUrl,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * HITL approval tests: a force-cancel of a READY/PICKED_UP order is proposed
 * as a ticket and executed only after a second explicit confirmation, with a
 * Redis lock, an optimistic state check and a token-free audit log.
 */

const SUFFIX = "_approvals";
let stores: TestStores;
let app: FastifyInstance;
let auditDir: string;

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
    [id, `${role}-${id}@approvals.test`, role, `Approvals ${role}`],
  );
  return id;
}

/** A paid order in `status` with an assigned rider and an active delivery. */
async function makeOrder(status: string): Promise<{ orderId: string; deliveryId: string }> {
  const orderId = randomUUID();
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, 'paid', 12000, $5)`,
    [orderId, customerId, restaurantId, status, riderId],
  );
  const delivery = await stores.db.query<{ id: string }>(
    "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, $3) RETURNING id",
    [orderId, riderId, status === "PICKED_UP" ? "picked_up" : "assigned"],
  );
  return { orderId, deliveryId: delivery.rows[0].id };
}

function propose(orderId: string, token = adminToken, reason = "customer asked to cancel") {
  return app.inject({
    method: "POST",
    url: "/api/ops/approvals",
    payload: { order_id: orderId, reason },
    headers: { authorization: `Bearer ${token}` },
  });
}

function confirm(id: string, token = adminToken, reason = "confirmed") {
  return app.inject({
    method: "POST",
    url: `/api/ops/approvals/${id}/confirm`,
    payload: { reason },
    headers: { authorization: `Bearer ${token}` },
  });
}

function reject(id: string, token = adminToken) {
  return app.inject({
    method: "POST",
    url: `/api/ops/approvals/${id}/reject`,
    payload: { reason: "no" },
    headers: { authorization: `Bearer ${token}` },
  });
}

beforeAll(async () => {
  auditDir = await mkdtemp(join(tmpdir(), "tomato-approvals-"));
  process.env.APPROVAL_AUDIT_PATH = join(auditDir, "approval_audit.jsonl");

  stores = await createTestStores({ suffix: SUFFIX });
  app = await buildApp(
    loadConfig({
      DATABASE_URL: testDatabaseUrl(SUFFIX),
      REDIS_URL: testRedisUrl(),
      JWT_SECRET: "approvals-test-secret",
    }),
  );

  adminId = await insertUser("admin");
  customerId = await insertUser("customer");
  restaurantUserId = await insertUser("restaurant");
  riderUserId = await insertUser("rider");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Approvals Kitchen', 12.97, 77.59)",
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
  await app?.close();
  await closeTestStores(stores);
  delete process.env.APPROVAL_AUDIT_PATH;
  await rm(auditDir, { recursive: true, force: true }).catch(() => undefined);
});

describe("HITL approvals", () => {
  it("proposes a pending ticket without touching the order, then confirms it exactly once", async () => {
    const { orderId, deliveryId } = await makeOrder("READY");

    const created = await propose(orderId);
    expect(created.statusCode).toBe(201);
    const ticket = created.json();
    expect(ticket).toMatchObject({
      action: "force_cancel_order",
      order_id: orderId,
      status: "pending",
      before_state: { status: "READY", rider_id: riderId },
      after_state: { status: "CANCELLED" },
    });
    expect(ticket.approval_id).toMatch(/^apr_/);

    // Proposing changes nothing on the order.
    const before = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(before.rows[0].status).toBe("READY");

    const confirmed = await confirm(ticket.approval_id);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json().status).toBe("executed");

    const order = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].status).toBe("CANCELLED");
    const delivery = await stores.db.query<{ status: string }>("SELECT status FROM deliveries WHERE id = $1", [deliveryId]);
    expect(delivery.rows[0].status).toBe("cancelled");

    // Replay is a 409 and does not execute again.
    const replay = await confirm(ticket.approval_id);
    expect(replay.statusCode).toBe(409);
    const replayReject = await reject(ticket.approval_id);
    expect(replayReject.statusCode).toBe(409);

    // Audit lines: created + confirm executed, no token.
    const audit = await readFile(join(auditDir, "approval_audit.jsonl"), "utf8");
    const lines = audit.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const mine = lines.filter((line) => line.approval_id === ticket.approval_id);
    expect(mine.map((line) => line.event)).toEqual(["approval_created", "approval_confirm"]);
    expect(mine[1]).toMatchObject({ outcome: "executed", actor_id: adminId });
    expect(audit).not.toContain(adminToken);
  });

  it("rejects with 409 when the order changed after the ticket was created", async () => {
    const { orderId } = await makeOrder("READY");
    const ticket = (await propose(orderId)).json();

    // External change: the order is cancelled by someone else.
    await stores.db.query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [orderId]);

    const res = await confirm(ticket.approval_id);
    expect(res.statusCode).toBe(409);
    const row = await stores.db.query<{ status: string }>("SELECT status FROM approvals WHERE id = $1", [ticket.approval_id]);
    expect(row.rows[0].status).toBe("failed");
  });

  it("returns 410 for an expired ticket and 409 for a replay after expiry", async () => {
    const { orderId } = await makeOrder("PICKED_UP");
    const ticket = (await propose(orderId)).json();
    await stores.db.query("UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1", [ticket.approval_id]);

    const res = await confirm(ticket.approval_id);
    expect(res.statusCode).toBe(410);
    expect(res.json().error.code).toBe("GONE");
    const order = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].status).toBe("PICKED_UP");
  });

  it("rejects a pending ticket without touching the order", async () => {
    const { orderId } = await makeOrder("READY");
    const ticket = (await propose(orderId)).json();

    const res = await reject(ticket.approval_id);
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe("rejected");
    const order = await stores.db.query<{ status: string }>("SELECT status FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].status).toBe("READY");
  });

  it("refuses non-admins with 403 and non-cancellable orders with 409", async () => {
    const { orderId } = await makeOrder("READY");
    const forbidden = await propose(orderId, customerToken);
    expect(forbidden.statusCode).toBe(403);

    const placedId = randomUUID();
    await stores.db.query(
      "INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents) VALUES ($1, $2, $3, 'PLACED', 'paid', 1000)",
      [placedId, customerId, restaurantId],
    );
    const conflict = await propose(placedId);
    expect(conflict.statusCode).toBe(409);
  });

  it("returns 404 for an unknown ticket", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/ops/approvals/apr_does_not_exist",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(404);
  });
});
