-- Menu items for the ordering UI.
--
-- Orders keep their own item snapshot in `order_items`; this table is only the
-- kitchen's current menu. Prices are integer paise, like every other money
-- column. Deleting a restaurant removes its menu.

CREATE TABLE menu_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  restaurant_id uuid NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  price_cents integer NOT NULL CHECK (price_cents >= 0),
  category text NOT NULL DEFAULT 'Mains',
  veg boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (restaurant_id, name)
);

CREATE INDEX menu_items_restaurant_idx ON menu_items(restaurant_id, sort_order);
