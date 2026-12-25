import type { Redis } from "ioredis";

/**
 * Redis Pub/Sub for live tracking.
 *
 * One mechanism for every notification: per-order and per-rider channels
 * carrying JSON events. The SSE gateway subscribes to `order:<id>`; anything
 * that needs a rider's attention uses `rider:<id>`. Publishers are fire and
 * forget by design: the state change is already committed in Postgres, so a
 * lost notification must never fail the request.
 */

/** One event on a tracking channel. */
export type TrackingEvent = { type: string; data: unknown };

/** Channel the SSE gateway for one order subscribes to. */
export function orderChannel(orderId: string): string {
  return `order:${orderId}`;
}

/** Channel carrying events addressed to one rider. */
export function riderChannel(riderId: string): string {
  return `rider:${riderId}`;
}

/** Global channel powering the /ops God-View: every outbox event lands here. */
export const OPS_LIVE_CHANNEL = "ops:live-stream";

/**
 * Publish one JSON payload to several channels in a single Redis pipeline.
 *
 * Shared by dispatch, accept, timeout and the tracking publishers so every
 * producer speaks the same pub/sub mechanism the SSE layer reads. Failures go
 * to `onError` and are never thrown: the database change is already
 * committed, so a lost notification must not fail the request.
 */
export async function publishEvent(
  redis: Redis,
  channels: string[],
  payload: Record<string, unknown>,
  onError?: (error: unknown) => void,
): Promise<void> {
  const message = JSON.stringify(payload);
  try {
    const pipeline = redis.pipeline();
    for (const channel of channels) pipeline.publish(channel, message);
    const results = await pipeline.exec();
    if (results) {
      for (const [error] of results) {
        if (error) throw error;
      }
    }
  } catch (error) {
    onError?.(error);
  }
}

/**
 * Publish one catalog event `{type, data}` on `order:<orderId>`.
 *
 * The envelope is the authoritative shape for tracking events (`snapshot`,
 * `status`, `rider_location`, `eta`, `ping`); the SSE gateway also tolerates
 * the older flat payloads still sent by offer publishers.
 */
export async function publishOrderEvent(
  redis: Redis,
  orderId: string,
  event: TrackingEvent,
  onError?: (error: unknown) => void,
): Promise<void> {
  await publishEvent(
    redis,
    [orderChannel(orderId)],
    { type: event.type, data: event.data },
    onError,
  );
}

/** Publish one catalog event `{type, data}` on `rider:<riderId>`. */
export async function publishRiderEvent(
  redis: Redis,
  riderId: string,
  event: TrackingEvent,
  onError?: (error: unknown) => void,
): Promise<void> {
  await publishEvent(
    redis,
    [riderChannel(riderId)],
    { type: event.type, data: event.data },
    onError,
  );
}
