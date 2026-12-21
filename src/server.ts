import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { startOfflineSweeper } from "./modules/riders/offlineSweeper.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  enqueueDispatch,
} from "./modules/dispatch/queue.js";
import { createDispatchWorker } from "./modules/dispatch/worker.js";
import { setDispatchOnReady } from "./modules/orders/statusService.js";

const config = loadConfig(process.env);
const app = await buildApp(config);

// The sweeper reuses the app's Postgres pool and Redis client. Its timer is
// unref'd, so it never keeps the process alive on its own.
const stopOfflineSweeper = startOfflineSweeper({
  redis: app.redis,
  db: app.db,
  onError: (error) => app.log.error({ err: error }, "offline sweeper failed"),
});

// The dispatch queue/worker get their own BullMQ-managed Redis connections
// (a worker's blocking connection must not be the app's normal client); the
// worker still uses the app's pool and Redis client for its actual work.
const dispatchQueue = createDispatchQueue(config.redisUrl);
const offerTimeoutQueue = createOfferTimeoutQueue(config.redisUrl);
const dispatchWorker = createDispatchWorker({
  db: app.db,
  redis: app.redis,
  dispatchQueue,
  offerTimeoutQueue,
  offerTimeoutMs: config.offerTimeoutMs,
  redisUrl: config.redisUrl,
  onError: (error) => app.log.error({ err: error }, "dispatch worker error"),
});

// The READY handler only enqueues. It never throws: the READY change is
// already committed, so a failed enqueue is logged and retried by the next
// READY re-post (the per-order job id dedupes).
setDispatchOnReady(async (orderId) => {
  try {
    await enqueueDispatch(dispatchQueue, orderId);
  } catch (error) {
    app.log.error({ err: error, orderId }, "failed to enqueue dispatch");
  }
});

/** Stop the worker and the queues before the app's own connections close. */
async function stopDispatch(): Promise<void> {
  await dispatchWorker.close();
  await dispatchQueue.close();
  await offerTimeoutQueue.close();
}

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopOfflineSweeper();
  app.log.info({ signal }, "shutting down");

  try {
    // Closes the worker, the queues, the Postgres pool and the Redis client.
    await stopDispatch();
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => void shutdown(signal));
}

try {
  await app.listen({ port: config.port, host: "0.0.0.0" });
} catch (err) {
  app.log.error(err);
  stopOfflineSweeper();
  await stopDispatch().catch(() => undefined);
  process.exit(1);
}
