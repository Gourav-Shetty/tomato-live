import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

describe("errors and openapi", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp(loadConfig({}));
    // Test-only route: exercises Fastify's schema validation. Never registered
    // in production code.
    app.post(
      "/__test/echo",
      {
        schema: {
          body: {
            type: "object",
            required: ["n"],
            properties: { n: { type: "integer" } },
          },
        },
      },
      async (request) => request.body,
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it("formats validation errors", async () => {
    const res = await app.inject({ method: "POST", url: "/__test/echo", payload: { n: "not-a-number" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
    expect(res.json().error.message).toBeTypeOf("string");
  });

  it("formats not found", async () => {
    const res = await app.inject({ method: "GET", url: "/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
  });

  it("serves openapi", async () => {
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    expect(res.json().openapi).toMatch(/^3\./);
  });
});
