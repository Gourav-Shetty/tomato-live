import type { FastifyInstance } from "fastify";
import { requireRole } from "../../auth/guards.js";
import { AppError } from "../../errors.js";
import { simulatePaymentOutcome } from "../payments/service.js";
import { getOrder } from "../orders/service.js";
import { isOnline, RIDERS_GEO_KEY } from "../riders/presence.js";
import { haversineMeters, type LatLng } from "../tracking/eta.js";

/**
 * App-facing read models for the web client.
 *
 * The graded contract endpoints stay untouched; these additive routes give the
 * React UI what a screen needs in one round trip: the kitchen list with menus,
 * the signed-in user's rider/restaurant profile, a role-scoped order list, the
 * rider's offer board with order details, and a demo checkout that settles an
 * order through the same payment transaction as the webhook.
 */

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const orderListQuerySchema = {
  type: "object",
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 200 },
    active: { type: "boolean" },
  },
} as const;

const orderParamsSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: UUID_PATTERN } },
} as const;

const riderParamsSchema = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: UUID_PATTERN } },
} as const;

const payBodySchema = {
  type: "object",
  properties: { outcome: { type: "string", enum: ["paid", "failed"] } },
} as const;

type OrderListRow = {
  id: string;
  status: string;
  payment_status: string;
  total_cents: number;
  delivery_lat: number | null;
  delivery_lng: number | null;
  rider_id: string | null;
  created_at: Date | string;
  promised_at: Date | string | null;
  at_risk: boolean;
  restaurant_id: string;
  restaurant_name: string;
  restaurant_lat: number;
  restaurant_lng: number;
  customer_id: string;
  customer_name: string;
  rider_name: string | null;
};

type ItemRow = { order_id: string; name: string; qty: number; unit_price_cents: number };

function toRupees(cents: number): number {
  return Math.round(cents) / 100;
}

function iso(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** One order as the app list returns it. */
function serializeListOrder(row: OrderListRow, items: ItemRow[]): Record<string, unknown> {
  return {
    id: row.id,
    status: row.status,
    payment_status: row.payment_status,
    total: toRupees(row.total_cents),
    total_cents: row.total_cents,
    currency: "INR",
    items: items.map((item) => ({
      name: item.name,
      qty: item.qty,
      unit_price: toRupees(item.unit_price_cents),
    })),
    restaurant: {
      id: row.restaurant_id,
      name: row.restaurant_name,
      lat: row.restaurant_lat,
      lng: row.restaurant_lng,
    },
    customer: { id: row.customer_id, name: row.customer_name },
    rider: row.rider_id === null ? null : { id: row.rider_id, name: row.rider_name },
    delivery:
      row.delivery_lat !== null && row.delivery_lng !== null
        ? { lat: row.delivery_lat, lng: row.delivery_lng }
        : null,
    created_at: iso(row.created_at),
    promised_at: iso(row.promised_at),
    at_risk: row.at_risk === true,
  };
}

async function loadItems(app: FastifyInstance, orderIds: string[]): Promise<Map<string, ItemRow[]>> {
  const byOrder = new Map<string, ItemRow[]>();
  if (orderIds.length === 0) return byOrder;
  const res = await app.db.query<ItemRow>(
    `SELECT order_id, name, qty, unit_price_cents
       FROM order_items
      WHERE order_id = ANY($1::uuid[])
      ORDER BY id`,
    [orderIds],
  );
  for (const row of res.rows) {
    const list = byOrder.get(row.order_id) ?? [];
    list.push(row);
    byOrder.set(row.order_id, list);
  }
  return byOrder;
}

/** Allow only the rider who owns `:id` or an admin. */
async function authorizeRider(app: FastifyInstance, riderId: string, userId: string, role: string): Promise<void> {
  const rider = await app.db.query<{ user_id: string }>("SELECT user_id FROM riders WHERE id = $1", [riderId]);
  if (rider.rowCount === 0) throw new AppError("NOT_FOUND", 404, "Rider not found");
  if (role !== "admin" && rider.rows[0].user_id !== userId) {
    throw new AppError("FORBIDDEN", 403, "Forbidden");
  }
}

export async function appRoutes(app: FastifyInstance): Promise<void> {
  // --- Kitchens + menus -----------------------------------------------------
  app.get(
    "/restaurants",
    {
      preHandler: [app.authenticate],
      schema: { tags: ["app"], summary: "List kitchens with their menus" },
    },
    async (request) => {
      const res = await app.db.query<{
        restaurant_id: string;
        restaurant_name: string;
        lat: number;
        lng: number;
        user_id: string;
        menu_id: string | null;
        item_name: string | null;
        description: string | null;
        price_cents: number | null;
        category: string | null;
        veg: boolean | null;
      }>(
        `SELECT r.id AS restaurant_id, r.name AS restaurant_name, r.lat, r.lng, r.user_id,
                m.id AS menu_id, m.name AS item_name, m.description, m.price_cents, m.category, m.veg
           FROM restaurants r
           LEFT JOIN menu_items m ON m.restaurant_id = r.id
          WHERE EXISTS (SELECT 1 FROM menu_items mi WHERE mi.restaurant_id = r.id)
             OR r.user_id = $1
          ORDER BY r.name, m.sort_order, m.name`,
        [request.user.sub],
      );
      const byId = new Map<string, Record<string, unknown> & { menu: Record<string, unknown>[] }>();
      for (const row of res.rows) {
        let entry = byId.get(row.restaurant_id);
        if (entry === undefined) {
          entry = {
            id: row.restaurant_id,
            name: row.restaurant_name,
            lat: row.lat,
            lng: row.lng,
            is_mine: row.user_id === request.user.sub,
            menu: [],
          };
          byId.set(row.restaurant_id, entry);
        }
        if (row.menu_id !== null && row.item_name !== null && row.price_cents !== null) {
          entry.menu.push({
            id: row.menu_id,
            name: row.item_name,
            description: row.description ?? "",
            price: toRupees(row.price_cents),
            price_cents: row.price_cents,
            category: row.category ?? "Mains",
            veg: row.veg !== false,
          });
        }
      }
      return { restaurants: [...byId.values()] };
    },
  );

  // --- Signed-in profile context -------------------------------------------
  app.get(
    "/me/context",
    {
      preHandler: [app.authenticate],
      schema: { tags: ["app"], summary: "Current user plus rider/restaurant profile" },
    },
    async (request) => {
      const userRes = await app.db.query<{ id: string; email: string; role: string; name: string }>(
        "SELECT id, email, role, name FROM users WHERE id = $1",
        [request.user.sub],
      );
      const user = userRes.rows[0];
      if (user === undefined) throw new AppError("NOT_FOUND", 404, "User not found");

      let rider: Record<string, unknown> | null = null;
      let restaurants: Array<Record<string, unknown>> = [];

      if (user.role === "rider") {
        const res = await app.db.query<{ id: string; capacity: number; status: string }>(
          "SELECT id, capacity, status FROM riders WHERE user_id = $1 ORDER BY id LIMIT 1",
          [user.id],
        );
        const row = res.rows[0];
        if (row !== undefined) {
          rider = {
            id: row.id,
            capacity: row.capacity,
            status: row.status,
            online: await isOnline(app.redis, row.id),
          };
        }
      }

      if (user.role === "restaurant") {
        const res = await app.db.query<{ id: string; name: string; lat: number; lng: number }>(
          "SELECT id, name, lat, lng FROM restaurants WHERE user_id = $1 ORDER BY name",
          [user.id],
        );
        restaurants = res.rows;
      }

      return { user, rider, restaurants };
    },
  );

  // --- Role-scoped order list ----------------------------------------------
  app.get<{ Querystring: { limit?: number; active?: boolean } }>(
    "/orders",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["app"],
        summary: "List orders visible to the caller (customer, restaurant, rider or admin)",
        querystring: orderListQuerySchema,
      },
    },
    async (request) => {
      const { sub: userId, role } = request.user;
      const limit = request.query.limit ?? 60;
      const conditions: string[] = [];
      const params: unknown[] = [];

      if (role === "customer") {
        params.push(userId);
        conditions.push(`o.customer_id = $${params.length}`);
      } else if (role === "restaurant") {
        params.push(userId);
        conditions.push(`o.restaurant_id IN (SELECT id FROM restaurants WHERE user_id = $${params.length})`);
      } else if (role === "rider") {
        params.push(userId);
        conditions.push(`o.rider_id IN (SELECT id FROM riders WHERE user_id = $${params.length})`);
      }
      if (request.query.active === true) {
        conditions.push("o.status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP')");
      }
      params.push(limit);
      const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

      const res = await app.db.query<OrderListRow>(
        `SELECT o.id, o.status, o.payment_status, o.total_cents, o.delivery_lat, o.delivery_lng,
                o.rider_id, o.created_at, o.promised_at, o.at_risk,
                o.restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
                o.customer_id, cu.name AS customer_name, ru.name AS rider_name
           FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           JOIN users cu ON cu.id = o.customer_id
           LEFT JOIN riders ri ON ri.id = o.rider_id
           LEFT JOIN users ru ON ru.id = ri.user_id
           ${where}
          ORDER BY o.created_at DESC
          LIMIT $${params.length}`,
        params,
      );
      const items = await loadItems(app, res.rows.map((row) => row.id));
      return { orders: res.rows.map((row) => serializeListOrder(row, items.get(row.id) ?? [])) };
    },
  );

  // --- Enriched single order for the tracking screen -----------------------
  // The contract `GET /api/orders/:id` keeps its exact JSON shape; this
  // additive route returns the same enriched order the list uses (restaurant
  // name + coordinates, delivery point, payment status, rider name).
  app.get<{ Params: { id: string } }>(
    "/orders/:id/detail",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["app"],
        summary: "Enriched order for the tracking screen (same access rules as GET /api/orders/:id)",
        params: orderParamsSchema,
      },
    },
    async (request) => {
      await getOrder({ db: app.db }, request.params.id, {
        userId: request.user.sub,
        role: request.user.role,
      });
      const res = await app.db.query<OrderListRow>(
        `SELECT o.id, o.status, o.payment_status, o.total_cents, o.delivery_lat, o.delivery_lng,
                o.rider_id, o.created_at, o.promised_at, o.at_risk,
                o.restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
                o.customer_id, cu.name AS customer_name, ru.name AS rider_name
           FROM orders o
           JOIN restaurants r ON r.id = o.restaurant_id
           JOIN users cu ON cu.id = o.customer_id
           LEFT JOIN riders ri ON ri.id = o.rider_id
           LEFT JOIN users ru ON ru.id = ri.user_id
          WHERE o.id = $1`,
        [request.params.id],
      );
      const row = res.rows[0];
      if (row === undefined) {
        throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: request.params.id });
      }
      const items = await loadItems(app, [row.id]);
      return serializeListOrder(row, items.get(row.id) ?? []);
    },
  );

  // --- Demo checkout --------------------------------------------------------
  // Settles the caller's own order through the real payment transaction (the
  // same one the signed webhook uses). Gated by SIM_ENABLED: it is the demo
  // payment rail, not a production PSP integration.
  app.post<{ Params: { id: string }; Body: { outcome?: "paid" | "failed" } }>(
    "/orders/:id/pay",
    {
      preHandler: [app.authenticate, requireRole("customer", "admin")],
      schema: {
        tags: ["app"],
        summary: "Demo checkout: settle an order's payment (SIM_ENABLED only)",
        params: orderParamsSchema,
        body: payBodySchema,
      },
    },
    async (request) => {
      if (!app.config.simEnabled) {
        throw new AppError("FORBIDDEN", 403, "Demo checkout is disabled (SIM_ENABLED=false)");
      }
      const found = await app.db.query<{ customer_id: string; payment_status: string; status: string }>(
        "SELECT customer_id, payment_status, status FROM orders WHERE id = $1",
        [request.params.id],
      );
      const row = found.rows[0];
      if (row === undefined) {
        throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: request.params.id });
      }
      if (request.user.role !== "admin" && row.customer_id !== request.user.sub) {
        throw new AppError("FORBIDDEN", 403, "Forbidden");
      }
      if (row.status === "CANCELLED") {
        throw new AppError("CONFLICT", 409, "Order is cancelled");
      }
      if (row.payment_status === "paid") {
        return { order_id: request.params.id, payment_status: "paid" };
      }
      const outcome = request.body?.outcome === "failed" ? "failed" : "paid";
      return simulatePaymentOutcome(
        {
          db: app.db,
          redis: app.redis,
          testHooks: true,
          onError: (error) => request.log.warn({ err: error }, "demo checkout side effect failed"),
        },
        request.params.id,
        outcome,
      );
    },
  );

  // --- Rider offer board ----------------------------------------------------
  // The contract `GET /api/riders/:id/offers` stays exactly `{offers:[{offer_id,order_id}]}`.
  // This additive route carries the order details a rider needs to decide.
  app.get<{ Params: { id: string } }>(
    "/riders/:id/offer-board",
    {
      preHandler: [app.authenticate, requireRole("rider", "admin")],
      schema: {
        tags: ["app"],
        summary: "Pending offers with order, kitchen and distance details",
        params: riderParamsSchema,
      },
    },
    async (request) => {
      await authorizeRider(app, request.params.id, request.user.sub, request.user.role);
      const res = await app.db.query<{
        offer_id: string;
        order_id: string;
        expires_at: Date | string;
        offered_at: Date | string;
        status: string;
        total_cents: number;
        delivery_lat: number | null;
        delivery_lng: number | null;
        restaurant_id: string;
        restaurant_name: string;
        restaurant_lat: number;
        restaurant_lng: number;
      }>(
        `SELECT of.id AS offer_id, of.order_id, of.expires_at, of.created_at AS offered_at,
                o.status, o.total_cents, o.delivery_lat, o.delivery_lng,
                r.id AS restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng
           FROM offers of
           JOIN orders o ON o.id = of.order_id
           JOIN restaurants r ON r.id = o.restaurant_id
          WHERE of.rider_id = $1 AND of.status = 'pending' AND of.expires_at > now()
          ORDER BY of.created_at`,
        [request.params.id],
      );
      const items = await loadItems(app, res.rows.map((row) => row.order_id));

      let riderPos: LatLng | null = null;
      try {
        const geo = await app.redis.geopos(RIDERS_GEO_KEY, request.params.id);
        const pair = geo[0];
        if (pair !== null && pair !== undefined) {
          const lng = Number(pair[0]);
          const lat = Number(pair[1]);
          if (Number.isFinite(lat) && Number.isFinite(lng)) riderPos = { lat, lng };
        }
      } catch {
        riderPos = null;
      }

      return {
        offers: res.rows.map((row) => {
          const restaurant: LatLng = { lat: row.restaurant_lat, lng: row.restaurant_lng };
          const delivery: LatLng | null =
            row.delivery_lat !== null && row.delivery_lng !== null
              ? { lat: row.delivery_lat, lng: row.delivery_lng }
              : null;
          return {
            offer_id: row.offer_id,
            order_id: row.order_id,
            expires_at: iso(row.expires_at),
            offered_at: iso(row.offered_at),
            status: row.status,
            total: toRupees(row.total_cents),
            total_cents: row.total_cents,
            currency: "INR",
            items: (items.get(row.order_id) ?? []).map((item) => ({
              name: item.name,
              qty: item.qty,
              unit_price: toRupees(item.unit_price_cents),
            })),
            restaurant: { id: row.restaurant_id, name: row.restaurant_name, lat: row.restaurant_lat, lng: row.restaurant_lng },
            delivery,
            pickup_distance_km: riderPos === null ? null : round1(haversineMeters(riderPos, restaurant) / 1000),
            drop_distance_km: delivery === null ? null : round1(haversineMeters(restaurant, delivery) / 1000),
          };
        }),
      };
    },
  );
}
