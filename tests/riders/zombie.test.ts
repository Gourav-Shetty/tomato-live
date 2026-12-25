import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Queue } from "bullmq";
import { dispatchOrder, type DispatchDeps } from "../../src/modules/dispatch/dispatchService.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  type DispatchJobData,
  type OfferTimeoutJobData,
} from "../../src/modules/dispatch/queue.js";
import { acceptOffer } from "../../src/modules/riders/acceptService.js";
import { sweepZombieRiders, type ZombieSweeperDeps } from "../../src/modules/riders/zombieSweeper.js";
import {
  closeTestStores,
  createTestStores,
  flushTestRedis,
  indexRider,
  testRedisUrl,
  type TestStores,
} from "../helpers/stores.js";

/**
 * Zombie-rider dead-man switch tests.
 *
 * A rider whose presence key expired while carrying an order is a zombie:
 * pre-pickup the assignment is revoked and a READY order re-dispatched;
 * post-pickup the order is flagged at_risk with an incident, an SSE warning
 * and a HITL force-cancel ticket.
 */

const SUFFIX = "_zombie";
let stores: TestStores;
let dispatchQueue: Queue<DispatchJobData>;
let offerTimeoutQueue: Queue<OfferTimeoutJobData>;
let deps: ZombieSweeperDeps;
let dispatchDeps: DispatchDeps;

let customerId: string;
let restaurantId: string;

async function insertUser(role: string): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    "INSERT INTO users (id, email, password_hash, role, name) VALUES ($1, $2, 'x', $3, $4)",
    [id, `${role}-${id}@zombie.test`, role, `Zombie ${role}`],
  );
  return id;
}

async function makeRider(online: boolean): Promise<string> {
  const userId = await insertUser("rider");
  const res = await stores.db.query<{ id: string }>(
    "INSERT INTO riders (user_id, capacity) VALUES ($1, 2) RETURNING id",
    [userId],
  );
  const riderId = res.rows[0].id;
  if (online) await indexRider(stores.redis, riderId, 12.9701, 77.5901, true);
  return riderId;
}

async function makeOrder(status: string, riderId: string | null): Promise<string> {
  const id = randomUUID();
  await stores.db.query(
    `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_cents, rider_id)
     VALUES ($1, $2, $3, $4, 'paid', 12000, $5)`,
    [id, customerId, restaurantId, status, riderId],
  );
  return id;
}

async function addDelivery(orderId: string, riderId: string, status: string): Promise<string> {
  const res = await stores.db.query<{ id: string }>(
    "INSERT INTO deliveries (order_id, rider_id, status) VALUES ($1, $2, $3) RETURNING id",
    [orderId, riderId, status],
  );
  return res.rows[0].id;
}

beforeAll(async () => {
  stores = await createTestStores({ suffix: SUFFIX });
  dispatchQueue = createDispatchQueue(testRedisUrl());
  offerTimeoutQueue = createOfferTimeoutQueue(testRedisUrl());
  deps = { db: stores.db, redis: stores.redis, dispatchQueue };
  dispatchDeps = {
    db: stores.db,
    redis: stores.redis,
    dispatchQueue,
    offerTimeoutQueue,
    offerTimeoutMs: 30_000,
  };

  customerId = await insertUser("customer");
  const ownerId = await insertUser("restaurant");
  restaurantId = randomUUID();
  await stores.db.query(
    "INSERT INTO restaurants (id, user_id, name, lat, lng) VALUES ($1, $2, 'Zombie Kitchen', 12.97, 77.59)",
    [restaurantId, ownerId],
  );
});

beforeEach(async () => {
  await flushTestRedis(stores.redis);
});

afterAll(async () => {
  await dispatchQueue?.close();
  await offerTimeoutQueue?.close();
  await closeTestStores(stores);
});

describe("sweepZombieRiders", () => {
  it("revokes an ACCEPTED assignment whose rider went silent", async () => {
    const rider = await makeRider(false);
    const orderId = await makeOrder("ACCEPTED", rider);
    const deliveryId = await addDelivery(orderId, rider, "assigned");

    const actions = await sweepZombieRiders(deps);
    expect(actions).toEqual([{ kind: "revoked", orderId, riderId: rider, deliveryId }]);

    const order = await stores.db.query<{ rider_id: string | null; status: string }>(
      "SELECT rider_id, status FROM orders WHERE id = $1",
      [orderId],
    );
    expect(order.rows[0]).toEqual({ rider_id: null, status: "ACCEPTED" });
    const delivery = await stores.db.query<{ status: string }>(
      "SELECT status FROM deliveries WHERE id = $1",
      [deliveryId],
    );
    expect(delivery.rows[0].status).toBe("cancelled");
    const timeline = await stores.db.query<{ kind: string }>(
      "SELECT kind FROM order_timeline_events WHERE order_id = $1 ORDER BY sequence",
      [orderId],
    );
    expect(timeline.rows.map((row) => row.kind)).toEqual([
      "rider_heartbeat_lost",
      "zombie_rider_revoked",
    ]);
  });

  it("revokes a READY assignment and re-dispatches to another online rider", async () => {
    const zombie = await makeRider(false);
    const healthy = await makeRider(true);
    const orderId = await makeOrder("READY", zombie);
    await addDelivery(orderId, zombie, "assigned");

    const actions = await sweepZombieRiders(deps);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ kind: "revoked", orderId, riderId: zombie });

    // The READY order was re-enqueued; running dispatch offers it to the
    // healthy rider and never to the zombie (already in its offer history).
    expect(await dispatchOrder(dispatchDeps, orderId)).toBe("offered");
    const offer = await stores.db.query<{ id: string; rider_id: string }>(
      "SELECT id, rider_id FROM offers WHERE order_id = $1 AND status = 'pending'",
      [orderId],
    );
    expect(offer.rows[0].rider_id).toBe(healthy);

    // The cancelled delivery must not block the new assignment: the healthy
    // rider can accept and a fresh delivery row is created.
    const accepted = await acceptOffer({ db: stores.db, redis: stores.redis }, healthy, offer.rows[0].id);
    expect(accepted.rider_id).toBe(healthy);
    const deliveries = await stores.db.query<{ status: string; rider_id: string }>(
      "SELECT status, rider_id FROM deliveries WHERE order_id = $1 ORDER BY assigned_at",
      [orderId],
    );
    expect(deliveries.rows.map((row) => row.status)).toEqual(["cancelled", "assigned"]);
    expect(deliveries.rows[1].rider_id).toBe(healthy);
  });

  it("flags a PICKED_UP order at_risk with an incident, SSE warning and HITL ticket", async () => {
    const rider = await makeRider(false);
    const orderId = await makeOrder("PICKED_UP", rider);
    await addDelivery(orderId, rider, "picked_up");

    const subscriber = stores.redis.duplicate();
    const messages: Array<{ type: string; data: Record<string, unknown> }> = [];
    subscriber.on("message", (_channel: string, raw: string) => {
      messages.push(JSON.parse(raw) as { type: string; data: Record<string, unknown> });
    });
    await subscriber.subscribe(`order:${orderId}`);
    try {
      const actions = await sweepZombieRiders(deps);
      // Other tests may leave active deliveries for silent riders; this
      // order's at_risk action must be among the results.
      const action = actions.find(
        (entry): entry is Extract<(typeof actions)[number], { kind: "at_risk" }> =>
          entry.kind === "at_risk" && entry.orderId === orderId,
      );
      expect(action).toMatchObject({ kind: "at_risk", orderId, riderId: rider });
      expect(action?.approvalId).toMatch(/^apr_/);

      const order = await stores.db.query<{ at_risk: boolean; status: string; rider_id: string }>(
        "SELECT at_risk, status, rider_id FROM orders WHERE id = $1",
        [orderId],
      );
      expect(order.rows[0]).toEqual({ at_risk: true, status: "PICKED_UP", rider_id: rider });

      const incident = await stores.db.query<{ kind: string; status: string }>(
        "SELECT kind, status FROM incidents WHERE order_id = $1",
        [orderId],
      );
      expect(incident.rows).toEqual([{ kind: "zombie_rider_picked_up", status: "open" }]);

      const approval = await stores.db.query<{ status: string; action: string }>(
        "SELECT status, action FROM approvals WHERE id = $1",
        [action?.approvalId],
      );
      expect(approval.rows[0]).toEqual({ status: "pending", action: "force_cancel_order" });

      await vi.waitFor(() => expect(messages.some((m) => m.type === "order_at_risk")).toBe(true));
      const warning = messages.find((m) => m.type === "order_at_risk");
      expect(warning?.data).toMatchObject({ order_id: orderId, at_risk: true });

      // A second sweep is a no-op for this order: the incident is already open.
      const second = await sweepZombieRiders(deps);
      expect(second.filter((entry) => entry.orderId === orderId)).toEqual([]);
    } finally {
      await subscriber.unsubscribe();
      await subscriber.quit();
    }
  });

  it("does nothing for a rider who is still pinging", async () => {
    const rider = await makeRider(true);
    const orderId = await makeOrder("ACCEPTED", rider);
    await addDelivery(orderId, rider, "assigned");

    expect(await sweepZombieRiders(deps)).toEqual([]);
    const order = await stores.db.query<{ rider_id: string }>("SELECT rider_id FROM orders WHERE id = $1", [orderId]);
    expect(order.rows[0].rider_id).toBe(rider);
  });
});
