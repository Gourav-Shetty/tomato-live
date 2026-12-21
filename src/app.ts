import Fastify, { type FastifyInstance } from "fastify";
import jwt from "@fastify/jwt";
import type { Pool } from "pg";
import type { Config } from "./config.js";
import { createPool } from "./db/pool.js";
import { authenticate } from "./auth/guards.js";
import { authRoutes } from "./modules/auth/routes.js";
import { evalRoutes } from "./modules/eval/routes.js";
import { orderRoutes } from "./modules/orders/routes.js";
import { errorHandler, notFoundHandler, registerOpenApi } from "./errors.js";

declare module "fastify" {
  interface FastifyInstance {
    /** Postgres pool owned by this app instance; closed with the app. */
    db: Pool;
  }
}

/**
 * Build the Fastify application. Plugins and routes are registered here so
 * tests can exercise the app through `app.inject` without opening a socket.
 */
export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });

  const db = createPool(config.databaseUrl);
  app.decorate("db", db);
  app.addHook("onClose", async () => {
    await db.end();
  });

  await app.register(jwt, { secret: config.jwtSecret, sign: { expiresIn: "7d" } });

  await registerOpenApi(app);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);

  app.decorate("authenticate", authenticate);

  app.get("/healthz", async () => ({ status: "ok" }));
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(orderRoutes, { prefix: "/api/orders" });
  if (config.evalMode) {
    await app.register(evalRoutes, { prefix: "/api/eval" });
  }

  return app;
}
