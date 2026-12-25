-- Geo-verified proof of delivery: where the rider was when the order was
-- marked DELIVERED, recorded atomically with the status change.

CREATE TABLE delivery_proofs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  delivery_id uuid REFERENCES deliveries(id) ON DELETE SET NULL,
  rider_id    uuid NOT NULL REFERENCES riders(id) ON DELETE RESTRICT,
  lat         double precision,
  lng         double precision,
  distance_m  double precision,
  geo_match   boolean NOT NULL,
  radius_m    integer NOT NULL,
  flags       jsonb NOT NULL DEFAULT '{}'::jsonb,
  captured_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX delivery_proofs_order_idx ON delivery_proofs(order_id);
