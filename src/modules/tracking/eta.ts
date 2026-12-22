import type { OrderRow } from "../orders/serializer.js";

/**
 * ETA model for live tracking.
 *
 * Pure functions only: straight-line (haversine) distance at an average rider
 * speed, plus a buffer for what the rider cannot ride through - the kitchen
 * preparing the order before pickup, the handoff at the door after it - and a
 * penalty for every extra stop on a batched delivery. No clock, no I/O: the
 * caller passes `now` so the same input always produces the same seconds.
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
const AVG_SPEED_MPS = AVG_SPEED_KMH / 3.6;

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

/**
 * ETA in whole seconds for one order, or `null` when it cannot be estimated.
 *
 * Before pickup the rider is heading to the restaurant (travel + prep buffer);
 * after pickup, to the customer (travel + handoff buffer). Every extra batch
 * stop adds a fixed penalty. A delivered order is 0; a cancelled one, or one
 * with no rider position, is `null`.
 */
export function estimateEtaSeconds(input: EtaInput): number | null {
  const { order, rider, restaurant, customer, batchStops = 0 } = input;

  if (order.status === "DELIVERED") return 0;
  if (order.status === "CANCELLED" || rider === null) return null;

  const pickedUp = order.status === "PICKED_UP";
  const target = pickedUp ? customer : restaurant;
  const travelSec = haversineMeters(rider, target) / AVG_SPEED_MPS;
  const bufferSec = pickedUp ? HANDOFF_BUFFER_SEC : PREP_BUFFER_SEC;
  const stops = Math.max(0, Math.trunc(batchStops));

  return Math.round(travelSec + bufferSec + stops * BATCH_STOP_PENALTY_SEC);
}
