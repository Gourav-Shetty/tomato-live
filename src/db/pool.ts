import { Pool } from "pg";

/**
 * Create the Postgres connection pool for one database URL.
 *
 * `max: 5` keeps the process inside the 0.5 GB Railway service budget; the
 * dispatch worker and the API share one small pool each.
 */
export function createPool(databaseUrl: string): Pool {
  return new Pool({ connectionString: databaseUrl, max: 5 });
}
