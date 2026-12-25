import type { FastifyInstance } from "fastify";
import { requireRole } from "../../auth/guards.js";
import {
  chaosKillRiderGps,
  chaosRaceAccept,
  chaosRainSurge,
  chaosSpoofFarDelivery,
  getSimState,
  startSimulation,
  stopSimulation,
  type SimDeps,
} from "./citySimulator.js";

/**
 * City simulator + chaos endpoints, registered under `/api/sim` when
 * `SIM_ENABLED=true` (default). Admin-only: they create orders and riders and
 * drive the real dispatch pipeline.
 */

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const startBodySchema = {
  type: "object",
  properties: {
    riders: { type: "integer", minimum: 1, maximum: 150 },
    orders: { type: "integer", minimum: 1, maximum: 500 },
    duration_sec: { type: "integer", minimum: 5, maximum: 600 },
  },
} as const;

const raceBodySchema = {
  type: "object",
  properties: { offer_id: { type: "string", pattern: UUID_PATTERN } },
} as const;

const killBodySchema = {
  type: "object",
  properties: { rider_id: { type: "string", pattern: UUID_PATTERN } },
} as const;

const rainBodySchema = {
  type: "object",
  properties: {
    lat: { type: "number", minimum: -90, maximum: 90 },
    lng: { type: "number", minimum: -180, maximum: 180 },
    orders: { type: "integer", minimum: 1, maximum: 60 },
  },
} as const;

const spoofBodySchema = {
  type: "object",
  properties: { order_id: { type: "string", pattern: UUID_PATTERN } },
} as const;

export async function simRoutes(app: FastifyInstance): Promise<void> {
  if (!app.config.simEnabled) return;

  const deps = (): SimDeps => ({
    db: app.db,
    redis: app.redis,
    dispatchQueue: app.dispatchQueue,
    offerTimeoutQueue: app.offerTimeoutQueue,
    onError: (error) => app.log.warn({ err: error }, "sim side effect failed"),
  });

  const admin = { preHandler: [app.authenticate, requireRole("admin")] };

  app.post<{ Body: { riders?: number; orders?: number; duration_sec?: number } }>(
    "/start",
    { ...admin, schema: { tags: ["sim"], summary: "Start the Bengaluru city simulator", body: startBodySchema } },
    async (request) =>
      startSimulation(deps(), {
        riders: request.body?.riders,
        orders: request.body?.orders,
        durationSec: request.body?.duration_sec,
      }),
  );

  app.post(
    "/stop",
    { ...admin, schema: { tags: ["sim"], summary: "Stop the city simulator" } },
    async () => {
      stopSimulation();
      return getSimState();
    },
  );

  app.get(
    "/state",
    { ...admin, schema: { tags: ["sim"], summary: "City simulator state" } },
    async () => getSimState(),
  );

  app.post<{ Body: { offer_id?: string } }>(
    "/chaos/race-accept",
    { ...admin, schema: { tags: ["sim"], summary: "Chaos: 50 riders race for one offer", body: raceBodySchema } },
    async (request) => chaosRaceAccept(deps(), request.body?.offer_id),
  );

  app.post<{ Body: { rider_id?: string } }>(
    "/chaos/kill-rider-gps",
    { ...admin, schema: { tags: ["sim"], summary: "Chaos: silence a rider's GPS mid-order", body: killBodySchema } },
    async (request) => chaosKillRiderGps(deps(), request.body?.rider_id),
  );

  app.post<{ Body: { lat?: number; lng?: number; orders?: number } }>(
    "/chaos/rain-surge",
    { ...admin, schema: { tags: ["sim"], summary: "Chaos: flood one H3 cell with orders", body: rainBodySchema } },
    async (request) =>
      chaosRainSurge(deps(), {
        lat: request.body?.lat,
        lng: request.body?.lng,
        orders: request.body?.orders,
      }),
  );

  app.post<{ Body: { order_id?: string } }>(
    "/chaos/spoof-far-delivery",
    { ...admin, schema: { tags: ["sim"], summary: "Chaos: attempt a far DELIVERED (geo proof blocks it)", body: spoofBodySchema } },
    async (request) => chaosSpoofFarDelivery(deps(), request.body?.order_id),
  );
}
