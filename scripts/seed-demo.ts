import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { DEMO_EXTRA_KITCHENS, seedMenu } from "./demoMenu.js";
import { seedDemoLogins } from "./seed.js";

/**
 * Optional richer demo seed: adds three more Bengaluru kitchens (and menus)
 * owned by the demo restaurant account. Idempotent by (user_id, name).
 * Run after `npm run seed`: `npm run seed:demo`.
 */
export async function seedExtraKitchens(pool: Pool): Promise<void> {
  const owner = await pool.query<{ id: string }>("SELECT id FROM users WHERE email = $1", [
    "restaurant@tomato.test",
  ]);
  const ownerId = owner.rows[0]?.id;
  if (ownerId === undefined) throw new Error("Run `npm run seed` first (demo accounts missing)");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const kitchen of DEMO_EXTRA_KITCHENS) {
      const existing = await client.query<{ id: string }>(
        "SELECT id FROM restaurants WHERE user_id = $1 AND name = $2 LIMIT 1",
        [ownerId, kitchen.name],
      );
      let restaurantId = existing.rows[0]?.id;
      if (restaurantId === undefined) {
        const inserted = await client.query<{ id: string }>(
          "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id",
          [ownerId, kitchen.name, kitchen.lat, kitchen.lng],
        );
        restaurantId = inserted.rows[0].id;
      }
      await seedMenu(client, restaurantId, kitchen.menu);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const pool = createPool(config.databaseUrl);
  try {
    await seedDemoLogins(pool);
    await seedExtraKitchens(pool);
    const count = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM restaurants r JOIN users u ON u.id = r.user_id
        WHERE u.email = 'restaurant@tomato.test'`,
    );
    console.log(`Demo kitchens ready: ${count.rows[0]?.n ?? 0} (all owned by restaurant@tomato.test)`);
  } finally {
    await pool.end();
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(path.resolve(entrypoint)).href) {
  await main();
}
