import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";

/**
 * Error with an explicit HTTP status and stable machine-readable code.
 * Thrown by routes/services and mapped by `errorHandler`.
 */
export class AppError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export type ErrorPayload = {
  error: {
    code: string;
    message: string;
    details: unknown;
  };
};

function errorPayload(code: string, message: string, details: unknown = null): ErrorPayload {
  return { error: { code, message, details } };
}

function isJwtError(error: FastifyError): boolean {
  return error.statusCode === 401 || (typeof error.code === "string" && error.code.startsWith("FST_JWT"));
}

/**
 * Global error handler. Every response uses the contract shape
 * `{"error":{"code","message","details"}}`.
 */
export function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof AppError) {
    void reply.code(error.status).send(errorPayload(error.code, error.message, error.details ?? null));
    return;
  }

  if (error.validation) {
    void reply
      .code(400)
      .send(errorPayload("VALIDATION_ERROR", error.message || "Request validation failed", error.validation));
    return;
  }

  if (isJwtError(error)) {
    void reply.code(401).send(errorPayload("UNAUTHORIZED", "Unauthorized"));
    return;
  }

  // Client errors (malformed JSON, unsupported media type, rate limit, ...)
  // keep their 4xx status and code: they are the client's mistake, not an
  // outage. 5xx or missing status codes stay masked below.
  const statusCode = error.statusCode;
  if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
    void reply.code(statusCode).send(errorPayload(error.code ?? "BAD_REQUEST", error.message));
    return;
  }

  // Unknown errors: log the real cause, never leak it to the client.
  request.log.error(error);
  void reply.code(500).send(errorPayload("INTERNAL", "Internal server error"));
}

/**
 * Handler for unmatched routes.
 */
export function notFoundHandler(request: FastifyRequest, reply: FastifyReply): void {
  // A mistyped track URL can carry ?token=: never echo the JWT back (the
  // response is also logged), so redact it the way the track serializer does.
  const url = request.url.replace(/([?&]token=)[^&]*/gi, "$1[redacted]");
  void reply.code(404).send(errorPayload("NOT_FOUND", `Route ${request.method}:${url} not found`));
}

/**
 * Register OpenAPI generation and the Swagger UI at `/docs`
 * (spec JSON at `/docs/json`).
 */
export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      info: { title: "Tomato Live API", version: "1.0.0" },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
}
