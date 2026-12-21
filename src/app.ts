import Fastify, { type FastifyInstance } from "fastify";
import type { Config } from "./config.js";

/**
 * Build the Fastify application. Plugins and routes are registered here so
 * tests can exercise the app through `app.inject` without opening a socket.
 */
export async function buildApp(config: Config): Promise<FastifyInstance> {
  const app = Fastify({ logger: true });

  app.get("/healthz", async () => ({ status: "ok" }));

  return app;
}
