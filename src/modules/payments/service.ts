import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { AppError } from "../../errors.js";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { appendTimelineEvent } from "../orders/timeline.js";
import { verifySignature } from "./signature.js";

/** Payment event delivered by the provider webhook. */
export type PaymentWebhookEvent = {
  /** Provider event id, the idempotency key for processing. */
  id: string;
  /** Provider event type, e.g. `payment.succeeded`. */
  type: string;
  data: {
    /** Order the payment belongs to. */
    order_id: string;
    /** Amount in minor units (paise), as the provider reports it. */
    amount: number;
  };
};

/** External resources processing needs; supplied by the route. */
export type ProcessWebhookDeps = {
  db: Pool;
  /** Shared HMAC secret from configuration; never logged. */
  webhookSecret: string;
  /** Redis for the post-commit `order_paid` notification; skipped without it. */
  redis?: Redis;
  /** Current time in seconds, injected so the replay window is testable. */
  nowSec?: number;
  /** Receives post-commit publish failures; they never fail the request. */
  onError?: (error: unknown) => void;
};

/** Ack body the provider sees; errors use the contract error envelope instead. */
export type ProcessWebhookBody = { received?: true; duplicate?: true; ignored?: true };

export type ProcessWebhookResult = { status: number; body: ProcessWebhookBody };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether the provider's `amount` corresponds to the order total.
 *
 * The brief does not pin the provider's unit, so all three readings are
 * accepted (R14): paise (`total_cents`), rupees (`total_cents / 100`), or any
 * value that rounds to the total when converted to paise. Anything else is a
 * mismatch and must not mark the order paid.
 */
export function amountMatches(order: { total_cents: number }, amount: number): boolean {
  return (
    amount === order.total_cents ||
    amount === order.total_cents / 100 ||
    Math.round(amount * 100) === order.total_cents
  );
}

/**
 * Parse a webhook body that has already passed signature verification.
 *
 * Anything malformed is a client error with the contract envelope; the raw
 * bytes are never echoed back.
 */
export function parseWebhookEvent(rawBody: Buffer): PaymentWebhookEvent {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new AppError("VALIDATION_ERROR", 400, "Webhook body is not valid JSON");
  }

  // The brief pins `amount` as a number, but providers sometimes send a
  // numeric string; coerce it before the shape check (a non-numeric string
  // becomes NaN and is rejected below).
  const rawAmount =
    isRecord(payload) && isRecord(payload.data) ? payload.data.amount : undefined;
  const amount =
    typeof rawAmount === "string" && rawAmount.trim() !== "" ? Number(rawAmount) : rawAmount;

  if (
    !isRecord(payload) ||
    typeof payload.id !== "string" ||
    payload.id.length === 0 ||
    typeof payload.type !== "string" ||
    !isRecord(payload.data) ||
    typeof payload.data.order_id !== "string" ||
    typeof amount !== "number" ||
    !Number.isFinite(amount)
  ) {
    throw new AppError("VALIDATION_ERROR", 400, "Webhook body does not match the payment event shape");
  }

  return {
    id: payload.id,
    type: payload.type,
    data: { order_id: payload.data.order_id, amount },
  };
}

/** What one transaction did: a new payment effect, or an already-seen event. */
type ApplyOutcome = "processed" | "duplicate";

/**
 * The idempotent payment effect, in one transaction.
 *
 * The `webhook_events` unique index is the idempotency guard: a replay's
 * `ON CONFLICT DO NOTHING` inserts nothing and returns `duplicate` without
 * touching payments or the order. Order lookup and amount check run inside
 * the same transaction, so a rejected event rolls back its event row and a
 * corrected retry with the same provider event id can still succeed.
 */
async function applyPaymentSucceeded(
  deps: ProcessWebhookDeps,
  event: PaymentWebhookEvent,
  signatureTimestamp: number,
  rawBody: Buffer,
): Promise<ApplyOutcome> {
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");

    const inserted = await client.query(
      `INSERT INTO webhook_events (provider_event_id, signature_t, payload_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (provider_event_id) DO NOTHING`,
      [
        event.id,
        signatureTimestamp,
        createHash("sha256").update(rawBody).digest("hex"),
      ],
    );
    if (inserted.rowCount === 0) {
      await client.query("COMMIT");
      return "duplicate";
    }

    const orderId = event.data.order_id;
    // A non-UUID can never be an order id; answering NOT_FOUND keeps the
    // Postgres uuid column from turning it into a 500.
    const order = UUID_PATTERN.test(orderId)
      ? await client.query<{ total_cents: number; payment_status: string }>(
          "SELECT total_cents, payment_status FROM orders WHERE id = $1 FOR UPDATE",
          [orderId],
        )
      : null;
    if (!order || order.rowCount === 0) {
      throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
    }

    const { total_cents } = order.rows[0];
    if (!amountMatches({ total_cents }, event.data.amount)) {
      throw new AppError("CONFLICT", 400, "Payment amount does not match the order total", {
        order_id: orderId,
        expected_cents: total_cents,
        received: event.data.amount,
      });
    }

    await client.query(
      `INSERT INTO payments (order_id, provider_event_id, amount_cents, status, raw_payload)
       VALUES ($1, $2, $3, 'paid', $4)`,
      [orderId, event.id, total_cents, JSON.stringify(event)],
    );
    // Guarded update: a different event id for an already-paid order records
    // the payment but changes nothing else.
    await client.query(
      `UPDATE orders
          SET payment_status = 'paid', updated_at = now()
        WHERE id = $1 AND payment_status != 'paid'`,
      [orderId],
    );

    // Audit timeline + outbox event in the same transaction as the payment.
    await appendTimelineEvent(client, orderId, "payment_paid", {
      provider_event_id: event.id,
      amount_cents: total_cents,
    });
    await stageEvent(client, "payment.paid", `${orderId}:payment.paid`, {
      order_id: orderId,
      provider_event_id: event.id,
      amount_cents: total_cents,
    });

    await client.query("COMMIT");
    return "processed";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Verify, parse and process one webhook delivery.
 *
 * Only `payment.succeeded` has an effect; every other type is acknowledged
 * and ignored. The route maps thrown `AppError`s to the contract envelope:
 * 400 INVALID_SIGNATURE / STALE_TIMESTAMP / CONFLICT, 404 NOT_FOUND.
 */
export async function processWebhook(
  deps: ProcessWebhookDeps,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): Promise<ProcessWebhookResult> {
  const verified = verifySignature({
    secret: deps.webhookSecret,
    header: signatureHeader,
    rawBody,
    nowSec: deps.nowSec ?? Math.floor(Date.now() / 1000),
  });
  if (!verified.ok) {
    throw new AppError(
      verified.code,
      400,
      verified.code === "STALE_TIMESTAMP"
        ? "Webhook timestamp is outside the replay window"
        : "Invalid webhook signature",
    );
  }

  // Only after verification: never JSON.parse attacker-controlled bytes.
  const event = parseWebhookEvent(rawBody);
  if (event.type !== "payment.succeeded") {
    return { status: 200, body: { ignored: true } };
  }

  const outcome = await applyPaymentSucceeded(deps, event, verified.timestamp, rawBody);
  if (outcome === "duplicate") {
    return { status: 200, body: { received: true, duplicate: true } };
  }

  // Committed: publish the staged outbox event to the tracking stream. A lost
  // notification (or no Redis in a unit context) never changes the response;
  // the payment is durable.
  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
  return { status: 200, body: { received: true } };
}

/** What the guarded payment test hook needs. */
export type SimulatePaymentDeps = {
  db: Pool;
  redis?: Redis;
  /** Must be true (TEST_HOOKS); otherwise the hook refuses before touching a row. */
  testHooks: boolean;
  onError?: (error: unknown) => void;
};

/**
 * Deterministic payment outcome for tests and the /ops chaos demo.
 *
 * Refused with 400 TEST_HOOK_DISABLED unless `TEST_HOOKS=true` (which the
 * config refuses in production). `paid` reuses the real payment transaction
 * with a synthetic, deterministic event id (`sim:<orderId>:paid`) so a replay
 * is idempotent; `failed` records a failed payment row and marks the order
 * `payment_status='failed'` (never downgrading an already-paid order).
 */
export async function simulatePaymentOutcome(
  deps: SimulatePaymentDeps,
  orderId: string,
  outcome: "paid" | "failed",
): Promise<{ order_id: string; payment_status: string }> {
  if (!deps.testHooks) {
    throw new AppError(
      "TEST_HOOK_DISABLED",
      400,
      "simulatePaymentOutcome is a test hook and is disabled",
    );
  }
  const order = UUID_PATTERN.test(orderId)
    ? await deps.db.query<{ total_cents: number; payment_status: string }>(
        "SELECT total_cents, payment_status FROM orders WHERE id = $1",
        [orderId],
      )
    : null;
  if (!order || order.rowCount === 0) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
  }
  const row = order.rows[0];

  if (outcome === "paid") {
    const event: PaymentWebhookEvent = {
      id: `sim:${orderId}:paid`,
      type: "payment.succeeded",
      data: { order_id: orderId, amount: row.total_cents },
    };
    const raw = Buffer.from(JSON.stringify(event));
    const result = await applyPaymentSucceeded(
      { db: deps.db, webhookSecret: "", redis: deps.redis, onError: deps.onError },
      event,
      Math.floor(Date.now() / 1000),
      raw,
    );
    if (result === "processed") {
      await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
    }
    return { order_id: orderId, payment_status: "paid" };
  }

  // outcome === "failed": record a failed payment row and mark the order failed
  // unless it is already paid (a settled payment never flips).
  const client = await deps.db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO payments (order_id, provider_event_id, amount_cents, status, raw_payload)
       VALUES ($1, $2, $3, 'failed', $4::jsonb)
       ON CONFLICT (provider_event_id) DO NOTHING`,
      [orderId, `sim:${orderId}:failed`, row.total_cents, JSON.stringify({ simulated: true })],
    );
    await client.query(
      `UPDATE orders SET payment_status = 'failed', updated_at = now()
        WHERE id = $1 AND payment_status = 'pending'`,
      [orderId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  const after = await deps.db.query<{ payment_status: string }>(
    "SELECT payment_status FROM orders WHERE id = $1",
    [orderId],
  );
  return { order_id: orderId, payment_status: after.rows[0]?.payment_status ?? "failed" };
}
