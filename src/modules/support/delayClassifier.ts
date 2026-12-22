import type { OrderRow } from "../orders/serializer.js";

/**
 * Deterministic delay classification for ops and support.
 *
 * Pure and I/O-free: the caller loads the order, its events and the rider's
 * last ping, then this module turns them into one reason with evidence strings
 * that cite the actual numbers. Rules are evaluated in the priority order the
 * plan fixes: PAYMENT_PENDING, NO_RIDER_AVAILABLE, RESTAURANT_PREP_SLOW,
 * RIDER_DELAYED, TRAFFIC, UNKNOWN.
 */

/** Every reason the classifier can return, highest priority first. */
export const DELAY_REASONS = [
  "PAYMENT_PENDING",
  "NO_RIDER_AVAILABLE",
  "RESTAURANT_PREP_SLOW",
  "RIDER_DELAYED",
  "TRAFFIC",
  "UNKNOWN",
] as const;

export type DelayReason = (typeof DELAY_REASONS)[number];

/** One `order_events` row, as much of it as classification reads. */
export type OrderEvent = {
  id?: string;
  order_id?: string;
  from_status: string | null;
  to_status: string;
  actor_id?: string | null;
  created_at: Date | string;
};

/**
 * The order fields classification reads. `OrderRow` has no `payment_status`
 * (the orders serializer never exposes it), so the ops loader supplies it
 * alongside; without it the payment rule simply cannot fire.
 */
export type DelayOrder = OrderRow & { payment_status?: string };

/** Everything one classification decision needs; nothing is fetched here. */
export type ClassifyDelayInput = {
  order: DelayOrder;
  events: OrderEvent[];
  /**
   * Last rider ping, when the ping index still has one. The offline sweeper
   * prunes expired riders from that index, so this is a bonus signal, not the
   * source of truth for liveness.
   */
  riderLastSeen?: Date;
  /**
   * Whether the assigned rider currently has a presence key. `false` means
   * offline (expired TTL or swept), which is itself evidence of a rider delay.
   * Optional so callers without Redis state still type-check.
   */
  riderOnline?: boolean;
  now: Date;
};

/** Classification result: one reason, a confidence in [0, 1] and the facts. */
export type DelayClassification = {
  reason: DelayReason;
  confidence: number;
  evidence: string[];
};

const MINUTE_MS = 60_000;
const SECOND_MS = 1_000;

/** Thresholds as one exported object so tests and ops share the same numbers. */
export const DELAY_THRESHOLDS = {
  /** Unpaid this long after placement is a payment problem. */
  paymentGraceMs: 5 * MINUTE_MS,
  /** READY this long with no accepted offer means nobody is taking it. */
  noRiderMs: 8 * MINUTE_MS,
  /** ACCEPTED -> READY beyond this is a slow kitchen. */
  prepSlowMs: 25 * MINUTE_MS,
  /** A rider silent longer than this is offline (same window as presence). */
  riderSilentMs: 60 * SECOND_MS,
  /** Picked up this long with an active rider is attributed to traffic. */
  trafficMs: 30 * MINUTE_MS,
} as const;

/** Statuses where a delay no longer matters to ops. */
const TERMINAL_STATUSES = new Set(["DELIVERED", "CANCELLED"]);

function toMillis(value: Date | string): number {
  return new Date(value).getTime();
}

/** `552000` -> `"9m12s"`, `60000` -> `"1m0s"`, `5000` -> `"5s"`. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / SECOND_MS));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const hoursPart = hours > 0 ? `${hours}h` : "";
  const minutesPart = minutes > 0 || hours > 0 ? `${minutes}m` : "";
  return `${hoursPart}${minutesPart}${seconds}s`;
}

/** Latest event that landed the order in `toStatus`, or undefined. */
function latestEvent(events: OrderEvent[], toStatus: string): OrderEvent | undefined {
  let latest: OrderEvent | undefined;
  for (const event of events) {
    if (event.to_status !== toStatus) continue;
    if (latest === undefined || toMillis(event.created_at) >= toMillis(latest.created_at)) {
      latest = event;
    }
  }
  return latest;
}

/** When the order entered its current status, best effort. */
function statusSince(order: DelayOrder, events: OrderEvent[], nowMs: number): number {
  const event = latestEvent(events, order.status);
  const since = event !== undefined ? toMillis(event.created_at) : toMillis(order.created_at);
  return Math.max(0, nowMs - since);
}

/**
 * Classify why an order is late.
 *
 * The first rule that applies wins, so a pending payment always outranks a
 * missing rider. A healthy or finished order is `UNKNOWN` with confidence 0.
 */
export function classifyDelay(input: ClassifyDelayInput): DelayClassification {
  const { order, events, riderLastSeen, riderOnline, now } = input;
  const nowMs = now.getTime();
  const placedAt = latestEvent(events, "PLACED")?.created_at ?? order.created_at;
  const ageMs = Math.max(0, nowMs - toMillis(placedAt));

  // A finished order is never late: nothing below applies once it is delivered
  // or cancelled, however slow the earlier legs were.
  if (TERMINAL_STATUSES.has(order.status)) {
    return {
      reason: "UNKNOWN",
      confidence: 0,
      evidence: [`order ${order.status} for ${formatDuration(ageMs)}; no delay rule matched`],
    };
  }

  // 1. PAYMENT_PENDING: unpaid well after placement.
  if (
    order.payment_status !== undefined &&
    order.payment_status !== "paid" &&
    ageMs >= DELAY_THRESHOLDS.paymentGraceMs
  ) {
    return {
      reason: "PAYMENT_PENDING",
      confidence: 0.9,
      evidence: [`payment_status ${order.payment_status} ${formatDuration(ageMs)} after PLACED`],
    };
  }

  // 2. NO_RIDER_AVAILABLE: READY for long enough with nobody assigned.
  //    `orders.rider_id` is set when an offer is accepted, so a null id is
  //    exactly "0 accepted offers".
  const readyAt = latestEvent(events, "READY")?.created_at;
  if (order.status === "READY" && order.rider_id === null) {
    const readyForMs = Math.max(0, nowMs - toMillis(readyAt ?? order.created_at));
    if (readyForMs >= DELAY_THRESHOLDS.noRiderMs) {
      return {
        reason: "NO_RIDER_AVAILABLE",
        confidence: 0.8,
        evidence: [`READY for ${formatDuration(readyForMs)} with 0 accepted offers`],
      };
    }
  }

  // 3. RESTAURANT_PREP_SLOW: the kitchen took too long from ACCEPTED to READY
  //    (or is still cooking past the threshold).
  const acceptedAt = latestEvent(events, "ACCEPTED")?.created_at;
  const readyEventAt = latestEvent(events, "READY")?.created_at;
  if (acceptedAt !== undefined) {
    const prepEnd = readyEventAt ?? (order.status === "ACCEPTED" ? now : undefined);
    if (prepEnd !== undefined) {
      const prepMs = toMillis(prepEnd) - toMillis(acceptedAt);
      if (prepMs >= DELAY_THRESHOLDS.prepSlowMs) {
        return {
          reason: "RESTAURANT_PREP_SLOW",
          confidence: readyEventAt !== undefined ? 0.75 : 0.6,
          evidence: [
            `ACCEPTED to ${readyEventAt !== undefined ? "READY" : "now"} took ${formatDuration(prepMs)} (threshold ${formatDuration(DELAY_THRESHOLDS.prepSlowMs)})`,
          ],
        };
      }
    }
  }

  // 4. RIDER_DELAYED: a rider is assigned for an active leg but is silent
  //    past the presence window, or has no presence at all. The sweeper prunes
  //    the ping index once presence expires, so "offline" must count even
  //    without a last-ping timestamp.
  const silentForMs =
    riderLastSeen !== undefined ? Math.max(0, nowMs - riderLastSeen.getTime()) : undefined;
  const riderOnActiveLeg =
    order.rider_id !== null && (order.status === "READY" || order.status === "PICKED_UP");
  if (riderOnActiveLeg) {
    const silenceEvidence =
      riderOnline === false
        ? silentForMs !== undefined
          ? `rider offline (last ping ${formatDuration(silentForMs)} ago)`
          : "rider offline (no ping recorded)"
        : silentForMs !== undefined && silentForMs > DELAY_THRESHOLDS.riderSilentMs
          ? `rider silent for ${formatDuration(silentForMs)} (offline after ${formatDuration(DELAY_THRESHOLDS.riderSilentMs)})`
          : undefined;
    if (silenceEvidence !== undefined) {
      return {
        reason: "RIDER_DELAYED",
        confidence: 0.7,
        evidence: [
          `${order.status} for ${formatDuration(statusSince(order, events, nowMs))} with ${silenceEvidence}`,
        ],
      };
    }
  }

  // 5. TRAFFIC: picked up long ago, yet the rider is still pinging, so the
  //    delay is on the road rather than the rider being silent or offline.
  if (
    order.status === "PICKED_UP" &&
    riderOnline !== false &&
    silentForMs !== undefined &&
    silentForMs <= DELAY_THRESHOLDS.riderSilentMs
  ) {
    const pickedUpMs = statusSince(order, events, nowMs);
    if (pickedUpMs >= DELAY_THRESHOLDS.trafficMs) {
      return {
        reason: "TRAFFIC",
        confidence: 0.35,
        evidence: [
          `PICKED_UP for ${formatDuration(pickedUpMs)} with rider seen ${formatDuration(silentForMs)} ago`,
        ],
      };
    }
  }

  // 6. UNKNOWN: nothing above applies; say so without inventing a cause.
  return {
    reason: "UNKNOWN",
    confidence: 0,
    evidence: [`order ${order.status} for ${formatDuration(ageMs)}; no delay rule matched`],
  };
}
