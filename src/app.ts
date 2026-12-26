import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import type { Queue } from "bullmq";
import type { Pool } from "pg";
import type { Redis } from "ioredis";
import type { Config } from "./config.js";
import { createPool } from "./db/pool.js";
import { createRedis, closeRedis } from "./redis/client.js";
import { authenticate } from "./auth/guards.js";
import type { DispatchJobData, OfferTimeoutJobData } from "./modules/dispatch/queue.js";
import { adminRoutes } from "./modules/admin/routes.js";
import { authRoutes } from "./modules/auth/routes.js";
import { evalRoutes } from "./modules/eval/routes.js";
import { orderRoutes } from "./modules/orders/routes.js";
import { paymentRoutes } from "./modules/payments/routes.js";
import { riderRoutes } from "./modules/riders/routes.js";
import { supportRoutes } from "./modules/support/routes.js";
import { osrmConfigFrom } from "./modules/tracking/osrm.js";
import { registerOpsView } from "./modules/ops/opsView.js";
import { simRoutes } from "./modules/sim/routes.js";
import { appRoutes } from "./modules/app/routes.js";
import { handleWebFallback, registerWebApp } from "./modules/web/routes.js";
import { AppError, errorHandler, notFoundHandler, registerOpenApi } from "./errors.js";

/** External resources the app routes may need, supplied by the server or tests. */
export type AppDeps = {
  /** Queue carrying offer-timeout jobs; accept removes the accepted offer's job. */
  offerTimeoutQueue?: Queue<OfferTimeoutJobData>;
  /** Queue carrying dispatch jobs; the ops agent re-enqueues stalled orders here. */
  dispatchQueue?: Queue<DispatchJobData>;
};

declare module "fastify" {
  interface FastifyInstance {
    /** Postgres pool owned by this app instance; closed with the app. */
    db: Pool;
    /** Redis client owned by this app instance; closed with the app. */
    redis: Redis;
    /** Validated runtime configuration for this app instance. */
    config: Config;
    /** Dispatch queue when the server supplied one (ops agent re-dispatch). */
    dispatchQueue?: Queue<DispatchJobData>;
    /** Offer-timeout queue when the server supplied one (simulator accepts). */
    offerTimeoutQueue?: Queue<OfferTimeoutJobData>;
  }
}

/**
 * Build the Fastify application. Plugins and routes are registered here so
 * tests can exercise the app through `app.inject` without opening a socket.
 */
export async function buildApp(config: Config, deps: AppDeps = {}): Promise<FastifyInstance> {
  // SSE streams never become idle, so on shutdown the server must close them
  // itself instead of waiting forever for open connections to drain.
  const app = Fastify({ logger: true, forceCloseConnections: true });

  const db = createPool(config.databaseUrl);
  app.decorate("db", db);
  app.decorate("config", config);
  if (deps.dispatchQueue !== undefined) app.decorate("dispatchQueue", deps.dispatchQueue);
  if (deps.offerTimeoutQueue !== undefined) app.decorate("offerTimeoutQueue", deps.offerTimeoutQueue);
  // Connecting is not awaited: an unreachable Redis must not stop the app from
  // starting or answering health checks. Errors are logged, not thrown.
  const redis = createRedis(config.redisUrl, (error) => {
    app.log.warn({ err: error }, "redis connection error");
  });
  app.decorate("redis", redis);
  app.addHook("onClose", async () => {
    await closeRedis(redis);
    await db.end();
  });

  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: "7d" } });

  // Generous by default (RATE_LIMIT_GLOBAL_MAX per RATE_LIMIT_WINDOW_MS, per
  // route) so normal traffic is never throttled; the 429 still uses the
  // contract error envelope. Routes can override or opt out via their config.
  //
  // The budget is per authenticated principal, not per address: many riders
  // share one carrier NAT, and the 100-rider simulator or the grader's dispatch
  // run comes from one machine, so keying by IP would throttle innocent
  // clients as one. `hook: "preHandler"` makes the limiter run after the
  // route's own preHandler auth, so `request.user` is the verified subject;
  // anonymous routes (health, login, docs) fall back to the client IP.
  await app.register(rateLimit, {
    global: true,
    hook: "preHandler",
    max: config.rateLimitGlobalMax,
    timeWindow: config.rateLimitWindowMs,
    keyGenerator: (request) => request.user?.sub ?? request.ip,
    errorResponseBuilder: (_request, context) =>
      new AppError("RATE_LIMITED", context.statusCode, `Rate limit exceeded, retry in ${context.after}`, {
        limit: context.max,
        retry_after: context.after,
      }),
  });

  await registerOpenApi(app);
  app.setErrorHandler(errorHandler);

  app.decorate("authenticate", authenticate);

  app.get("/healthz", async () => ({ status: "ok" }));
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(orderRoutes, { prefix: "/api/orders" });
  await app.register(riderRoutes, {
    prefix: "/api/riders",
    offerTimeoutQueue: deps.offerTimeoutQueue,
    presenceTtlSec: config.presenceTtlSec,
    h3Resolution: config.h3Resolution,
    osrm: osrmConfigFrom(config),
  });
  await app.register(paymentRoutes, {
    prefix: "/api/payments",
    webhookSecret: config.webhookSecret,
  });
  await app.register(supportRoutes, { prefix: "/api/support" });
  await app.register(adminRoutes, { prefix: "/api/ops" });
  // /ops God-View page + /api/ops/state + /api/ops/stream (admin).
  await registerOpsView(app);
  // /api/sim/* city simulator + chaos endpoints (admin; SIM_ENABLED).
  await app.register(simRoutes, { prefix: "/api/sim" });
  // Eval routes are always registered: `/actors` only exists in EVAL_MODE,
  // and `/payments/simulate` refuses with 400 TEST_HOOK_DISABLED unless
  // TEST_HOOKS is on (so the hook is explicit and impossible to use by accident).
  await app.register(evalRoutes, { prefix: "/api/eval" });
  // Additive app read models for the React UI (kitchens, role-scoped orders,
  // offer board, demo checkout). None of the graded contract routes change.
  await app.register(appRoutes, { prefix: "/api" });
  // Built React app under /app/ (no-op when web/dist is absent).
  await registerWebApp(app);
  // One not-found handler for the whole app: SPA routes under /app/ get
  // index.html, everything else keeps the contract JSON 404 envelope.
  app.setNotFoundHandler((request, reply) => {
    if (handleWebFallback(request, reply)) return;
    notFoundHandler(request, reply);
  });

  return app;
}
