import type { FastifyInstance } from "fastify";
import { AppError } from "../../errors.js";
import { processWebhook } from "./service.js";

export type PaymentRoutesOptions = {
  /** Shared HMAC secret from configuration; never logged. */
  webhookSecret: string;
};

/**
 * Payment routes, registered under `/api/payments`.
 *
 * The webhook is the only route in the API that needs the exact request
 * bytes, so the raw-body content type parser is registered inside this
 * plugin scope: Fastify's encapsulation keeps the default JSON parser
 * everywhere else. Verification and processing live in the service; this
 * route only forwards the raw bytes and the signature header.
 */
export async function paymentRoutes(app: FastifyInstance, opts: PaymentRoutesOptions): Promise<void> {
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  app.post<{ Body: Buffer }>(
    "/webhook",
    {
      // Provider events are signed and idempotent, and dropping one is worse
      // than any abuse it could carry: never rate limit this route.
      config: { rateLimit: false },
      schema: {
        tags: ["payments"],
        summary: "Receive a signed payment-provider webhook",
        // No body schema on purpose: the body is raw bytes at this point and
        // is only parsed after the signature proves where it came from.
      },
    },
    async (request, reply) => {
      const rawBody = request.body;
      if (!Buffer.isBuffer(rawBody)) {
        // No body or a different content type: there is nothing to verify.
        throw new AppError("INVALID_SIGNATURE", 400, "Invalid webhook signature");
      }

      const header = request.headers["x-signature"];
      const result = await processWebhook(
        {
          db: app.db,
          redis: app.redis,
          webhookSecret: opts.webhookSecret,
          onError: (error) => request.log.error({ err: error }, "payment event publish failed"),
        },
        rawBody,
        typeof header === "string" ? header : undefined,
      );
      return reply.code(result.status).send(result.body);
    },
  );
}
