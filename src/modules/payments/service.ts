import type { Pool } from "pg";
import { AppError } from "../../errors.js";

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
};

export type ProcessWebhookResult = { received: true };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

  if (
    !isRecord(payload) ||
    typeof payload.id !== "string" ||
    payload.id.length === 0 ||
    typeof payload.type !== "string" ||
    !isRecord(payload.data) ||
    typeof payload.data.order_id !== "string" ||
    typeof payload.data.amount !== "number"
  ) {
    throw new AppError("VALIDATION_ERROR", 400, "Webhook body does not match the payment event shape");
  }

  return {
    id: payload.id,
    type: payload.type,
    data: { order_id: payload.data.order_id, amount: payload.data.amount },
  };
}

/**
 * Seam for Task 19: idempotent webhook processing (record the event, insert
 * the payment row, mark the order paid). Task 18 only proves the request is
 * authentic; a verified event is acknowledged with no side effects yet.
 *
 * `signatureTimestamp` is the verified `t` value, kept for `webhook_events`.
 */
export async function processWebhook(
  _deps: ProcessWebhookDeps,
  _event: PaymentWebhookEvent,
  _signatureTimestamp: number,
): Promise<ProcessWebhookResult> {
  return { received: true };
}
