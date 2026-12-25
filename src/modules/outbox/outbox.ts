import type { Pool, PoolClient } from "pg";
import type { Redis } from "ioredis";
import { OPS_LIVE_CHANNEL, orderChannel, riderChannel } from "../tracking/pubsub.js";

/**
 * Transactional outbox.
 *
 * State changes stage their events in `outbox_events` inside the same Postgres
 * transaction; a relay drains unpublished rows in id order and publishes them
 * to Redis (per-order / per-rider channels and the global `ops:live-stream`).
 * A Redis blip therefore delays an event instead of losing it, and the
 * deterministic `event_id` makes re-staging a no-op.
 */

/** One unpublished row as the relay reads it. */
export type OutboxRow = { id: string; topic: string; payload: Record<string, unknown> };

/** Publishes one staged event; throwing keeps the row unpublished for retry. */
export type OutboxPublisher = (topic: string, payload: Record<string, unknown>) => Promise<void>;

/** What draining needs: Postgres, a publisher and tuning. */
export type DrainDeps = {
  db: Pool;
  publish: OutboxPublisher;
  lockName?: string;
  batchSize?: number;
};

/** Default advisory lock name: one relay per database. */
export const OUTBOX_LOCK_NAME = "tomato-live-outbox";
/** Default batch size per drain. */
export const OUTBOX_BATCH_SIZE = 100;

/**
 * Stage one event inside the caller's transaction.
 *
 * `event_id` is deterministic (`<orderId>:<eventType>[:<subId>]`), so a
 * retried action stages nothing new (`ON CONFLICT DO NOTHING`).
 */
export async function stageEvent(
  client: PoolClient,
  topic: string,
  eventId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO outbox_events (event_id, topic, payload)
     VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (event_id) DO NOTHING`,
    [eventId, topic, JSON.stringify(payload)],
  );
}

/** Publish several different messages in one Redis pipeline; throws on failure. */
async function publishMany(
  redis: Redis,
  messages: Array<{ channel: string; payload: Record<string, unknown> }>,
): Promise<void> {
  const pipeline = redis.pipeline();
  for (const message of messages) {
    pipeline.publish(message.channel, JSON.stringify(message.payload));
  }
  const results = await pipeline.exec();
  if (results) {
    for (const [error] of results) {
      if (error) throw error;
    }
  }
}

/**
 * Publish one outbox event to the Redis channels its topic addresses.
 *
 * Order/rider channels keep the exact payload shapes the SSE gateway and the
 * existing tests expect; the global `ops:live-stream` channel always receives
 * a uniform `{type, data, at}` envelope for the /ops God-View.
 */
export async function publishOutboxEvent(
  redis: Redis,
  topic: string,
  payload: Record<string, unknown>,
  onError?: (error: unknown) => void,
): Promise<void> {
  const orderId = typeof payload.order_id === "string" ? payload.order_id : null;
  const riderId = typeof payload.rider_id === "string" ? payload.rider_id : null;
  const at = new Date().toISOString();
  const ops = (type: string): { channel: string; payload: Record<string, unknown> } => ({
    channel: OPS_LIVE_CHANNEL,
    payload: { type, data: payload, at },
  });

  try {
    switch (topic) {
      case "order.status": {
        const data = { order_id: orderId, status: payload.status, at: payload.at ?? at };
        const messages = [ops("order.status")];
        if (orderId !== null) messages.unshift({ channel: orderChannel(orderId), payload: { type: "status", data } });
        await publishMany(redis, messages);
        return;
      }
      case "offer.created": {
        const flat = { type: "offer_created", ...payload };
        const messages = [ops("offer.created")];
        if (orderId !== null) messages.unshift({ channel: orderChannel(orderId), payload: flat });
        if (riderId !== null) messages.push({ channel: riderChannel(riderId), payload: flat });
        await publishMany(redis, messages);
        return;
      }
      case "offer.accepted": {
        const flat = { type: "offer_accepted", ...payload };
        const messages = [ops("offer.accepted")];
        if (orderId !== null) messages.unshift({ channel: orderChannel(orderId), payload: flat });
        if (riderId !== null) messages.push({ channel: riderChannel(riderId), payload: flat });
        await publishMany(redis, messages);
        return;
      }
      case "rider.assigned": {
        const flat = { type: "rider_assigned", ...payload };
        const messages = [ops("rider.assigned")];
        if (orderId !== null) messages.unshift({ channel: orderChannel(orderId), payload: flat });
        await publishMany(redis, messages);
        return;
      }
      case "offer.expired": {
        const flat = { type: "offer_expired", ...payload };
        const messages = [ops("offer.expired")];
        if (orderId !== null) messages.unshift({ channel: orderChannel(orderId), payload: flat });
        if (riderId !== null) messages.push({ channel: riderChannel(riderId), payload: flat });
        await publishMany(redis, messages);
        return;
      }
      case "payment.paid": {
        const messages = [ops("payment.paid")];
        if (orderId !== null) {
          messages.unshift({
            channel: orderChannel(orderId),
            payload: { type: "order_paid", data: { order_id: orderId, payment_status: "paid" } },
          });
        }
        await publishMany(redis, messages);
        return;
      }
      case "order.ready": {
        await publishMany(redis, [ops("order.ready")]);
        return;
      }
      case "order.event": {
        // Generic order-channel event: payload carries `type` and `data`.
        const type = typeof payload.type === "string" ? payload.type : "order_event";
        const messages = [ops(type)];
        if (orderId !== null) {
          messages.unshift({ channel: orderChannel(orderId), payload: { type, data: payload.data ?? payload } });
        }
        await publishMany(redis, messages);
        return;
      }
      default: {
        // Generic ops event: the payload carries its own `type`.
        const type = typeof payload.type === "string" ? payload.type : topic;
        await publishMany(redis, [ops(type)]);
      }
    }
  } catch (error) {
    onError?.(error);
    throw error;
  }
}

/**
 * Drain one batch of unpublished outbox rows in id order.
 *
 * One transaction: a transaction-scoped advisory lock makes sure only one
 * relay instance publishes at a time; rows are read `FOR UPDATE SKIP LOCKED`
 * in id order; the first publish failure records `attempts`/`last_error` and
 * stops the batch so a later event never overtakes an earlier one. Returns the
 * number of rows published.
 */
export async function drainOutboxOnce(deps: DrainDeps): Promise<number> {
  const lockName = deps.lockName ?? OUTBOX_LOCK_NAME;
  const batchSize = deps.batchSize ?? OUTBOX_BATCH_SIZE;
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    const lock = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      [lockName],
    );
    if (lock.rows[0]?.locked !== true) {
      await client.query("COMMIT");
      return 0;
    }

    const rows = await client.query<OutboxRow>(
      `SELECT id, topic, payload
         FROM outbox_events
        WHERE published_at IS NULL
        ORDER BY id
        LIMIT $1
        FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );

    const published: string[] = [];
    for (const row of rows.rows) {
      try {
        await deps.publish(row.topic, row.payload);
        published.push(String(row.id));
      } catch (error) {
        await client.query(
          "UPDATE outbox_events SET attempts = attempts + 1, last_error = $2 WHERE id = $1",
          [row.id, error instanceof Error ? error.message : String(error)],
        );
        break;
      }
    }
    if (published.length > 0) {
      await client.query(
        "UPDATE outbox_events SET published_at = now() WHERE id = ANY($1::bigint[])",
        [published],
      );
    }
    await client.query("COMMIT");
    return published.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Options for the background relay. */
export type OutboxRelayOptions = DrainDeps & {
  intervalMs?: number;
  onError?: (error: unknown) => void;
};

/**
 * Background relay: drains the outbox on an interval and immediately when
 * `kick()` is called after a commit. A full batch loops again right away.
 */
export class OutboxRelay {
  private timer: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;
  private kicked = false;
  private stopped = true;
  private looping = false;

  constructor(private readonly options: OutboxRelayOptions) {}

  /** Drain one batch now. */
  async drainOnce(): Promise<number> {
    return drainOutboxOnce(this.options);
  }

  /** Wake the relay: a new event was staged. */
  kick(): void {
    this.kicked = true;
    this.wake?.();
  }

  /** Start the background loop (idempotent). */
  start(): void {
    if (this.looping) return;
    this.stopped = false;
    this.looping = true;
    void this.loop();
  }

  /** Stop the loop after the current batch. */
  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timer = null;
        this.wake = null;
        resolve();
      }, ms);
      timer.unref?.();
      this.timer = timer;
      this.wake = () => {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        this.wake = null;
        resolve();
      };
    });
  }

  private async loop(): Promise<void> {
    const intervalMs = this.options.intervalMs ?? 500;
    const batchSize = this.options.batchSize ?? OUTBOX_BATCH_SIZE;
    try {
      while (!this.stopped) {
        let published = 0;
        try {
          published = await this.drainOnce();
        } catch (error) {
          this.options.onError?.(error);
        }
        if (this.stopped) break;
        const wasKicked = this.kicked;
        this.kicked = false;
        if (published >= batchSize || (wasKicked && published > 0)) continue;
        await this.sleep(intervalMs);
      }
    } finally {
      this.looping = false;
    }
  }
}

/** The relay registered by the server process, if any. */
let activeRelay: OutboxRelay | null = null;

/** Register (or clear) the process-wide relay that `notifyOutbox` kicks. */
export function setActiveOutboxRelay(relay: OutboxRelay | null): void {
  activeRelay = relay;
}

/**
 * Tell the outbox something was staged.
 *
 * In the server a background relay is registered: kick it and return. In
 * tests and one-off scripts without a relay the pending rows are drained
 * immediately with the caller's Redis, so events still arrive synchronously
 * after commit.
 */
export async function notifyOutbox(deps: {
  db: Pool;
  redis?: Redis;
  onError?: (error: unknown) => void;
}): Promise<void> {
  const relay = activeRelay;
  if (relay) {
    relay.kick();
    return;
  }
  if (!deps.redis) return;
  const redis = deps.redis;
  try {
    await drainOutboxOnce({
      db: deps.db,
      publish: (topic, payload) => publishOutboxEvent(redis, topic, payload, deps.onError),
    });
  } catch (error) {
    deps.onError?.(error);
  }
}
