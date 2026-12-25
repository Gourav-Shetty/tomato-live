-- Immutable, cursor-paginated audit timeline for every order.
-- Every state transition, offer lifecycle step, dispatch decision and AI tool
-- call appends a sequenced row inside the same transaction as the change.

CREATE TABLE order_timeline_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  sequence   bigint NOT NULL,
  kind       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, sequence)
);

CREATE INDEX order_timeline_cursor
  ON order_timeline_events (order_id, created_at DESC, sequence DESC);
