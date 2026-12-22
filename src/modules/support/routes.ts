import type { FastifyInstance } from "fastify";
import { answerSupportQuestion, type SupportInput } from "./service.js";

/**
 * Support routes, registered under `/api/support`.
 *
 * One endpoint: ask a question about an order. It is authenticated for every
 * role; which order a caller may see is decided per order by the support
 * service (the same object-level rules as `GET /api/orders/:id`).
 */

const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";

const askBodySchema = {
  type: "object",
  required: ["question"],
  properties: {
    question: { type: "string", minLength: 1, maxLength: 2000 },
    order_id: { type: "string", pattern: UUID_PATTERN },
  },
} as const;

export async function supportRoutes(app: FastifyInstance): Promise<void> {
  app.post<{ Body: SupportInput }>(
    "/ask",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["support"],
        summary: "Ask a grounded support question about an order",
        body: askBodySchema,
      },
    },
    async (request) =>
      answerSupportQuestion(
        { db: app.db, redis: app.redis },
        { userId: request.user.sub, role: request.user.role },
        request.body,
      ),
  );
}
