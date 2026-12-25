import type { OrderRow } from "../orders/serializer.js";

/**
 * Decomposed ETA model for live tracking.
 *
 * Pure functions only: straight-line (haversine) distance at an average rider
 * speed, split into the four legs of the order journey and stitched with the
 * JIT formula `max(O2A + FM, Prep) + LM`:
 *
 *   O2A  order placed -> rider assigned   (0 once a rider is assigned)
 *   FM   rider -> restaurant              (first mile)
 *   WT   waiting at the restaurant        (prep time not covered by O2A + FM)
 *   LM   restaurant/rider -> customer     (last mile + handoff + batch stops)
 *
 * No clock, no I/O: the caller passes `now` so the same input always produces
 * the same seconds. The road-network variant (`estimateEtaWithOsrm` in
 * `osrm.ts`) replaces the FM/LM travel legs with OSRM durations when
 * configured and falls back to this model on any failure.
 */

/** A latitude/longitude pair in degrees. */
export type LatLng = { lat: number; lng: number };

/** Average rider speed on city roads. */
export const AVG_SPEED_KMH = 18;

/** Seconds added before pickup: the restaurant still has to prepare the order. */
export const PREP_BUFFER_SEC = 240;

/** Seconds added after pickup: parking and handing the order over. */
export const HANDOFF_BUFFER_SEC = 120;

/** Seconds added for every extra stop while the rider carries a batch. */
export const BATCH_STOP_PENALTY_SEC = 180;

/** Predicted order-to-assignment time used by the JIT hold calculation. */
export const O2A_BASE_SEC = 90;

/** Mean Earth radius in meters (same value the SSE snapshot uses). */
const EARTH_RADIUS_M = 6_371_000;

const toRadians = (degrees: number): number => (degrees * Math.PI) / 180;

/**
 * Great-circle distance between two points in meters.
 *
 * The haversine formula is numerically stable for the short distances an ETA
 * cares about, unlike the spherical law of cosines.
 */
export function haversineMeters(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(a.lat)) * Math.cos(toRadians(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Average speed in meters per second; 18 km/h is 5 m/s. */
export const AVG_SPEED_MPS = AVG_SPEED_KMH / 3.6;

/** What the estimate needs: the order, where the rider is and the two stops. */
export type EtaInput = {
  order: OrderRow;
  /** Last known rider position; `null` means there is nothing to estimate from. */
  rider: LatLng | null;
  restaurant: LatLng;
  customer: LatLng;
  /** Current time; accepted so the signature stays stable as the model grows. */
  now: Date;
  /** Extra stops on this rider's batch beyond this order. */
  batchStops?: number;
};

/** The four legs plus the stitched total, in whole seconds. */
export type EtaBreakdown = {
  o2a_seconds: number;
  fm_seconds: number;
  wt_seconds: number;
  lm_seconds: number;
  total_seconds: number | null;
  source: "haversine" | "osrm";
};

/**
 * Decomposed ETA in whole seconds for one order, or `null` when it cannot be
 * estimated.
 *
 * Before pickup: `total = max(O2A + FM, PREP_BUFFER) + LM` where LM is the
 * restaurant -> customer leg. After pickup: `total = LM` where LM is the
 * rider -> customer leg. Every extra batch stop adds a fixed penalty. A
 * delivered order is 0; a cancelled one, or one with no rider position, is
 * `null`.
 */
export function estimateEtaBreakdown(input: EtaInput): EtaBreakdown {
  const { order, rider, restaurant, customer, batchStops = 0 } = input;
  const stops = Math.max(0, Math.trunc(batchStops));
  const zero = { o2a_seconds: 0, fm_seconds: 0, wt_seconds: 0, lm_seconds: 0, source: "haversine" as const };

  if (order.status === "DELIVERED") return { ...zero, total_seconds: 0 };
  if (order.status === "CANCELLED" || rider === null) return { ...zero, total_seconds: null };

  const pickedUp = order.status === "PICKED_UP";
  const o2a = 0; // a rider position exists, so the order is already assigned
  const fm = pickedUp ? 0 : haversineMeters(rider, restaurant) / AVG_SPEED_MPS;
  const wt = pickedUp ? 0 : Math.max(0, PREP_BUFFER_SEC - (o2a + fm));
  const lmTravel = pickedUp
    ? haversineMeters(rider, customer) / AVG_SPEED_MPS
    : haversineMeters(restaurant, customer) / AVG_SPEED_MPS;
  const lm = lmTravel + HANDOFF_BUFFER_SEC + stops * BATCH_STOP_PENALTY_SEC;
  const total = pickedUp ? lm : Math.max(o2a + fm, PREP_BUFFER_SEC) + lm;

  return {
    o2a_seconds: Math.round(o2a),
    fm_seconds: Math.round(fm),
    wt_seconds: Math.round(wt),
    lm_seconds: Math.round(lm),
    total_seconds: Math.round(total),
    source: "haversine",
  };
}

/**
 * ETA in whole seconds for one order, or `null` when it cannot be estimated.
 * Thin wrapper over `estimateEtaBreakdown` so every existing caller keeps the
 * same number contract.
 */
export function estimateEtaSeconds(input: EtaInput): number | null {
  return estimateEtaBreakdown(input).total_seconds;
}
