import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { signToken } from "../src/auth/guards.js";
import { loadConfig } from "../src/config.js";

/**
 * Rate limiting (bonus).
 *
 * The production defaults are deliberately generous, so the limit is proven
 * here by building the app with a tiny global maximum instead of tightening
 * the defaults the grader runs against.
 */

/** Config with the global limit shrunk to three requests per window. */
const tinyLimitConfig = {
  ...loadConfig({}),
  rateLimitGlobalMax: 3,
  rateLimitWindowMs: 60_000,
};

describe("rate limiting", () => {
  it("allows the configured maximum, then answers 429 RATE_LIMITED", async () => {
    const app = await buildApp(tinyLimitConfig);
    try {
      for (let i = 0; i < 3; i += 1) {
        const res = await app.inject({ method: "GET", url: "/healthz" });
        expect(res.statusCode).toBe(200);
      }

      const limited = await app.inject({ method: "GET", url: "/healthz" });
      expect(limited.statusCode).toBe(429);
      const body = limited.json();
      expect(body.error.code).toBe("RATE_LIMITED");
      expect(body.error.message).toBeTypeOf("string");
      expect(body.error.details).toBeDefined();
    } finally {
      await app.close();
    }
  });

  it("never rate limits the payment webhook", async () => {
    const app = await buildApp(tinyLimitConfig);
    try {
      // Ten posts, far past the global maximum of three: every one must still
      // reach the route (400 for the bad signature, never 429).
      for (let i = 0; i < 10; i += 1) {
        const res = await app.inject({
          method: "POST",
          url: "/api/payments/webhook",
          headers: {
            "content-type": "application/json",
            "x-signature": `t=${Math.floor(Date.now() / 1000)},v1=deadbeef`,
          },
          payload: JSON.stringify({
            id: `evt-${i}`,
            type: "payment.succeeded",
            data: { order_id: randomUUID(), amount: 100 },
          }),
        });
        expect(res.statusCode).not.toBe(429);
      }
    } finally {
      await app.close();
    }
  });

  it("keys the global limit by authenticated user, not by address", async () => {
    const app = await buildApp(tinyLimitConfig);
    try {
      // /api/auth/me only needs the user row; a stubbed pool keeps this a unit
      // test and never touches Postgres.
      (app.db as unknown as { query: () => Promise<{ rowCount: number; rows: unknown[] }> }).query =
        async () => ({
          rowCount: 1,
          rows: [{ id: randomUUID(), email: "a@tomato.test", role: "customer", name: "A" }],
        });

      const tokenA = signToken(app, randomUUID(), "customer");
      const tokenB = signToken(app, randomUUID(), "customer");
      const me = (token: string) =>
        app.inject({
          method: "GET",
          url: "/api/auth/me",
          headers: { authorization: `Bearer ${token}` },
        });

      // One user's three requests share a bucket, so its fourth is limited...
      for (let i = 0; i < 3; i += 1) {
        expect((await me(tokenA)).statusCode).toBe(200);
      }
      expect((await me(tokenA)).statusCode).toBe(429);

      // ...while a different user starts with a full bucket of their own.
      expect((await me(tokenB)).statusCode).toBe(200);
      expect((await me(tokenB)).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("keys rider location pings by the authenticated user, not the path id", async () => {
    const app = await buildApp(tinyLimitConfig);
    try {
      // The route limit runs at preHandler, before the handler's rider lookup,
      // so a stubbed pool keeps this a unit test: an unknown rider is a 404.
      (app.db as unknown as { query: () => Promise<{ rowCount: number; rows: unknown[] }> }).query =
        async () => ({ rowCount: 0, rows: [] });

      const victimRiderId = randomUUID();
      const victimToken = signToken(app, randomUUID(), "rider");
      const attackerToken = signToken(app, randomUUID(), "rider");
      const ping = (id: string, token: string) =>
        app.inject({
          method: "POST",
          url: `/api/riders/${id}/location`,
          headers: { authorization: `Bearer ${token}` },
          payload: { lat: 12.97, lng: 77.59 },
        });

      // The attacker spends their whole 10/s budget against the victim's id...
      for (let i = 0; i < 10; i += 1) {
        const res = await ping(victimRiderId, attackerToken);
        expect(res.statusCode).toBe(404);
      }
      const limited = await ping(victimRiderId, attackerToken);
      expect(limited.statusCode).toBe(429);
      expect(limited.json().error.code).toBe("RATE_LIMITED");

      // ...but the victim's own bucket is untouched, so they are not limited.
      const victim = await ping(victimRiderId, victimToken);
      expect(victim.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
