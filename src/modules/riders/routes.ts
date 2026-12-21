import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireRole } from "../../auth/guards.js";
import { AppError } from "../../errors.js";
import { parseCoordinates, recordPing, type LocationBody } from "./locationService.js";
import { listPendingOffers } from "./offersService.js";

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const riderParamsSchema = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", pattern: UUID_PATTERN },
  },
} as const;

const locationBodySchema = {
  type: "object",
  properties: {
    lat: { type: "number" },
    lng: { type: "number" },
    latitude: { type: "number" },
    longitude: { type: "number" },
  },
  // Either spelling is accepted, but a full pair is required.
  anyOf: [{ required: ["lat", "lng"] }, { required: ["latitude", "longitude"] }],
} as const;

/**
 * Resolve `:id` to a rider and allow only its owning rider or an admin.
 * Shared by the rider-scoped routes.
 */
async function authorizeRider(
  app: FastifyInstance,
  request: FastifyRequest<{ Params: { id: string } }>,
): Promise<void> {
  // `:id` is riders.id; the token subject is the rider's user id.
  const rider = await app.db.query<{ user_id: string }>("SELECT user_id FROM riders WHERE id = $1", [
    request.params.id,
  ]);
  if (rider.rowCount === 0) {
    throw new AppError("NOT_FOUND", 404, "Rider not found");
  }
  if (request.user.role !== "admin" && rider.rows[0].user_id !== request.user.sub) {
    throw new AppError("FORBIDDEN", 403, "Forbidden");
  }
}

/**
 * Rider routes, registered under `/api/riders`. A ping is high frequency, so
 * it only writes Redis; Postgres holds the rider profile used for authz.
 */
export async function riderRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Params: { id: string }; Body: LocationBody }>(
    "/:id/location",
    {
      preHandler: [app.authenticate, requireRole("rider", "admin")],
      schema: {
        tags: ["riders"],
        summary: "Record a rider location ping",
        params: riderParamsSchema,
        body: locationBodySchema,
      },
    },
    async (request, reply) => {
      await authorizeRider(app, request);

      const { lat, lng } = parseCoordinates(request.body);
      // Deliberately no riders.last_seen_at write: the Redis presence TTL is the
      // source of truth for liveness and the hot path stays one pipeline round
      // trip (the brief makes the Postgres update optional).
      await recordPing(app.redis, request.params.id, lat, lng, new Date());
      return reply.code(200).send({ ok: true });
    },
  );

  app.get<{ Params: { id: string } }>(
    "/:id/offers",
    {
      preHandler: [app.authenticate, requireRole("rider", "admin")],
      schema: {
        tags: ["riders"],
        summary: "List a rider's pending offers",
        params: riderParamsSchema,
      },
    },
    async (request) => {
      await authorizeRider(app, request);
      return listPendingOffers({ db: app.db }, request.params.id);
    },
  );
}
