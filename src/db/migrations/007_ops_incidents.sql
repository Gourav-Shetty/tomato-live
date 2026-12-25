-- Autonomous Ops Edition: at-risk flag, JIT hold marker, incidents and SLA credits.

ALTER TABLE orders ADD COLUMN at_risk boolean NOT NULL DEFAULT false;
ALTER TABLE orders ADD COLUMN jit_hold_until timestamptz;

CREATE TABLE incidents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  rider_id    uuid REFERENCES riders(id) ON DELETE RESTRICT,
  kind        text NOT NULL,
  status      text NOT NULL DEFAULT 'open',
  details     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

CREATE INDEX incidents_order_idx ON incidents(order_id);

CREATE TABLE sla_credits (
  order_id     uuid PRIMARY KEY REFERENCES orders(id) ON DELETE RESTRICT,
  amount_cents integer NOT NULL,
  reason       text NOT NULL,
  issued_by    uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at   timestamptz NOT NULL DEFAULT now()
);
