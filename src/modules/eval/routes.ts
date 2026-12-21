import type { FastifyInstance } from "fastify";
import { signToken } from "../../auth/guards.js";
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

/**
 * Eval-only routes, registered under `/api/eval` only when `EVAL_MODE=true`.
 * When the flag is off the prefix does not exist, so the not-found handler
 * answers 404 `NOT_FOUND`.
 */
export async function evalRoutes(app: FastifyInstance): Promise<void> {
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
