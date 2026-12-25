import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Queue } from "bullmq";
import { requireRole } from "../../auth/guards.js";
import { AppError } from "../../errors.js";
import type { OfferTimeoutJobData } from "../dispatch/queue.js";
import type { OsrmConfig } from "../tracking/osrm.js";
import { acceptOffer } from "./acceptService.js";
import {
  parseCoordinates,
  publishLiveTracking,
  recordPing,
  type LocationBody,
} from "./locationService.js";
import { listPendingOffers } from "./offersService.js";

/** Dependencies the rider routes need from the running app. */
export type RiderRoutesOptions = {
  /** Queue holding offer-timeout jobs; accept removes the accepted offer's job. */
  offerTimeoutQueue?: Queue<OfferTimeoutJobData>;
  /** Presence window for location pings; defaults to 60 s inside recordPing. */
  presenceTtlSec?: number;
  /** H3 resolution for the hex spatial index; defaults to 8. */
  h3Resolution?: number;
  /** Optional OSRM road-network ETA config for live tracking. */
  osrm?: OsrmConfig;
};

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const riderParamsSchema = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", pattern: UUID_PATTERN },
  },
} as const;

const acceptParamsSchema = {
  type: "object",
  required: ["id", "offerId"],
  properties: {
    id: { type: "string", pattern: UUID_PATTERN },
    offerId: { type: "string", pattern: UUID_PATTERN },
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
export async function riderRoutes(
  app: FastifyInstance,
  opts: RiderRoutesOptions = {},
): Promise<void> {
  app.post<{ Params: { id: string }; Body: LocationBody }>(
    "/:id/location",
    {
      preHandler: [app.authenticate, requireRole("rider", "admin")],
      // Pings are high frequency: allow 10 per second per authenticated
      // principal, not the global budget. The key is the JWT subject, never
      // the path id: keying on `:id` would let any rider drain another
      // rider's bucket with requests the ownership check then rejects.
      config: {
        rateLimit: {
          max: 10,
          timeWindow: 1000,
          hook: "preHandler",
          keyGenerator: (request) => request.user.sub,
        },
      },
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
      const now = new Date();
      await recordPing(
        app.redis,
        request.params.id,
        lat,
        lng,
        now,
        opts.presenceTtlSec,
        opts.h3Resolution,
      );
      // Live tracking is a fan-out on top of the ping: a failure here (bad
      // query, Redis down) is logged and never turns a recorded ping into 500.
      try {
        await publishLiveTracking(
          {
            db: app.db,
            redis: app.redis,
            osrm: opts.osrm,
            onError: (error) => request.log.warn({ err: error }, "tracking publish failed"),
          },
          request.params.id,
          { lat, lng },
          now,
        );
      } catch (error) {
        request.log.warn({ err: error }, "live tracking update failed");
      }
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

  app.post<{ Params: { id: string; offerId: string } }>(
    "/:id/offers/:offerId/accept",
    {
      preHandler: [app.authenticate, requireRole("rider", "admin")],
      schema: {
        tags: ["riders"],
        summary: "Accept a pending offer",
        params: acceptParamsSchema,
      },
    },
    async (request) => {
      await authorizeRider(app, request);
      return acceptOffer(
        {
          db: app.db,
          redis: app.redis,
          offerTimeoutQueue: opts.offerTimeoutQueue,
          // Post-commit side effects never fail the accept; log what was lost.
          onError: (error) => request.log.error({ err: error }, "accept side effect failed"),
        },
        request.params.id,
        request.params.offerId,
      );
    },
  );
}
