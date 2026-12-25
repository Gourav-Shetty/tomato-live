import type { FastifyInstance } from "fastify";
import { requireRole } from "../../auth/guards.js";
import { AppError } from "../../errors.js";
import { RIDERS_LAST_PING_KEY, isOnline } from "../riders/presence.js";
import {
  classifyDelay,
  type DelayOrder,
  type OrderEvent,
} from "../support/delayClassifier.js";
import {
  confirmApproval,
  createApproval,
  getApproval,
  rejectApproval,
} from "../approvals/manager.js";
import { diagnoseOrder } from "../ops/diagnose.js";
import { runOpsAgent } from "../ops/agent.js";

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

const approvalIdPattern = "^apr_[A-Za-z0-9_-]{4,60}$";

const approvalParamsSchema = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", pattern: approvalIdPattern },
  },
} as const;

const createApprovalBodySchema = {
  type: "object",
  required: ["order_id"],
  properties: {
    order_id: { type: "string", pattern: UUID_PATTERN },
    reason: { type: "string", maxLength: 500 },
  },
} as const;

const decisionBodySchema = {
  type: "object",
  properties: {
    reason: { type: "string", maxLength: 500 },
  },
} as const;

const agentBodySchema = {
  type: "object",
  required: ["question"],
  properties: {
    question: { type: "string", minLength: 1, maxLength: 2000 },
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

      // Rider liveness lives in Redis. Presence (a TTL key) is the source of
      // truth: the offline sweeper prunes riders:last_ping once it expires, so
      // both are read here - presence says whether the rider is online, the
      // ping score says when it was last seen.
      const riderId = order.rows[0].rider_id;
      let riderLastSeen: Date | undefined;
      let riderOnline: boolean | undefined;
      if (riderId !== null) {
        riderOnline = await isOnline(app.redis, riderId);
        const score = await app.redis.zscore(RIDERS_LAST_PING_KEY, riderId);
        if (score !== null) riderLastSeen = new Date(Number(score));
      }

      return classifyDelay({
        order: order.rows[0],
        events: events.rows,
        riderLastSeen,
        riderOnline,
        now: new Date(),
      });
    },
  );

  // --- Parallel diagnostics: seven read-only legs fanned out concurrently.

  app.post<{ Body: { order_id: string } }>(
    "/diagnose",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Parallel order diagnosis (order, rider, dispatch, payment, eta, load, ping age)",
        body: classifyDelayBodySchema,
      },
    },
    async (request) => diagnoseOrder({ db: app.db, redis: app.redis }, request.body.order_id),
  );

  // --- Grounded Ops & Triage Agent: read tools + guardrailed action tools.

  app.post<{ Body: { question: string; order_id?: string } }>(
    "/agent",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Ask the grounded ops agent (diagnose, timeline, telemetry, surge, guardrailed actions)",
        body: agentBodySchema,
      },
    },
    async (request) =>
      runOpsAgent(
        {
          db: app.db,
          redis: app.redis,
          dispatchQueue: app.dispatchQueue,
          onError: (error) => request.log.warn({ err: error }, "ops agent side effect failed"),
        },
        { userId: request.user.sub },
        request.body,
      ),
  );

  // --- HITL approvals: risky ops actions are proposed as tickets and executed
  // only after a second explicit confirmation (Redis lock + optimistic check).

  app.post<{ Body: { order_id: string; reason?: string } }>(
    "/approvals",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Propose a force-cancel approval ticket for a READY/PICKED_UP order",
        body: createApprovalBodySchema,
      },
    },
    async (request, reply) => {
      const ticket = await createApproval(
        { db: app.db, redis: app.redis, onError: (error) => request.log.warn({ err: error }, "approval side effect failed") },
        {
          orderId: request.body.order_id,
          proposedBy: request.user.sub,
          reason: request.body.reason,
          ttlSec: app.config.approvalTtlSec,
        },
      );
      return reply.code(201).send(ticket);
    },
  );

  app.get<{ Querystring: { status?: string } }>(
    "/approvals",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "List approval tickets (newest first; optional ?status=pending)",
        querystring: {
          type: "object",
          properties: { status: { type: "string", maxLength: 20 } },
        },
      },
    },
    async (request) => {
      const status = request.query.status;
      const res = await app.db.query<Record<string, unknown>>(
        status === undefined
          ? "SELECT * FROM approvals ORDER BY created_at DESC LIMIT 30"
          : "SELECT * FROM approvals WHERE status = $1 ORDER BY created_at DESC LIMIT 30",
        status === undefined ? [] : [status],
      );
      return {
        approvals: res.rows.map((row) => ({
          approval_id: row.id,
          action: row.action,
          order_id: row.order_id,
          status: row.status,
          before_state: row.before_state,
          after_state: row.after_state,
          reason: row.reason,
          created_at: new Date(row.created_at as string).toISOString(),
          expires_at: new Date(row.expires_at as string).toISOString(),
        })),
      };
    },
  );

  app.get<{ Params: { id: string } }>(
    "/approvals/:id",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Get an approval ticket",
        params: approvalParamsSchema,
      },
    },
    async (request) => getApproval(app.db, request.params.id),
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/approvals/:id/confirm",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Confirm a pending approval (executes the force-cancel once)",
        params: approvalParamsSchema,
        body: decisionBodySchema,
      },
    },
    async (request) =>
      confirmApproval(
        { db: app.db, redis: app.redis, onError: (error) => request.log.warn({ err: error }, "approval side effect failed") },
        request.params.id,
        { userId: request.user.sub },
        request.body?.reason,
      ),
  );

  app.post<{ Params: { id: string }; Body: { reason?: string } }>(
    "/approvals/:id/reject",
    {
      preHandler: [app.authenticate, requireRole("admin")],
      schema: {
        tags: ["ops"],
        summary: "Reject a pending approval (the order is untouched)",
        params: approvalParamsSchema,
        body: decisionBodySchema,
      },
    },
    async (request) =>
      rejectApproval(
        { db: app.db, redis: app.redis, onError: (error) => request.log.warn({ err: error }, "approval side effect failed") },
        request.params.id,
        { userId: request.user.sub },
        request.body?.reason,
      ),
  );
}
