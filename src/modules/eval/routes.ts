import type { FastifyInstance } from "fastify";
import { signToken } from "../../auth/guards.js";
import { AppError } from "../../errors.js";
import { simulatePaymentOutcome } from "../payments/service.js";
import { createActors, type CreateActorsInput } from "./service.js";

const nearSchema = {
  type: "object",
  required: ["lat", "lng"],
  properties: {
    lat: { type: "number" },
    lng: { type: "number" },
  },
} as const;

const createActorsBodySchema = {
  type: "object",
  required: ["riders", "restaurants", "customers"],
  properties: {
    riders: { type: "integer", minimum: 0 },
    restaurants: { type: "integer", minimum: 0 },
    customers: { type: "integer", minimum: 0 },
    near: nearSchema,
    rider_capacity: { type: "integer", minimum: 0 },
  },
} as const;

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const simulatePaymentBodySchema = {
  type: "object",
  required: ["order_id", "outcome"],
  properties: {
    order_id: { type: "string", pattern: UUID_PATTERN },
    outcome: { type: "string", enum: ["paid", "failed"] },
  },
} as const;

/**
 * Eval-only routes, registered under `/api/eval` when `EVAL_MODE=true` or
 * `TEST_HOOKS=true`. When both flags are off the prefix does not exist, so the
 * not-found handler answers 404 `NOT_FOUND`.
 */
export async function evalRoutes(app: FastifyInstance): Promise<void> {
  if (app.config.evalMode) {
    app.post<{ Body: CreateActorsInput }>(
      "/actors",
      {
        schema: {
          tags: ["eval"],
          summary: "Create eval actors with tokens (EVAL_MODE only)",
          body: createActorsBodySchema,
        },
      },
      async (request) =>
        createActors(
          {
            db: app.db,
            signToken: (userId, role) => signToken(app, userId, role),
          },
          request.body,
        ),
    );
  }

  // Always registered: the service refuses with 400 TEST_HOOK_DISABLED unless
  // TEST_HOOKS is on, before touching any row.
  app.post<{ Body: { order_id: string; outcome: "paid" | "failed" } }>(
    "/payments/simulate",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["eval"],
        summary: "Simulate a payment outcome (TEST_HOOKS only; refused otherwise)",
        body: simulatePaymentBodySchema,
      },
    },
    async (request) => {
      // Admins always; in EVAL_MODE any authenticated eval actor may drive it.
      if (request.user.role !== "admin" && !app.config.evalMode) {
        throw new AppError("FORBIDDEN", 403, "Forbidden");
      }
      return simulatePaymentOutcome(
        {
          db: app.db,
          redis: app.redis,
          testHooks: app.config.testHooks,
          onError: (error) => request.log.warn({ err: error }, "simulate payment side effect failed"),
        },
        request.body.order_id,
        request.body.outcome,
      );
    },
  );
}
