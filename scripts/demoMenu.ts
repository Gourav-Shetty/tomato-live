import type { PoolClient } from "pg";

/**
 * Demo kitchens and menus for the ordering UI.
 *
 * `seedDemoLogins` gives the demo restaurant account one kitchen (Tomato Demo
 * Kitchen) and its menu, so a plain `npm run seed` is enough to order. The
 * optional `npm run seed:demo` adds three more Bengaluru kitchens owned by the
 * same demo account, so the restaurant console has a location switcher and the
 * customer sees a real choice.
 */

export type DemoMenuItem = {
  name: string;
  description: string;
  /** Price in rupees; stored as integer paise. */
  price: number;
  category: string;
  veg?: boolean;
};

export type DemoRestaurant = {
  name: string;
  lat: number;
  lng: number;
  menu: DemoMenuItem[];
};

/** The kitchen `seedDemoLogins` creates, with its full menu. */
export const DEMO_KITCHEN: DemoRestaurant = {
  name: "Tomato Demo Kitchen",
  lat: 12.9716,
  lng: 77.5946,
  menu: [
    { name: "Masala Dosa", description: "Crisp rice crepe, potato masala, coconut chutney", price: 120, category: "Dosas" },
    { name: "Ghee Podi Dosa", description: "Ghee, house podi, molten butter on the tawa", price: 150, category: "Dosas" },
    { name: "Idli Sambar", description: "Two steamed idlis, hot sambar, two chutneys", price: 90, category: "Tiffin" },
    { name: "Mysore Bonda", description: "Four golden bondas with coconut chutney", price: 80, category: "Tiffin" },
    { name: "Curd Rice", description: "Cooling curd rice, pomegranate, curry leaf tempering", price: 110, category: "Bowls" },
    { name: "Filter Coffee", description: "Degree coffee in a steel tumbler", price: 60, category: "Drinks" },
  ],
};

/** Extra kitchens added by `npm run seed:demo`. */
export const DEMO_EXTRA_KITCHENS: DemoRestaurant[] = [
  {
    name: "Dosa District",
    lat: 12.9784,
    lng: 77.6408,
    menu: [
      { name: "Butter Masala Dosa", description: "Extra butter, extra crisp, Indiranagar classic", price: 160, category: "Dosas" },
      { name: "Cheese Chilli Dosa", description: "Green chilli, molten cheese, onion", price: 190, category: "Dosas" },
      { name: "Rava Dosa", description: "Lacy semolina crepe, onion, cashew", price: 140, category: "Dosas" },
      { name: "Kokum Soda", description: "Konkan kokum, soda, a pinch of black salt", price: 70, category: "Drinks" },
      { name: "Filter Coffee", description: "Degree coffee in a steel tumbler", price: 60, category: "Drinks" },
    ],
  },
  {
    name: "Biryani Bureau",
    lat: 12.9352,
    lng: 77.6245,
    menu: [
      { name: "Donne Biryani", description: "Koramangala-style chicken biryani in a banana leaf bowl", price: 260, category: "Biryani", veg: false },
      { name: "Veg Dum Biryani", description: "Sealed dum, saffron, fried onion, raita", price: 220, category: "Biryani" },
      { name: "Chicken 65", description: "Crisp, curry-leaf fried, with onion rings", price: 210, category: "Sides", veg: false },
      { name: "Raita", description: "Cool curd, cucumber, roasted cumin", price: 40, category: "Sides" },
      { name: "Gulab Jamun", description: "Two warm jamuns in cardamom syrup", price: 70, category: "Desserts" },
    ],
  },
  {
    name: "Filter & Fork",
    lat: 12.9121,
    lng: 77.6446,
    menu: [
      { name: "Thatte Idli", description: "Plate-sized idli, ghee, podi, sambar", price: 70, category: "Tiffin" },
      { name: "Bisi Bele Bath", description: "Slow-cooked rice, lentils, vegetables, ghee", price: 130, category: "Bowls" },
      { name: "Kesari Bath", description: "Saffron semolina, cashew, raisins", price: 80, category: "Sweet" },
      { name: "Mangalore Bajji", description: "Five crisp fritters with coconut chutney", price: 90, category: "Tiffin" },
      { name: "Cold Coffee", description: "Filter coffee, milk, jaggery, ice", price: 110, category: "Drinks" },
    ],
  },
];

/** Insert a kitchen's menu once; safe to call repeatedly. */
export async function seedMenu(
  client: PoolClient,
  restaurantId: string,
  menu: DemoMenuItem[],
): Promise<void> {
  for (const [index, item] of menu.entries()) {
    await client.query(
      `INSERT INTO menu_items (restaurant_id, name, description, price_cents, category, veg, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (restaurant_id, name) DO NOTHING`,
      [
        restaurantId,
        item.name,
        item.description,
        Math.round(item.price * 100),
        item.category,
        item.veg ?? true,
        index,
      ],
    );
  }
}
