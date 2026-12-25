-- Transactional outbox: events are staged in the same transaction as the state
-- change and published by a relay, so a Redis blip cannot lose an event.

CREATE TABLE outbox_events (
  id           bigserial PRIMARY KEY,
  event_id     text NOT NULL UNIQUE,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text
);

CREATE INDEX outbox_unpublished ON outbox_events (id) WHERE published_at IS NULL;
