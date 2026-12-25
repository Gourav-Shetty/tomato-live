import type { FastifyInstance, FastifyRequest } from "fastify";
import { requireRole } from "../../auth/guards.js";
import { authenticateStream, handleOrderTrack } from "../tracking/sse.js";
import { createOrder, getOrder, type CreateOrderInput } from "./service.js";
import { changeStatus } from "./statusService.js";
import { ORDER_STATUSES, type OrderStatus } from "./stateMachine.js";
import { listTimelineEvents } from "./timeline.js";
import { getLatestProof, toProofJson } from "./proof.js";
import { osrmConfigFrom } from "../tracking/osrm.js";
import { AppError } from "../../errors.js";

const itemSchema = {
  type: "object",
  required: ["name", "qty"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 200 },
    qty: { type: "integer", minimum: 0 },
    unit_price: { type: "number", minimum: 0 },
    price: { type: "number", minimum: 0 },
  },
} as const;

const UUID_PATTERN = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const deliverySchema = {
  type: "object",
  required: ["lat", "lng"],
  properties: {
    lat: { type: "number", minimum: -90, maximum: 90 },
    lng: { type: "number", minimum: -180, maximum: 180 },
  },
} as const;

const createOrderBodySchema = {
  type: "object",
  properties: {
    restaurant_id: { type: "string", pattern: UUID_PATTERN },
    restaurantId: { type: "string", pattern: UUID_PATTERN },
    // R9: an item may be an object or just its name as a string.
    items: {
      type: "array",
      items: { anyOf: [itemSchema, { type: "string", minLength: 1 }] },
    },
    delivery: deliverySchema,
    delivery_lat: { type: "number", minimum: -90, maximum: 90 },
    delivery_lng: { type: "number", minimum: -180, maximum: 180 },
    total: { type: "number", minimum: 0 },
    total_cents: { type: "integer", minimum: 0 },
    // Optional promised delivery time (ISO 8601, future); drives JIT hold + SLA credits.
    promised_at: { type: "string", minLength: 1 },
  },
  // Either restaurant id spelling satisfies the contract.
  anyOf: [{ required: ["restaurant_id"] }, { required: ["restaurantId"] }],
} as const;

const orderParamsSchema = {
  type: "object",
  required: ["id"],
  properties: {
    id: { type: "string", pattern: UUID_PATTERN },
  },
} as const;

const changeStatusBodySchema = {
  type: "object",
  required: ["status"],
  properties: {
    status: { type: "string", enum: [...ORDER_STATUSES] },
    // Explicit override for the geo-fenced proof of delivery (ops/testing).
    override: { type: "boolean" },
  },
} as const;

const trackQuerySchema = {
  type: "object",
  properties: {
    // EventSource cannot set headers, so the stream also accepts ?token=.
    token: { type: "string" },
  },
} as const;

const timelineQuerySchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 200 },
    cursor: { type: "string" },
    kinds: { type: "string" },
  },
} as const;

/**
 * Request-log serializer for the tracking stream: the JWT may travel in
 * `?token=`, so the URL is logged with the value redacted.
 */
function trackRequestLogSerializer(request: FastifyRequest): Record<string, unknown> {
  return {
    method: request.method,
    url: request.url.replace(/([?&]token=)[^&]*/gi, "$1[redacted]"),
    host: request.host,
    remoteAddress: request.ip,
    remotePort: request.socket?.remotePort,
  };
}

/**
 * Order routes, registered under `/api/orders`. Placing an order is the
 * customer's entry point; the `Idempotency-Key` header is optional and, when
 * present, makes a retry safe.
 */
export async function orderRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: CreateOrderInput }>(
    "/",
    {
      preHandler: [app.authenticate, requireRole("customer")],
      schema: {
        tags: ["orders"],
        summary: "Place an order",
        body: createOrderBodySchema,
      },
    },
    async (request, reply) => {
      const header = request.headers["idempotency-key"];
      const key = typeof header === "string" ? header : undefined;
      const { order } = await createOrder(
        {
          db: app.db,
          redis: app.redis,
          // Surge counters are a hint: a failure is logged, never a 500.
          onError: (error) => request.log.warn({ err: error }, "surge update failed"),
        },
        request.user.sub,
        request.body,
        key,
      );
      return reply.code(200).send(order);
    },
  );

  app.get<{ Params: { id: string } }>(
    "/:id",
    {
      // Any authenticated role may ask; the service decides who may see it.
      preHandler: [app.authenticate],
      schema: {
        tags: ["orders"],
        summary: "Get an order",
        params: orderParamsSchema,
      },
    },
    async (request) =>
      getOrder(
        {
          db: app.db,
          redis: app.redis,
          onError: (error) => request.log.warn({ err: error }, "surge read failed"),
        },
        request.params.id,
        {
          userId: request.user.sub,
          role: request.user.role,
        },
      ),
  );

  app.get<{
    Params: { id: string };
    Querystring: { limit?: number; cursor?: string; kinds?: string };
  }>(
    "/:id/timeline",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["orders"],
        summary: "Cursor-paginated order timeline (audit trail)",
        params: orderParamsSchema,
        querystring: timelineQuerySchema,
      },
    },
    async (request) => {
      // Same object-level authorization as GET /:id (403/404 before any read).
      await getOrder({ db: app.db }, request.params.id, {
        userId: request.user.sub,
        role: request.user.role,
      });
      const kinds = (request.query.kinds ?? "")
        .split(",")
        .map((kind) => kind.trim())
        .filter((kind) => kind !== "");
      return listTimelineEvents(app.db, request.params.id, {
        limit: request.query.limit,
        cursor: request.query.cursor,
        kinds,
      });
    },
  );

  app.post<{ Params: { id: string }; Body: { status: OrderStatus; override?: boolean } }>(
    "/:id/status",
    {
      // Any authenticated role may ask; the state machine decides who may act.
      preHandler: [app.authenticate],
      schema: {
        tags: ["orders"],
        summary: "Change an order's status",
        params: orderParamsSchema,
        body: changeStatusBodySchema,
      },
    },
    async (request) =>
      changeStatus(
        {
          db: app.db,
          redis: app.redis,
          jitEnabled: app.config.jitEnabled,
          osrm: osrmConfigFrom(app.config),
          deliveryGeoEnforce: app.config.deliveryGeoEnforce,
          deliveryGeoRadiusM: app.config.deliveryGeoRadiusM,
          onError: (error) => request.log.error({ err: error }, "status event publish failed"),
        },
        request.params.id,
        request.body.status,
        {
          userId: request.user.sub,
          role: request.user.role,
        },
        { geoOverride: request.body.override === true },
      ),
  );

  app.get<{ Params: { id: string } }>(
    "/:id/proof",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["orders"],
        summary: "Latest geo-verified proof of delivery for an order",
        params: orderParamsSchema,
      },
    },
    async (request) => {
      // Same object-level authorization as GET /:id (403/404 before any read).
      await getOrder({ db: app.db }, request.params.id, {
        userId: request.user.sub,
        role: request.user.role,
      });
      const proof = await getLatestProof(app.db, request.params.id);
      if (proof === null) {
        throw new AppError("NOT_FOUND", 404, "No delivery proof for this order", {
          order_id: request.params.id,
        });
      }
      return toProofJson(proof);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    "/:id/track",
    {
      // Same auth as GET /:id, but EventSource can only pass ?token=.
      preHandler: [authenticateStream],
      logSerializers: { req: trackRequestLogSerializer },
      schema: {
        tags: ["orders"],
        summary: "Track an order over SSE",
        params: orderParamsSchema,
        querystring: trackQuerySchema,
      },
    },
    async (request, reply) => handleOrderTrack(app, request, reply),
  );
}
