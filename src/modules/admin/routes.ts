import type { FastifyInstance } from "fastify";
import { requireRole } from "../../auth/guards.js";
import { AppError } from "../../errors.js";
import { RIDERS_LAST_PING_KEY } from "../riders/presence.js";
import {
  classifyDelay,
  type DelayOrder,
  type OrderEvent,
} from "../support/delayClassifier.js";

/**
 * Ops/admin routes, registered under `/api/ops`.
 *
 * These are read-only diagnostics for staff: they load the real order data and
 * hand it to a pure classifier, so the answer is explainable from evidence.
 */

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const classifyDelayBodySchema = {
  type: "object",
  required: ["order_id"],
  properties: {
    order_id: { type: "string", pattern: UUID_PATTERN },
  },
} as const;

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: { order_id: string } }>(
    "/classify-delay",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Classify why an order is late",
        body: classifyDelayBodySchema,
      },
    },
    async (request) => {
      const { order_id: orderId } = request.body;

      const order = await app.db.query<DelayOrder>(
        `SELECT id, customer_id, restaurant_id, status, payment_status, total_cents,
                delivery_lat, delivery_lng, rider_id, created_at
           FROM orders
          WHERE id = $1`,
        [orderId],
      );
      if (order.rowCount === 0) {
        throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
      }

      const events = await app.db.query<OrderEvent>(
        `SELECT id, order_id, from_status, to_status, actor_id, created_at
           FROM order_events
          WHERE order_id = $1
          ORDER BY created_at, id`,
        [orderId],
      );

      // Rider liveness lives in Redis (a ping sets this ZSET score), not in
      // riders.last_seen_at, which the hot path deliberately does not write.
      const riderId = order.rows[0].rider_id;
      let riderLastSeen: Date | undefined;
      if (riderId !== null) {
        const score = await app.redis.zscore(RIDERS_LAST_PING_KEY, riderId);
        if (score !== null) riderLastSeen = new Date(Number(score));
      }

      return classifyDelay({
        order: order.rows[0],
        events: events.rows,
        riderLastSeen,
        now: new Date(),
      });
    },
  );
}
