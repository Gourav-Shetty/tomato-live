import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { FastifyError, FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { AppError } from "../src/errors.js";

/** Build a Fastify-style error for test-only routes. */
function fastifyError(message: string, statusCode: number, code: string): FastifyError {
  const error = new Error(message) as FastifyError;
  error.statusCode = statusCode;
  error.code = code;
  return error;
}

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
    // Test-only routes exercising each errorHandler branch.
    app.get("/__test/app-error", async () => {
      throw new AppError("CONFLICT", 409, "Already accepted", { offer_id: "offer-1" });
    });
    app.get("/__test/unauthorized", async () => {
      throw fastifyError("No Authorization was found in request.headers", 401, "FST_JWT_NO_AUTHORIZATION_IN_HEADER");
    });
    app.get("/__test/client-error", async () => {
      throw fastifyError("Unsupported Media Type: text/plain", 415, "FST_ERR_CTP_INVALID_MEDIA_TYPE");
    });
    app.get("/__test/boom", async () => {
      throw new Error("secret");
    });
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

  it("redacts a token in the not-found message", async () => {
    const res = await app.inject({ method: "GET", url: "/nope?token=super-secret" });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("NOT_FOUND");
    expect(res.body).not.toContain("super-secret");
    expect(res.json().error.message).toContain("token=[redacted]");
  });

  it("serves openapi", async () => {
    const res = await app.inject({ method: "GET", url: "/docs/json" });
    expect(res.statusCode).toBe(200);
    expect(res.json().openapi).toMatch(/^3\./);
  });

  it("maps AppError to its status, code, message and details", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/app-error" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "CONFLICT",
      message: "Already accepted",
      details: { offer_id: "offer-1" },
    });
  });

  it("maps JWT errors to 401 UNAUTHORIZED", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/unauthorized" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("UNAUTHORIZED");
    expect(res.json().error.details).toBeNull();
  });

  it("honors 4xx client error status codes", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/client-error" });
    expect(res.statusCode).toBe(415);
    expect(res.json().error.code).toBe("FST_ERR_CTP_INVALID_MEDIA_TYPE");
    expect(res.json().error.message).toBe("Unsupported Media Type: text/plain");
  });

  it("masks unknown errors as 500 INTERNAL without leaking the message", async () => {
    const res = await app.inject({ method: "GET", url: "/__test/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("INTERNAL");
    expect(res.json().error.message).toBe("Internal server error");
    expect(res.body).not.toContain("secret");
  });
});
