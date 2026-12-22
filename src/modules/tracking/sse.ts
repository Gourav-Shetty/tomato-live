import type { ServerResponse } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { authenticate } from "../../auth/guards.js";
import { closeRedis } from "../../redis/client.js";
import { getOrder } from "../orders/service.js";
import type { OrderJson } from "../orders/serializer.js";
import { onlineKey, RIDERS_GEO_KEY, RIDERS_LAST_PING_KEY } from "../riders/presence.js";
import { orderChannel, type TrackingEvent } from "./pubsub.js";

/**
 * Server-Sent Events gateway for live order tracking.
 *
 * One Redis subscriber connection per open stream, forwarding `order:<id>`
 * messages to the client as SSE frames. The stream opens with a `snapshot`
 * (status, rider summary, current ETA), then forwards published events, and
 * sends a `ping` every 15 s so proxies keep the connection. Writes go straight
 * to the raw response and respect backpressure; closing the client
 * unsubscribes, stops the heartbeat and releases the connection.
 */

/** Heartbeat cadence; keeps proxies from closing an idle stream. */
export const SSE_PING_INTERVAL_MS = 15_000;

/** ETA model from the design: average speed plus prep or handoff buffers. */
export const AVG_SPEED_KMH = 18;
export const PREP_BUFFER_SEC = 4 * 60;
export const HANDOFF_BUFFER_SEC = 2 * 60;

const EARTH_RADIUS_KM = 6371;

/** Open tracking streams; reaches zero only after a stream's cleanup ran. */
let activeStreams = 0;

/** How many tracking streams are currently open (test/ops visibility). */
export function activeTrackingStreams(): number {
  return activeStreams;
}

/** One SSE frame: `event: <type>\ndata: <json>\n\n`. */
export function formatSse(event: TrackingEvent): string {
  const data = JSON.stringify(event.data) ?? "null";
  return `event: ${event.type}\ndata: ${data}\n\n`;
}

/**
 * Normalize one pub/sub payload into a frame event.
 *
 * Catalog events travel as `{type, data}`. Offer events published by
 * dispatch/accept/timeout still carry their fields flat next to `type`; both
 * shapes normalize here so there is one frame format on the wire.
 */
export function toTrackingEvent(payload: unknown): TrackingEvent | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  const type = record.type;
  if (typeof type !== "string" || type.length === 0) return null;

  const rest: Record<string, unknown> = { ...record };
  delete rest.type;
  if ("data" in rest && Object.keys(rest).length === 1) {
    return { type, data: rest.data };
  }
  return { type, data: rest };
}

/**
 * Authenticate a stream request from `Authorization: Bearer` or `?token=`
 * (EventSource cannot set headers). The Authorization header wins when both
 * are present.
 */
export async function authenticateStream(request: FastifyRequest): Promise<void> {
  if (request.headers.authorization === undefined) {
    const token = (request.query as { token?: unknown }).token;
    if (typeof token === "string" && token.length > 0) {
      request.headers.authorization = `Bearer ${token}`;
    }
  }
  await authenticate(request);
}

/** A lat/lng pair in the units every helper here expects. */
export type Point = { lat: number; lng: number };

/** Great-circle distance in kilometers between two points. */
export function haversineKm(a: Point, b: Point): number {
  const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * ETA in seconds for one order, straight-line distance over the average speed
 * plus the prep buffer before pickup or the handoff buffer after it. `null`
 * when there is nothing to estimate from (no rider position, no target).
 */
export function computeEtaSeconds(input: {
  status: string;
  rider: Point | null;
  restaurant: Point;
  delivery: Point | null;
}): number | null {
  const { status, rider, restaurant, delivery } = input;
  if (status === "DELIVERED") return 0;
  if (status === "CANCELLED" || rider === null) return null;

  const pickedUp = status === "PICKED_UP";
  const target = pickedUp ? delivery : restaurant;
  if (target === null) return null;

  const travelSec = (haversineKm(rider, target) / AVG_SPEED_KMH) * 3600;
  return Math.round(travelSec + (pickedUp ? HANDOFF_BUFFER_SEC : PREP_BUFFER_SEC));
}

/** Rider fields the snapshot exposes. */
export type RiderSummary = {
  id: string;
  name: string | null;
  online: boolean;
  lat: number | null;
  lng: number | null;
  /** Time of the last location ping, ISO 8601. */
  at: string | null;
};

/** Read the rider's identity, presence and last known position. */
async function loadRiderSummary(app: FastifyInstance, riderId: string): Promise<RiderSummary> {
  const rider = await app.db.query<{ name: string }>(
    `SELECT u.name FROM riders r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
    [riderId],
  );
  const [position, online, lastPing] = await Promise.all([
    app.redis.geopos(RIDERS_GEO_KEY, riderId),
    app.redis.exists(onlineKey(riderId)),
    app.redis.zscore(RIDERS_LAST_PING_KEY, riderId),
  ]);

  // GEO coordinates come back as [longitude, latitude] strings.
  const geo = position[0] ?? null;
  const lng = geo === null ? null : Number(geo[0]);
  const lat = geo === null ? null : Number(geo[1]);

  return {
    id: riderId,
    name: rider.rows[0]?.name ?? null,
    online: online === 1,
    lat: lat !== null && Number.isFinite(lat) ? lat : null,
    lng: lng !== null && Number.isFinite(lng) ? lng : null,
    at: lastPing === null ? null : new Date(Number(lastPing)).toISOString(),
  };
}

/** The `snapshot` payload: order status, rider summary and current ETA. */
export async function buildSnapshot(
  app: FastifyInstance,
  order: OrderJson,
): Promise<Record<string, unknown>> {
  const coords = await app.db.query<{
    restaurant_lat: number;
    restaurant_lng: number;
    delivery_lat: number | null;
    delivery_lng: number | null;
  }>(
    `SELECT r.lat AS restaurant_lat, r.lng AS restaurant_lng,
            o.delivery_lat, o.delivery_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.id = $1`,
    [order.id],
  );
  const row = coords.rows[0];
  const rider = order.rider_id === null ? null : await loadRiderSummary(app, order.rider_id);

  const riderPoint: Point | null =
    rider !== null && rider.lat !== null && rider.lng !== null
      ? { lat: rider.lat, lng: rider.lng }
      : null;
  const restaurant: Point | null = row
    ? { lat: row.restaurant_lat, lng: row.restaurant_lng }
    : null;
  const delivery: Point | null =
    row && row.delivery_lat !== null && row.delivery_lng !== null
      ? { lat: row.delivery_lat, lng: row.delivery_lng }
      : null;

  return {
    order_id: order.id,
    status: order.status,
    rider,
    eta_seconds:
      restaurant === null
        ? null
        : computeEtaSeconds({ status: order.status, rider: riderPoint, restaurant, delivery }),
  };
}

/** Headers every SSE proxy needs to see to stop buffering the stream. */
const SSE_HEADERS = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
} as const;

/**
 * Write one frame, waiting for `drain` when the socket buffer is full so a
 * slow client is not buffered without bound. Resolves on close too, so a
 * disconnected client never leaves the wait pending.
 */
function writeFrame(raw: ServerResponse, frame: string): Promise<void> {
  if (raw.writableEnded || raw.destroyed) return Promise.resolve();
  if (raw.write(frame)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      raw.off("drain", done);
      raw.off("close", done);
      resolve();
    };
    raw.once("drain", done);
    raw.once("close", done);
  });
}

/**
 * Handler for `GET /api/orders/:id/track`.
 *
 * Authorization is exactly `GET /api/orders/:id` (customer owner, restaurant
 * owner, assigned rider, admin), resolved before any streaming starts so
 * refusals are ordinary JSON errors. Afterwards the reply is hijacked and the
 * stream owns the socket.
 */
export async function handleOrderTrack(
  app: FastifyInstance,
  request: FastifyRequest<{ Params: { id: string } }>,
  reply: FastifyReply,
): Promise<void> {
  const order = await getOrder({ db: app.db }, request.params.id, {
    userId: request.user.sub,
    role: request.user.role,
  });

  const subscriber: Redis = app.redis.duplicate();
  subscriber.on("error", (error: Error) => {
    request.log.warn({ err: error }, "tracking subscriber error");
  });

  // Frames that arrive before the snapshot is written are buffered and
  // flushed right after it, so subscribing first loses no event.
  let ready = false;
  let closed = false;
  const buffered: string[] = [];
  let pending: Promise<void> = Promise.resolve();

  const send = (frame: string): void => {
    if (closed) return;
    if (!ready) {
      buffered.push(frame);
      return;
    }
    pending = pending.then(() => writeFrame(reply.raw, frame)).catch(() => undefined);
  };

  subscriber.on("message", (_channel: string, message: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    const event = toTrackingEvent(parsed);
    if (event !== null) send(formatSse(event));
  });
  try {
    await subscriber.subscribe(orderChannel(order.id));
  } catch (error) {
    await closeRedis(subscriber);
    throw error;
  }

  let snapshot: string;
  try {
    snapshot = formatSse({ type: "snapshot", data: await buildSnapshot(app, order) });
  } catch (error) {
    await closeRedis(subscriber);
    throw error;
  }

  reply.hijack();
  const raw = reply.raw;
  activeStreams += 1;

  const ping = setInterval(() => send(formatSse({ type: "ping", data: {} })), SSE_PING_INTERVAL_MS);

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      closed = true;
      clearInterval(ping);
      if (!raw.writableEnded) raw.end();
      try {
        await subscriber.unsubscribe();
      } catch {
        // Connection already gone; closing the client below still releases it.
      }
      await closeRedis(subscriber);
      activeStreams -= 1;
    })();
    return cleanupPromise;
  };

  // The client may have disconnected while the snapshot was being built, in
  // which case its close event is already gone and only this check sees it.
  if (raw.destroyed || request.raw.destroyed) {
    await cleanup();
    return;
  }

  // No compression plugin is registered on the app, so nothing can compress
  // this route's output; these are the headers proxies need instead.
  raw.writeHead(200, SSE_HEADERS);
  raw.flushHeaders();
  raw.setTimeout(0);

  ready = true;
  send(snapshot);
  for (const frame of buffered.splice(0)) send(frame);

  // request.raw covers a disconnecting client on every Node version; the
  // response events cover sockets destroyed by the server or a proxy.
  request.raw.once("close", () => void cleanup());
  raw.once("close", () => void cleanup());
  raw.once("error", () => void cleanup());
}
