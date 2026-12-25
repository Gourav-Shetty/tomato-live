import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { startOfflineSweeper } from "./modules/riders/offlineSweeper.js";
import { startZombieSweeper } from "./modules/riders/zombieSweeper.js";
import {
  createDispatchQueue,
  createOfferTimeoutQueue,
  enqueueDispatch,
} from "./modules/dispatch/queue.js";
import { createDispatchWorker } from "./modules/dispatch/worker.js";
import { createOfferTimeoutWorker } from "./modules/dispatch/timeoutService.js";
import { startDispatchReconciler } from "./modules/dispatch/reconciler.js";
import { setDispatchOnReady } from "./modules/orders/statusService.js";
import {
  OutboxRelay,
  publishOutboxEvent,
  setActiveOutboxRelay,
} from "./modules/outbox/outbox.js";
import { osrmConfigFrom } from "./modules/tracking/osrm.js";

const config = loadConfig(process.env);
// The queues are created first so the app's accept route can remove an
// accepted offer's timeout job; they get their own BullMQ-managed Redis
// connections (a worker's blocking connection must not be the app's normal
// client), while the worker still uses the app's pool and Redis client.
const dispatchQueue = createDispatchQueue(config.redisUrl);
const offerTimeoutQueue = createOfferTimeoutQueue(config.redisUrl);
const app = await buildApp(config, { offerTimeoutQueue, dispatchQueue });

// The sweeper reuses the app's Postgres pool and Redis client. Its timer is
// unref'd, so it never keeps the process alive on its own.
const stopOfflineSweeper = startOfflineSweeper({
  redis: app.redis,
  db: app.db,
  onError: (error) => app.log.error({ err: error }, "offline sweeper failed"),
});

// Zombie-rider dead-man switch: a rider whose 60 s heartbeat expired while
// carrying an order is revoked pre-pickup (and re-dispatched) or flagged
// at-risk post-pickup (incident + SSE warning + HITL force-cancel ticket).
const stopZombieSweeper = startZombieSweeper(
  {
    db: app.db,
    redis: app.redis,
    dispatchQueue,
    onError: (error) => app.log.error({ err: error }, "zombie sweeper failed"),
  },
  config.zombieSweepMs,
);

const dispatchWorker = createDispatchWorker({
  db: app.db,
  redis: app.redis,
  dispatchQueue,
  offerTimeoutQueue,
  offerTimeoutMs: config.offerTimeoutMs,
  redisUrl: config.redisUrl,
  initialRadiusKm: config.dispatchInitialRadiusKm,
  maxRadiusKm: config.dispatchMaxRadiusKm,
  radiusStepKm: config.dispatchRadiusStepKm,
  h3Resolution: config.h3Resolution,
  h3SurgeAlpha: config.h3SurgeAlpha,
  osrm: osrmConfigFrom(config),
  returningLookaheadSec: config.returningLookaheadSec,
  returningMaxKm: config.returningMaxKm,
  onError: (error) => app.log.error({ err: error }, "dispatch worker error"),
});

// The timeout worker expires a pending offer when its 30 s timer fires and
// hands the order back to dispatch when it is still READY and unassigned.
const offerTimeoutWorker = createOfferTimeoutWorker({
  db: app.db,
  redis: app.redis,
  dispatchQueue,
  redisUrl: config.redisUrl,
  onError: (error) => app.log.error({ err: error }, "offer timeout worker error"),
});

// Transactional outbox relay: drains staged events in id order to the order /
// rider channels and the global ops:live-stream. A READY event also enqueues
// dispatch, so a Redis blip right after the READY commit cannot strand an order.
const outboxRelay = new OutboxRelay({
  db: app.db,
  intervalMs: config.outboxPollMs,
  publish: async (topic, payload) => {
    await publishOutboxEvent(app.redis, topic, payload, (error) =>
      app.log.error({ err: error }, "outbox publish failed"),
    );
    if (topic === "order.ready" && typeof payload.order_id === "string") {
      await enqueueDispatch(dispatchQueue, payload.order_id);
    }
  },
  onError: (error) => app.log.error({ err: error }, "outbox relay failed"),
});
setActiveOutboxRelay(outboxRelay);
outboxRelay.start();

// The READY handler only enqueues (with the JIT hold delay when present). It
// never throws: the READY change is already committed, so a failed enqueue is
// logged and retried by the outbox relay / reconciler (the per-order job id
// dedupes).
setDispatchOnReady(async (orderId, delayMs) => {
  try {
    await enqueueDispatch(dispatchQueue, orderId, delayMs);
  } catch (error) {
    app.log.error({ err: error, orderId }, "failed to enqueue dispatch");
  }
});

// Last line of defence for a lost enqueue: every READY, paid, unassigned
// order without a live offer or dispatch job is enqueued again. The per-order
// job id makes this safe to race with the READY hook.
const stopDispatchReconciler = startDispatchReconciler({
  db: app.db,
  dispatchQueue,
  onError: (error) => app.log.error({ err: error }, "dispatch reconciler failed"),
});

/** Stop the workers and the queues before the app's own connections close. */
async function stopDispatch(): Promise<void> {
  stopDispatchReconciler();
  outboxRelay.stop();
  setActiveOutboxRelay(null);
  await offerTimeoutWorker.close();
  await dispatchWorker.close();
  await dispatchQueue.close();
  await offerTimeoutQueue.close();
}

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  stopOfflineSweeper();
  stopZombieSweeper();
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
  stopZombieSweeper();
  await stopDispatch().catch(() => undefined);
  process.exit(1);
}
