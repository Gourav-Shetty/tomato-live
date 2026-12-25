-- Human-in-the-loop approvals: risky ops actions (force-cancel of a READY or
-- PICKED_UP order) are proposed as tickets and executed only after a second
-- explicit confirmation, with a Redis lock and an optimistic state check.

CREATE TABLE approvals (
  id                text PRIMARY KEY,
  action            text NOT NULL,
  order_id          uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  proposed_by       uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status            text NOT NULL DEFAULT 'pending',
  before_state      jsonb NOT NULL,
  after_state       jsonb NOT NULL,
  reason            text,
  decision_reason   text,
  execution_message text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  decided_at        timestamptz
);

CREATE INDEX approvals_order_idx ON approvals(order_id);
