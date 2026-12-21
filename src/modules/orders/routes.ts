import type { FastifyInstance } from "fastify";
import { requireRole } from "../../auth/guards.js";
import { createOrder, getOrder, type CreateOrderInput } from "./service.js";
import { changeStatus } from "./statusService.js";
import { ORDER_STATUSES, type OrderStatus } from "./stateMachine.js";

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
    lat: { type: "number" },
    lng: { type: "number" },
  },
} as const;

const createOrderBodySchema = {
  type: "object",
  properties: {
    restaurant_id: { type: "string", pattern: UUID_PATTERN },
    restaurantId: { type: "string", pattern: UUID_PATTERN },
    items: { type: "array", items: itemSchema },
    delivery: deliverySchema,
    delivery_lat: { type: "number" },
    delivery_lng: { type: "number" },
    total: { type: "number", minimum: 0 },
    total_cents: { type: "integer", minimum: 0 },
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
  },
} as const;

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
      const { order } = await createOrder({ db: app.db }, request.user.sub, request.body, key);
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
      getOrder({ db: app.db }, request.params.id, {
        userId: request.user.sub,
        role: request.user.role,
      }),
  );

  app.post<{ Params: { id: string }; Body: { status: OrderStatus } }>(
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
      changeStatus({ db: app.db }, request.params.id, request.body.status, {
        userId: request.user.sub,
        role: request.user.role,
      }),
  );
}
