import type { Redis } from "ioredis";
import type { Pool } from "pg";
import {
  onlineKey,
  PRESENCE_TTL_SEC,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
} from "./presence.js";

/** Everything a single sweep needs: Redis presence state, Postgres and a clock. */
export type OfflineSweepDeps = {
  redis: Redis;
  db: Pool;
  now: Date;
};

/** Dependencies of the repeating sweeper; `onError` receives sweep failures. */
export type OfflineSweeperDeps = {
  redis: Redis;
  db: Pool;
  onError?: (error: unknown) => void;
};

/**
 * Garbage-collect riders whose presence key expired.
 *
 * The presence TTL is the source of truth for "online", so a rider whose
 * `riders:online:<id>` key is gone is offline even when it is still in the GEO
 * index. For each such rider this removes the stale GEO and last-ping entries
 * and batches `riders.status = 'offline'` into one Postgres statement. Returns
 * the ids that were marked offline.
 */
export async function sweepOfflineRiders(deps: OfflineSweepDeps): Promise<string[]> {
  const { redis, db, now } = deps;
  const cutoff = now.getTime() - PRESENCE_TTL_SEC * 1000;

  // Exclusive upper bound: exactly 60 s old is still inside the presence window.
  const candidates = await redis.zrangebyscore(RIDERS_LAST_PING_KEY, "-inf", `(${cutoff}`);
  if (candidates.length === 0) return [];

  // One round trip for all presence keys; a non-null value means still online.
  const presence = await redis.mget(candidates.map(onlineKey));
  const offline = candidates.filter((_, index) => presence[index] === null);
  if (offline.length === 0) return [];

  // Postgres first: if this fails, the ids stay in `riders:last_ping` and the
  // next sweep retries them. The update is idempotent, so a retry after a
  // partial failure is safe.
  await db.query("UPDATE riders SET status = 'offline' WHERE id = ANY($1::uuid[])", [offline]);

  const results = await redis
    .pipeline()
    .zrem(RIDERS_LAST_PING_KEY, ...offline)
    .zrem(RIDERS_GEO_KEY, ...offline)
    .exec();
  if (results) {
    for (const [error] of results) {
      if (error) throw error;
    }
  }

  return offline;
}

/**
 * Start the offline sweeper on an interval. The timer is `unref()`ed so it
 * never keeps the process alive, and the returned function stops it.
 *
 * A slow sweep never overlaps the next tick, and a failed sweep is reported to
 * `onError` without stopping the interval.
 */
export function startOfflineSweeper(
  deps: OfflineSweeperDeps,
  intervalMs = 15000,
): () => void {
  let sweeping = false;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    sweepOfflineRiders({ redis: deps.redis, db: deps.db, now: new Date() })
      .catch((error: unknown) => deps.onError?.(error))
      .finally(() => {
        sweeping = false;
      });
  }, intervalMs);
  timer.unref();

  return () => clearInterval(timer);
}
