import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/**
 * Serve the built React app (web/dist) under `/app/`.
 *
 * The API-only test suite does not build the frontend, so when `web/dist` is
 * absent this is a no-op and every route behaves exactly as before. When the
 * bundle exists, `/` redirects to `/app/`, static assets are served from
 * `/app/assets/*`, and `handleWebFallback` (called from the single not-found
 * handler in app.ts) returns index.html for client-side routes so a refresh on
 * `/app/customer/orders/...` still works.
 */
export function webDistPath(): string {
  return fileURLToPath(new URL("../../../web/dist", import.meta.url));
}

export async function registerWebApp(app: FastifyInstance): Promise<void> {
  const root = webDistPath();
  if (!existsSync(root)) return;

  await app.register(fastifyStatic, {
    root,
    prefix: "/app/",
    wildcard: true,
    index: ["index.html"],
  });

  app.get("/", async (_request, reply) => reply.redirect("/app/"));
  app.get("/app", async (_request, reply) => reply.redirect("/app/"));
}

/**
 * SPA fallback: a GET under `/app/` that is not a file (no extension) gets
 * index.html. Returns true when it handled the request.
 */
export function handleWebFallback(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!existsSync(webDistPath())) return false;
  const path = request.url.split("?")[0] ?? "";
  const isAppRoute = request.method === "GET" && (path === "/app" || path.startsWith("/app/"));
  const looksLikeFile = /\.[a-zA-Z0-9]+$/.test(path);
  if (!isAppRoute || looksLikeFile) return false;
  void reply.type("text/html; charset=utf-8").sendFile("index.html");
  return true;
}
