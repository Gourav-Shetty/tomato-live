import { Redis } from "ioredis";

/** Receives connection-level Redis failures so the app can log them. */
export type RedisErrorListener = (error: Error) => void;

/**
 * Create the shared Redis client.
 *
 * Connection is intentionally not awaited: the app must start (and answer
 * `/healthz`) even when Redis is down. ioredis reconnects in the background and
 * reports failures as `error` events, which are forwarded to `onError` instead
 * of crashing the process.
 */
export function createRedis(url: string, onError?: RedisErrorListener): Redis {
  const redis = new Redis(url, {
    // Bound how long one command waits while the connection is down.
    maxRetriesPerRequest: 3,
  });
  redis.on("error", (error: Error) => {
    onError?.(error);
  });
  return redis;
}

/** Close the client without hanging when Redis is unreachable. */
export async function closeRedis(redis: Redis): Promise<void> {
  if (redis.status === "ready") {
    try {
      await redis.quit();
      return;
    } catch {
      // QUIT failed (connection dropped meanwhile); force a disconnect below.
    }
  }
  redis.disconnect();
}
