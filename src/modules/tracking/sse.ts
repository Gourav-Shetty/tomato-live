import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { authenticate } from "../../auth/guards.js";
import { closeRedis } from "../../redis/client.js";
import { getOrder } from "../orders/service.js";
import type { OrderJson, OrderRow } from "../orders/serializer.js";
import { onlineKey, RIDERS_GEO_KEY, RIDERS_LAST_PING_KEY } from "../riders/presence.js";
import {
  AVG_SPEED_KMH,
  HANDOFF_BUFFER_SEC,
  haversineMeters,
  PREP_BUFFER_SEC,
} from "./eta.js";
import { estimateEtaWithOsrm, osrmConfigFrom } from "./osrm.js";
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

/** ETA model constants live in `eta.ts`; re-exported so existing importers keep working. */
export { AVG_SPEED_KMH, HANDOFF_BUFFER_SEC, PREP_BUFFER_SEC };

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
  return haversineMeters(a, b) / 1000;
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

/** The order row the snapshot query returns, with its ETA inputs. */
type SnapshotRow = OrderRow & {
  restaurant_lat: number;
  restaurant_lng: number;
  /** Active deliveries sharing this order's batch group (0 when unassigned). */
  batch_size: number;
};

/** The `snapshot` payload: order status, rider summary and current ETA. */
export async function buildSnapshot(
  app: FastifyInstance,
  order: OrderJson,
): Promise<Record<string, unknown>> {
  // One query for everything the ETA needs, including the batch size: the
  // same window-free count the live `eta` events derive from deliveries.
  const coords = await app.db.query<SnapshotRow>(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.status, o.total_cents,
            o.delivery_lat, o.delivery_lng, o.rider_id, o.created_at,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng,
            (SELECT count(*)::int
               FROM deliveries d
              WHERE d.rider_id = o.rider_id
                AND d.status IN ('assigned', 'picked_up')
                AND d.batch_group_id IS NOT DISTINCT FROM (
                  SELECT mine.batch_group_id
                    FROM deliveries mine
                   WHERE mine.order_id = o.id
                )) AS batch_size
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

  let etaSeconds: number | null = null;
  let etaBreakdown: unknown = null;
  if (row !== undefined) {
    const restaurant: Point = { lat: row.restaurant_lat, lng: row.restaurant_lng };
    // Delivery coordinates are set on creation; fall back to the restaurant
    // so a malformed order still gets a usable estimate instead of null.
    const customer: Point =
      row.delivery_lat !== null && row.delivery_lng !== null
        ? { lat: row.delivery_lat, lng: row.delivery_lng }
        : restaurant;
    const estimate = await estimateEtaWithOsrm(
      { redis: app.redis, osrm: osrmConfigFrom(app.config) },
      {
        order: row,
        rider: riderPoint,
        restaurant,
        customer,
        now: new Date(),
        batchStops: Math.max(0, row.batch_size - 1),
      },
    );
    etaSeconds = estimate.eta_seconds;
    etaBreakdown = estimate.breakdown;
  }

  return {
    order_id: order.id,
    status: order.status,
    rider,
    eta_seconds: etaSeconds,
    eta_breakdown: etaBreakdown,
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
 * Minimal writable surface the SSE writer needs. `ServerResponse` satisfies
 * it; tests use a fake that can stall on purpose.
 */
export type FrameSink = {
  write(chunk: string): boolean;
  once(event: "drain" | "close", listener: () => void): unknown;
  off(event: "drain" | "close", listener: () => void): unknown;
  readonly writableEnded?: boolean;
  readonly destroyed?: boolean;
};

/**
 * Write one frame, waiting for `drain` when the socket buffer is full so a
 * slow client is not buffered without bound. Resolves on close too, so a
 * disconnected client never leaves the wait pending.
 */
function writeFrame(sink: FrameSink, frame: string): Promise<void> {
  if (sink.writableEnded || sink.destroyed) return Promise.resolve();
  if (sink.write(frame)) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      sink.off("drain", done);
      sink.off("close", done);
      resolve();
    };
    sink.once("drain", done);
    sink.once("close", done);
  });
}

/** Frame types where only the latest one matters to the client. */
const COALESCIBLE_FRAME_TYPES = new Set(["status", "eta", "rider_location"]);

/** Frame types that may never be dropped. */
const CRITICAL_FRAME_TYPES = new Set(["snapshot"]);

/** Hard cap on frames waiting for one stream. */
export const FRAME_QUEUE_CAPACITY = 16;

/** One SSE frame waiting to be written. */
export type QueuedFrame = { type: string; frame: string };

/** Bounded per-stream frame buffer. */
export type FrameQueue = {
  push(type: string, frame: string): void;
  shift(): QueuedFrame | undefined;
  size(): number;
  clear(): void;
};

/**
 * A bounded queue for one stream's pending frames.
 *
 * A client that stops reading must not grow memory without limit, so the
 * queue keeps at most `capacity` frames: the `snapshot` is never dropped, only
 * the latest frame of each coalescible type (`status`, `eta`,
 * `rider_location`) and of `ping` is kept, and under pressure pings go first
 * followed by the oldest non-critical frame.
 */
export function createFrameQueue(capacity: number = FRAME_QUEUE_CAPACITY): FrameQueue {
  const frames: QueuedFrame[] = [];
  const cap = Math.max(1, capacity);

  const removeOldest = (predicate: (queued: QueuedFrame) => boolean): void => {
    const index = frames.findIndex(predicate);
    if (index >= 0) frames.splice(index, 1);
  };

  return {
    push(type, frame) {
      if (type === "snapshot") {
        // The snapshot opens the stream even when events were queued first.
        frames.unshift({ type, frame });
      } else {
        if (COALESCIBLE_FRAME_TYPES.has(type) || type === "ping") {
          removeOldest((queued) => queued.type === type);
        }
        frames.push({ type, frame });
      }
      while (frames.length > cap) {
        // Keep-alives go first - they are the only frame a client never
        // needs - then the oldest non-critical frame.
        let index = frames.findIndex((queued) => queued.type === "ping");
        if (index < 0) {
          index = frames.findIndex((queued) => !CRITICAL_FRAME_TYPES.has(queued.type));
        }
        if (index < 0) break;
        frames.splice(index, 1);
      }
    },
    shift: () => frames.shift(),
    size: () => frames.length,
    clear() {
      frames.length = 0;
    },
  };
}

/** Drains a bounded frame queue into a sink, honoring backpressure. */
export type SseWriter = {
  /** Queue a frame; it is written as soon as the sink can take it. */
  send(type: string, frame: string): void;
  /** Begin writing; frames sent earlier stay queued until then. */
  start(): void;
  /** Frames currently waiting (never more than the queue capacity). */
  pending(): number;
  /** Resolves once the queue is empty and no write is in flight. */
  idle(): Promise<void>;
  /** Stop accepting frames and discard what is queued. */
  close(): void;
};

/**
 * Create the per-stream writer: one write in flight at a time, everything
 * else in the bounded queue. This is what keeps a stalled client from turning
 * the promise chain into an unbounded buffer.
 */
export function createSseWriter(
  sink: FrameSink,
  capacity: number = FRAME_QUEUE_CAPACITY,
): SseWriter {
  const queue = createFrameQueue(capacity);
  let started = false;
  let writing = false;
  let closed = false;
  let idleWaiters: Array<() => void> = [];

  const settleIdle = (): void => {
    if (writing || queue.size() > 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };

  const flush = async (): Promise<void> => {
    if (!started || writing || closed) return;
    writing = true;
    try {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        await writeFrame(sink, next.frame);
        if (closed) return;
      }
    } finally {
      writing = false;
      settleIdle();
    }
  };

  return {
    send(type, frame) {
      if (closed) return;
      queue.push(type, frame);
      void flush();
    },
    start() {
      started = true;
      void flush();
    },
    pending: () => queue.size(),
    idle: () =>
      writing || queue.size() > 0
        ? new Promise<void>((resolve) => idleWaiters.push(resolve))
        : Promise.resolve(),
    close() {
      closed = true;
      queue.clear();
      const waiters = idleWaiters;
      idleWaiters = [];
      for (const resolve of waiters) resolve();
    },
  };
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
  const order = await getOrder({ db: app.db, redis: app.redis }, request.params.id, {
    userId: request.user.sub,
    role: request.user.role,
  });

  const subscriber: Redis = app.redis.duplicate();
  subscriber.on("error", (error: Error) => {
    request.log.warn({ err: error }, "tracking subscriber error");
  });

  // One write in flight at a time; anything arriving meanwhile waits in the
  // bounded queue, so a client that stops reading cannot grow memory without
  // limit. The writer does not touch the socket until `start()`.
  const writer = createSseWriter(reply.raw);

  subscriber.on("message", (_channel: string, message: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    const event = toTrackingEvent(parsed);
    if (event !== null) writer.send(event.type, formatSse(event));
  });
  try {
    await subscriber.subscribe(orderChannel(order.id));
  } catch (error) {
    writer.close();
    await closeRedis(subscriber);
    throw error;
  }

  let snapshot: string;
  try {
    snapshot = formatSse({ type: "snapshot", data: await buildSnapshot(app, order) });
  } catch (error) {
    writer.close();
    await closeRedis(subscriber);
    throw error;
  }

  reply.hijack();
  const raw = reply.raw;
  activeStreams += 1;

  const ping = setInterval(
    () => writer.send("ping", formatSse({ type: "ping", data: {} })),
    SSE_PING_INTERVAL_MS,
  );

  let cleanupPromise: Promise<void> | null = null;
  const cleanup = (): Promise<void> => {
    cleanupPromise ??= (async () => {
      clearInterval(ping);
      writer.close();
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

  // The snapshot is queued at the front, ahead of any event that arrived
  // while it was being built, then the writer starts draining.
  writer.send("snapshot", snapshot);
  writer.start();

  // request.raw covers a disconnecting client on every Node version; the
  // response events cover sockets destroyed by the server or a proxy.
  request.raw.once("close", () => void cleanup());
  raw.once("close", () => void cleanup());
  raw.once("error", () => void cleanup());
}
