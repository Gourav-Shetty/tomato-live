import type { Pool } from "pg";

/** One pending offer as the rider listing exposes it. */
export type PendingOffer = { offer_id: string; order_id: string };

/** Exact response contract of `GET /api/riders/:id/offers`. */
export type PendingOffers = { offers: PendingOffer[] };

type OfferRow = { id: string; order_id: string };

/**
 * List a rider's still-pending offers, oldest first. Expired, accepted,
 * declined and cancelled offers are never returned: the rider can only act on
 * a pending one. `id` is renamed to `offer_id` and nothing else is exposed.
 */
export async function listPendingOffers(
  deps: { db: Pool },
  riderId: string,
): Promise<PendingOffers> {
  const result = await deps.db.query<OfferRow>(
    "SELECT id, order_id FROM offers WHERE rider_id = $1 AND status = 'pending' ORDER BY created_at",
    [riderId],
  );
  return { offers: result.rows.map((row) => ({ offer_id: row.id, order_id: row.order_id })) };
}
