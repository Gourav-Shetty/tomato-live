import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { hashPassword } from "../src/auth/password.js";
import type { Role } from "../src/auth/guards.js";
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { DEMO_KITCHEN, seedMenu } from "./demoMenu.js";

export type DemoAccount = { email: string; password: string; role: Role; name: string };

/** Demo logins documented in the README. */
export const DEMO_ACCOUNTS: readonly DemoAccount[] = [
  { email: "admin@tomato.test", password: "Admin123!", role: "admin", name: "Demo Admin" },
  { email: "customer@tomato.test", password: "Customer123!", role: "customer", name: "Demo Customer" },
  { email: "restaurant@tomato.test", password: "Restaurant123!", role: "restaurant", name: "Demo Restaurant" },
  { email: "rider@tomato.test", password: "Rider123!", role: "rider", name: "Demo Rider" },
];

/**
 * Upsert the four demo users by email and make sure the restaurant and rider
 * accounts have their profile rows. Safe to run repeatedly.
 */
export async function seedDemoLogins(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const account of DEMO_ACCOUNTS) {
      const passwordHash = await hashPassword(account.password);
      const res = await client.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, role, name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO UPDATE
           SET password_hash = EXCLUDED.password_hash,
               role = EXCLUDED.role,
               name = EXCLUDED.name
         RETURNING id`,
        [account.email, passwordHash, account.role, account.name],
      );
      const userId = res.rows[0].id;

      if (account.role === "restaurant") {
        const existing = await client.query(
          "SELECT 1 FROM restaurants WHERE user_id = $1 LIMIT 1",
          [userId],
        );
        if (existing.rowCount === 0) {
          await client.query(
            "INSERT INTO restaurants (user_id, name, lat, lng) VALUES ($1, $2, $3, $4)",
            [userId, DEMO_KITCHEN.name, DEMO_KITCHEN.lat, DEMO_KITCHEN.lng],
          );
        }
        const kitchen = await client.query<{ id: string }>(
          "SELECT id FROM restaurants WHERE user_id = $1 ORDER BY name LIMIT 1",
          [userId],
        );
        if (kitchen.rows[0] !== undefined) {
          await seedMenu(client, kitchen.rows[0].id, DEMO_KITCHEN.menu);
        }
      }

      if (account.role === "rider") {
        const existing = await client.query(
          "SELECT 1 FROM riders WHERE user_id = $1 LIMIT 1",
          [userId],
        );
        if (existing.rowCount === 0) {
          await client.query("INSERT INTO riders (user_id, capacity) VALUES ($1, 2)", [userId]);
        }
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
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
    console.log("Seeded demo logins:");
    for (const account of DEMO_ACCOUNTS) {
      console.log(`  ${account.role.padEnd(10)} ${account.email} / ${account.password}`);
    }
  } finally {
    await pool.end();
  }
}

// Run only when executed directly (npm run seed), not when imported by tests.
const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(path.resolve(entrypoint)).href) {
  await main();
}
