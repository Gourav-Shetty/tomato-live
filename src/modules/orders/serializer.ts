/**
 * JSON shapes for the orders module.
 *
 * Money is stored in integer paise. Every order JSON exposes `total` in
 * rupees (2 dp), `total_cents` and `currency: "INR"` so a client can use
 * either representation without rounding drift.
 */

/** Columns of an `orders` row this module reads. */
export type OrderRow = {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: string;
  total_cents: number;
  delivery_lat: number | null;
  delivery_lng: number | null;
  rider_id: string | null;
  created_at: Date | string;
  /** Optional promised delivery time (SLA anchor) for JIT hold and credits. */
  promised_at?: Date | string | null;
};

/** Columns of an `order_items` row this module reads. */
export type OrderItemRow = {
  name: string;
  qty: number;
  unit_price_cents: number;
};

/** One line of the order JSON; `unit_price` is rupees. */
export type OrderItemJson = {
  name: string;
  qty: number;
  unit_price: number;
};

/** Order JSON returned by every order endpoint. */
export type OrderJson = {
  id: string;
  status: string;
  total: number;
  total_cents: number;
  currency: "INR";
  /** Current surge multiplier of the order's area, 1 when unknown. */
  surge: number;
  items: OrderItemJson[];
  restaurant_id: string;
  customer_id: string;
  rider_id: string | null;
  created_at: string;
  /** Promised delivery time (ISO 8601) when the customer set one; else null. */
  promised_at: string | null;
};

/** Paise to rupees, keeping exactly the two decimal places cents carry. */
export function toRupees(cents: number): number {
  return Math.round(cents) / 100;
}

/**
 * Serialize an order row plus its items to the contract JSON:
 * `id`, `status`, `total`, `total_cents`, `currency`, `surge`, `items`,
 * `restaurant_id`, `customer_id`, `rider_id`, `created_at`.
 *
 * `surge` is the current multiplier of the order's area, computed by the
 * caller that has Redis; it defaults to the base multiplier.
 */
export function serializeOrder(
  row: OrderRow,
  items: OrderItemRow[],
  surge = 1,
): OrderJson {
  return {
    id: row.id,
    status: row.status,
    total: toRupees(row.total_cents),
    total_cents: row.total_cents,
    currency: "INR",
    surge,
    items: items.map((item) => ({
      name: item.name,
      qty: item.qty,
      unit_price: toRupees(item.unit_price_cents),
    })),
    restaurant_id: row.restaurant_id,
    customer_id: row.customer_id,
    rider_id: row.rider_id,
    created_at: new Date(row.created_at).toISOString(),
    promised_at:
      row.promised_at === undefined || row.promised_at === null
        ? null
        : new Date(row.promised_at).toISOString(),
  };
}
