-- Initial schema for Tomato Live.
--
-- Postgres is the source of truth for orders, offers, deliveries and
-- payments. Money is stored in integer paise (`*_cents`) and exposed by the
-- API as rupees. Dispatch safety lives in the constraints below, never in
-- timing: `one_pending_offer_per_order` is invariant I1.

CREATE TYPE user_role AS ENUM ('customer', 'restaurant', 'rider', 'admin');
CREATE TYPE order_status AS ENUM ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED');
CREATE TYPE payment_status AS ENUM ('pending', 'paid', 'failed', 'refunded');
CREATE TYPE offer_status AS ENUM ('pending', 'accepted', 'expired', 'declined', 'cancelled');
CREATE TYPE delivery_status AS ENUM ('assigned', 'picked_up', 'delivered', 'cancelled');
CREATE TYPE rider_status AS ENUM ('offline', 'available', 'busy');

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  role user_role NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name text NOT NULL,
  lat double precision NOT NULL,
  lng double precision NOT NULL
);

CREATE TABLE riders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  capacity integer NOT NULL DEFAULT 2,
  status rider_status NOT NULL DEFAULT 'offline',
  last_seen_at timestamptz
);

CREATE TABLE orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  status order_status NOT NULL DEFAULT 'PLACED',
  payment_status payment_status NOT NULL DEFAULT 'pending',
  total_cents integer NOT NULL,
  delivery_lat double precision,
  delivery_lng double precision,
  rider_id uuid REFERENCES riders(id) ON DELETE RESTRICT,
  cancelled_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 0
);

CREATE TABLE order_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  name text NOT NULL,
  qty integer NOT NULL,
  unit_price_cents integer NOT NULL
);

CREATE TABLE order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  from_status order_status,
  to_status order_status NOT NULL,
  actor_id uuid REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  rider_id uuid NOT NULL REFERENCES riders(id) ON DELETE RESTRICT,
  status offer_status NOT NULL DEFAULT 'pending',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  rider_id uuid NOT NULL REFERENCES riders(id) ON DELETE RESTRICT,
  status delivery_status NOT NULL DEFAULT 'assigned',
  assigned_at timestamptz NOT NULL DEFAULT now(),
  picked_up_at timestamptz,
  delivered_at timestamptz,
  batch_group_id uuid
);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  provider_event_id text NOT NULL,
  amount_cents integer NOT NULL,
  status payment_status NOT NULL DEFAULT 'pending',
  received_at timestamptz NOT NULL DEFAULT now(),
  raw_payload jsonb
);

CREATE TABLE webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_event_id text NOT NULL,
  signature_t bigint,
  payload_hash text,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_keys (
  key text NOT NULL,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  endpoint text NOT NULL,
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- I1: at most one pending offer per order, so a second accept cannot find a
-- second live offer. Expired/accepted/declined rows do not block the next one.
CREATE UNIQUE INDEX one_pending_offer_per_order ON offers(order_id) WHERE status = 'pending';

-- Dispatch bookkeeping: a rider's offers and active deliveries.
CREATE INDEX offers_rider_status_idx ON offers(rider_id, status);
CREATE INDEX deliveries_rider_active ON deliveries(rider_id, status);

-- One delivery (and therefore one rider) per order; one payment per provider
-- event; one webhook event per provider event; one stored response per
-- (user, key, endpoint). These are the idempotency guards.
CREATE UNIQUE INDEX deliveries_order_unique ON deliveries(order_id);
CREATE UNIQUE INDEX payments_event_unique ON payments(provider_event_id);
CREATE UNIQUE INDEX webhook_events_event_unique ON webhook_events(provider_event_id);
CREATE UNIQUE INDEX idempotency_unique ON idempotency_keys(user_id, key, endpoint);

CREATE INDEX orders_status_idx ON orders(status);
CREATE INDEX riders_user_idx ON riders(user_id);
