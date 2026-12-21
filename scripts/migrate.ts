import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.js";
import { createPool } from "../src/db/pool.js";
import { runMigrations } from "../src/db/migrate.js";

const config = loadConfig(process.env);
const pool = createPool(config.databaseUrl);

try {
  const applied = await runMigrations(
    pool,
    fileURLToPath(new URL("../src/db/migrations", import.meta.url)),
  );
  console.log(
    applied.length === 0
      ? "No pending migrations."
      : `Applied migrations: ${applied.join(", ")}`,
  );
} finally {
  await pool.end();
}
