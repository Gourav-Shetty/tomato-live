-- A cancelled delivery (zombie-rider revocation, or a cancelled order) must not
-- block the order from being assigned again. Keep "one live delivery per order"
-- as a partial unique index: at most one non-cancelled delivery per order.

DROP INDEX deliveries_order_unique;
CREATE UNIQUE INDEX deliveries_order_unique ON deliveries(order_id) WHERE status <> 'cancelled';
