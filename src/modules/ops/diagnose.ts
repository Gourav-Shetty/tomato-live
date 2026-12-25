import type { Pool } from "pg";
import type { Redis } from "ioredis";
import { AppError } from "../../errors.js";
import { RIDERS_LAST_PING_KEY } from "../riders/presence.js";
import { getEta, getOrderStatus, getRiderLocation, loadSupportOrder } from "../support/tools.js";

/**
 * Controlled parallel fan-out diagnostics for one order.
 *
 * Seven independent read-only legs run concurrently with `Promise.allSettled`
 * and per-leg timing. Four are mandatory (order, rider, dispatch, payment):
 * any failure re-throws the first error. Three are degradable (eta,
 * restaurant_load, rider_ping_age): a failure marks `optional_available:false`
 * and lists the leg in `unavailable`, while the mandatory data still returns.
 * The summary is deterministic from the evidence - no LLM.
 */

/** The seven diagnostic legs. */
export const DIAGNOSE_LEGS = [
  "order",
  "rider",
  "dispatch",
  "payment",
  "eta",
  "restaurant_load",
  "rider_ping_age",
] as const;
export type DiagnoseLeg = (typeof DIAGNOSE_LEGS)[number];

/** Legs whose failure fails the whole diagnosis. */
export const MANDATORY_LEGS: readonly DiagnoseLeg[] = ["order", "rider", "dispatch", "payment"];
/** Legs whose failure only degrades the diagnosis. */
export const OPTIONAL_LEGS: readonly DiagnoseLeg[] = ["eta", "restaurant_load", "rider_ping_age"];

/** What the diagnosis needs: the two stores. */
export type DiagnoseDeps = { db: Pool; redis: Redis };

/** One leg's finding. */
export type DiagnoseFinding = {
  leg: DiagnoseLeg;
  status: "ok" | "degraded" | "failed";
  elapsed_ms: number;
  evidence: unknown;
};

/** The full diagnosis response. */
export type DiagnoseResult = {
  order_id: string;
  generated_at: string;
  findings: DiagnoseFinding[];
  summary: string;
  optional_available: boolean;
  unavailable: DiagnoseLeg[];
  execution_metrics: {
    parallel_tasks: number;
    wall_ms: number;
    serial_estimate_ms: number;
    speedup_ratio: number;
    sub_timings_ms: Partial<Record<DiagnoseLeg, number>>;
  };
  scope_notes: string[];
};

/** Run one leg and measure it. */
async function timed<T>(fn: () => Promise<T>): Promise<{ result: T; elapsed_ms: number }> {
  const started = performance.now();
  const result = await fn();
  return { result, elapsed_ms: Math.round((performance.now() - started) * 100) / 100 };
}

/** Round to 2 decimals for stable metrics. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Dispatch leg evidence: pending offer, active delivery, offers tried. */
type DispatchEvidence = {
  pending_offer: { id: string; rider_id: string; expires_at: string; expired: boolean } | null;
  active_delivery: { id: string; rider_id: string; status: string; assigned_at: string; picked_up_at: string | null } | null;
  offers_tried: number;
};

/** Payment leg evidence: the latest payment row. */
type PaymentEvidence = {
  status: string;
  amount_cents: number;
  received_at: string;
  provider_event_id: string;
} | null;

/** Build the deterministic one-line summary from the leg evidence. */
function buildSummary(input: {
  status: string;
  paymentStatus: string;
  dispatch: DispatchEvidence;
  rider: { rider_id: string | null; online: boolean; last_seen_at: string | null };
  pingAgeSec: number | null;
  now: Date;
}): string {
  const parts: string[] = [];
  parts.push(`Order is ${input.status}, payment ${input.paymentStatus}.`);
  if (input.dispatch.pending_offer !== null) {
    const offer = input.dispatch.pending_offer;
    parts.push(
      offer.expired
        ? `Pending offer ${offer.id} to rider ${offer.rider_id} is past its expiry.`
        : `Offer ${offer.id} is pending with rider ${offer.rider_id} until ${offer.expires_at}.`,
    );
  } else if (input.dispatch.active_delivery !== null) {
    parts.push(
      `Rider ${input.dispatch.active_delivery.rider_id} has the delivery (${input.dispatch.active_delivery.status}).`,
    );
  } else if (input.rider.rider_id === null) {
    parts.push("No rider is assigned and no offer is pending.");
  }
  if (input.rider.rider_id !== null) {
    const seen =
      input.pingAgeSec === null ? "no ping on record" : `last ping ${Math.round(input.pingAgeSec)}s ago`;
    parts.push(`Rider is ${input.rider.online ? "online" : "offline"} (${seen}).`);
  }
  parts.push(`${input.dispatch.offers_tried} offer(s) tried so far.`);
  return parts.join(" ");
}

/**
 * Diagnose one order across all seven legs in parallel.
 * Throws 404 NOT_FOUND for an unknown order; a mandatory leg failure re-throws.
 */
export async function diagnoseOrder(
  deps: DiagnoseDeps,
  orderId: string,
  now: Date = new Date(),
): Promise<DiagnoseResult> {
  const wallStart = performance.now();

  const legs: Record<DiagnoseLeg, () => Promise<unknown>> = {
    order: async () => {
      const status = await getOrderStatus(deps, orderId);
      const order = await loadSupportOrder(deps.db, orderId);
      return { ...status, payment_status: order?.payment_status ?? null };
    },
    rider: () => getRiderLocation(deps, orderId),
    dispatch: async () => {
      const pending = await deps.db.query<{
        id: string;
        rider_id: string;
        expires_at: Date | string;
        expired: boolean;
      }>(
        `SELECT id, rider_id, expires_at, expires_at <= now() AS expired
           FROM offers WHERE order_id = $1 AND status = 'pending'
          ORDER BY created_at DESC LIMIT 1`,
        [orderId],
      );
      const delivery = await deps.db.query<{
        id: string;
        rider_id: string;
        status: string;
        assigned_at: Date | string;
        picked_up_at: Date | string | null;
      }>(
        `SELECT id, rider_id, status, assigned_at, picked_up_at
           FROM deliveries WHERE order_id = $1 AND status IN ('assigned', 'picked_up')
          ORDER BY assigned_at DESC LIMIT 1`,
        [orderId],
      );
      const tried = await deps.db.query<{ count: string }>(
        "SELECT count(*) FROM offers WHERE order_id = $1",
        [orderId],
      );
      const offer = pending.rows[0];
      const active = delivery.rows[0];
      const evidence: DispatchEvidence = {
        pending_offer:
          offer === undefined
            ? null
            : {
                id: offer.id,
                rider_id: offer.rider_id,
                expires_at: new Date(offer.expires_at).toISOString(),
                expired: offer.expired,
              },
        active_delivery:
          active === undefined
            ? null
            : {
                id: active.id,
                rider_id: active.rider_id,
                status: active.status,
                assigned_at: new Date(active.assigned_at).toISOString(),
                picked_up_at:
                  active.picked_up_at === null ? null : new Date(active.picked_up_at).toISOString(),
              },
        offers_tried: Number(tried.rows[0]?.count ?? 0),
      };
      return evidence;
    },
    payment: async () => {
      const res = await deps.db.query<{
        status: string;
        amount_cents: number;
        received_at: Date | string;
        provider_event_id: string;
      }>(
        `SELECT status, amount_cents, received_at, provider_event_id
           FROM payments WHERE order_id = $1
          ORDER BY received_at DESC LIMIT 1`,
        [orderId],
      );
      const row = res.rows[0];
      const evidence: PaymentEvidence =
        row === undefined
          ? null
          : {
              status: row.status,
              amount_cents: row.amount_cents,
              received_at: new Date(row.received_at).toISOString(),
              provider_event_id: row.provider_event_id,
            };
      return evidence;
    },
    eta: () => getEta(deps, orderId, now),
    restaurant_load: async () => {
      const order = await loadSupportOrder(deps.db, orderId);
      if (order === null) {
        throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
      }
      const res = await deps.db.query<{ count: string }>(
        "SELECT count(*) FROM orders WHERE restaurant_id = $1 AND status IN ('ACCEPTED', 'READY')",
        [order.restaurant_id],
      );
      return { active_orders_at_restaurant: Number(res.rows[0]?.count ?? 0) };
    },
    rider_ping_age: async () => {
      const order = await loadSupportOrder(deps.db, orderId);
      if (order === null || order.rider_id === null) return { rider_id: null, ping_age_sec: null };
      const score = await deps.redis.zscore(RIDERS_LAST_PING_KEY, order.rider_id);
      if (score === null) return { rider_id: order.rider_id, ping_age_sec: null };
      return {
        rider_id: order.rider_id,
        ping_age_sec: Math.max(0, Math.round((now.getTime() - Number(score)) / 1000)),
      };
    },
  };

  const settled = await Promise.allSettled(
    DIAGNOSE_LEGS.map(async (leg) => ({ leg, ...(await timed(legs[leg])) })),
  );

  const findings: DiagnoseFinding[] = [];
  const unavailable: DiagnoseLeg[] = [];
  const subTimings: Partial<Record<DiagnoseLeg, number>> = {};
  let firstMandatoryError: unknown = null;

  settled.forEach((outcome, index) => {
    const leg = DIAGNOSE_LEGS[index];
    if (outcome.status === "fulfilled") {
      subTimings[leg] = outcome.value.elapsed_ms;
      findings.push({ leg, status: "ok", elapsed_ms: outcome.value.elapsed_ms, evidence: outcome.value.result });
    } else {
      const mandatory = MANDATORY_LEGS.includes(leg);
      if (mandatory && firstMandatoryError === null) firstMandatoryError = outcome.reason;
      if (!mandatory) unavailable.push(leg);
      findings.push({
        leg,
        status: mandatory ? "failed" : "degraded",
        elapsed_ms: 0,
        evidence: { error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) },
      });
    }
  });

  if (firstMandatoryError !== null) throw firstMandatoryError;

  const wallMs = round2(performance.now() - wallStart);
  const serialEstimate = round2(Object.values(subTimings).reduce((sum, value) => sum + (value ?? 0), 0));
  const byLeg = Object.fromEntries(findings.map((finding) => [finding.leg, finding.evidence])) as Record<
    DiagnoseLeg,
    unknown
  >;
  const orderEvidence = byLeg.order as { status: string; payment_status: string | null };
  const riderEvidence = byLeg.rider as { rider_id: string | null; online: boolean; last_seen_at: string | null };
  const pingEvidence = byLeg.rider_ping_age as { ping_age_sec: number | null } | undefined;

  return {
    order_id: orderId,
    generated_at: now.toISOString(),
    findings,
    summary: buildSummary({
      status: orderEvidence.status,
      paymentStatus: orderEvidence.payment_status ?? "unknown",
      dispatch: byLeg.dispatch as DispatchEvidence,
      rider: riderEvidence,
      pingAgeSec: pingEvidence?.ping_age_sec ?? null,
      now,
    }),
    optional_available: unavailable.length === 0,
    unavailable,
    execution_metrics: {
      parallel_tasks: DIAGNOSE_LEGS.length,
      wall_ms: wallMs,
      serial_estimate_ms: serialEstimate,
      speedup_ratio: wallMs > 0 ? round2(serialEstimate / wallMs) : 0,
      sub_timings_ms: subTimings,
    },
    scope_notes: [
      "No kitchen prep-time telemetry; restaurant_load is a proxy, not a prep prediction.",
      "No historical traffic data; ETA is straight-line unless OSRM is configured.",
      "rider_ping_age is the age of the last Redis ping, not a GPS accuracy measure.",
    ],
  };
}
