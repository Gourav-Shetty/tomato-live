import type { Pool, PoolClient } from "pg";
import { AppError } from "../../errors.js";

/**
 * Immutable, cursor-paginated audit timeline for one order.
 *
 * Every state transition, offer lifecycle step, dispatch decision and AI tool
 * call appends a sequenced row inside the same transaction as the change, so
 * the timeline can never drift from the state it describes. Reads are newest
 * first with a keyset cursor `(created_at, sequence)` - no OFFSET.
 */

/** Every kind the timeline can hold. Unknown kinds are rejected on read. */
export const TIMELINE_KINDS = [
  "order_placed",
  "order_accepted",
  "order_ready",
  "order_picked_up",
  "order_delivered",
  "order_cancelled",
  "offer_created",
  "offer_accepted",
  "rider_assigned",
  "offer_expired",
  "payment_paid",
  "dispatch_ring_searched",
  "surge_applied",
  "jit_hold_scheduled",
  "dispatch_retry_scheduled",
  "zombie_rider_revoked",
  "order_at_risk",
  "incident_opened",
  "incident_resolved",
  "delivery_proof_recorded",
  "geo_mismatch_rejected",
  "sla_credit_issued",
  "approval_created",
  "approval_executed",
  "approval_rejected",
  "rider_heartbeat_lost",
  "ai_tool_call",
  "ai_policy_action",
] as const;

export type TimelineKind = (typeof TIMELINE_KINDS)[number];

/** One stored row as the read query returns it. */
export type TimelineRow = {
  sequence: string | number;
  kind: string;
  payload: Record<string, unknown> | null;
  created_at: Date | string;
};

/** One event on the wire: `at`, `kind`, then the payload fields. */
export type TimelineEventJson = { at: string; kind: string } & Record<string, unknown>;

/** One page of timeline events. */
export type TimelinePage = {
  order_id: string;
  events: TimelineEventJson[];
  next_cursor: string | null;
};

/** Postgres unique-violation SQLSTATE. */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

/**
 * Append one event to an order's timeline inside the caller's transaction.
 *
 * The sequence is per order (`MAX(sequence) + 1`). Only the timeout path can
 * race another writer for the same order, so a unique violation is retried up
 * to three times inside a savepoint (a failed statement would otherwise abort
 * the caller's transaction).
 */
export async function appendTimelineEvent(
  client: PoolClient,
  orderId: string,
  kind: TimelineKind,
  payload: Record<string, unknown> = {},
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await client.query("SAVEPOINT timeline_append");
    try {
      await client.query(
        `INSERT INTO order_timeline_events (order_id, sequence, kind, payload)
         SELECT $1::uuid, COALESCE(MAX(sequence), 0) + 1, $2::text, $3::jsonb
           FROM order_timeline_events
          WHERE order_id = $1::uuid`,
        [orderId, kind, JSON.stringify(payload)],
      );
      await client.query("RELEASE SAVEPOINT timeline_append");
      return;
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT timeline_append");
      if (!isUniqueViolation(error) || attempt === 2) throw error;
    }
  }
}

/**
 * Append one timeline event in its own short transaction.
 * For best-effort audit rows written outside a state-change transaction.
 */
export async function appendTimelineStandalone(
  db: Pool,
  orderId: string,
  kind: TimelineKind,
  payload: Record<string, unknown> = {},
): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await appendTimelineEvent(client, orderId, kind, payload);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Encode the keyset cursor of one row: `<rfc3339>|<sequence>`. */
export function encodeCursor(row: { created_at: Date | string; sequence: string | number }): string {
  return `${new Date(row.created_at).toISOString()}|${String(row.sequence)}`;
}

/** Parse a cursor; anything malformed is a 400 INVALID_QUERY. */
export function parseCursor(raw: string): { ts: string; sequence: number } {
  const index = raw.lastIndexOf("|");
  if (index <= 0) {
    throw new AppError("INVALID_QUERY", 400, "invalid 'cursor' format; expected '<rfc3339>|<sequence>'");
  }
  const ts = raw.slice(0, index);
  const seqRaw = raw.slice(index + 1);
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) {
    throw new AppError("INVALID_QUERY", 400, "invalid cursor timestamp; expected RFC3339");
  }
  if (!/^\d+$/.test(seqRaw)) {
    throw new AppError("INVALID_QUERY", 400, "invalid cursor sequence; expected a non-negative integer");
  }
  return { ts: date.toISOString(), sequence: Number(seqRaw) };
}

/** Options for one timeline page. */
export type ListTimelineOptions = {
  limit?: number;
  cursor?: string;
  kinds?: string[];
};

/**
 * Read one page of an order's timeline, newest first.
 *
 * `limit` defaults to 50 and is clamped to 1..200. `kinds` filters to an
 * allowlist; an unknown kind is a 400. `next_cursor` is non-null only when the
 * page is full, and points at the last event returned.
 */
export async function listTimelineEvents(
  db: Pool,
  orderId: string,
  options: ListTimelineOptions = {},
): Promise<TimelinePage> {
  const rawLimit = options.limit ?? 50;
  const limit = Math.min(200, Math.max(1, Math.trunc(Number.isFinite(rawLimit) ? rawLimit : 50)));
  const kinds = (options.kinds ?? []).map((kind) => kind.trim()).filter((kind) => kind !== "");
  for (const kind of kinds) {
    if (!(TIMELINE_KINDS as readonly string[]).includes(kind)) {
      throw new AppError("INVALID_QUERY", 400, `unsupported event kind '${kind}'`, { kind });
    }
  }

  const params: unknown[] = [orderId, limit];
  let where = "order_id = $1::uuid";
  if (kinds.length > 0) {
    params.push(kinds);
    where += ` AND kind = ANY($${params.length}::text[])`;
  }
  if (options.cursor !== undefined && options.cursor !== "") {
    const { ts, sequence } = parseCursor(options.cursor);
    params.push(ts, sequence);
    where += ` AND (created_at, sequence) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`;
  }

  const res = await db.query<TimelineRow>(
    `SELECT sequence, kind, payload, created_at
       FROM order_timeline_events
      WHERE ${where}
      ORDER BY created_at DESC, sequence DESC
      LIMIT $2`,
    params,
  );

  const events: TimelineEventJson[] = res.rows.map((row) => ({
    at: new Date(row.created_at).toISOString(),
    kind: row.kind,
    ...(row.payload ?? {}),
  }));
  const last = res.rows[res.rows.length - 1];
  return {
    order_id: orderId,
    events,
    next_cursor: res.rows.length === limit && last !== undefined ? encodeCursor(last) : null,
  };
}
