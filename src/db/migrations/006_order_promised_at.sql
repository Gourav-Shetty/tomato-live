-- Optional promised delivery time (SLA anchor) used by JIT dispatch hold and
-- SLA delay credits. Nullable: existing orders and clients are unaffected.

ALTER TABLE orders ADD COLUMN promised_at timestamptz;
