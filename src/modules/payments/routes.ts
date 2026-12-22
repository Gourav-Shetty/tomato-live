import type { FastifyInstance } from "fastify";
import { AppError } from "../../errors.js";
import { verifySignature } from "./signature.js";
import { parseWebhookEvent, processWebhook } from "./service.js";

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
 * everywhere else.
 */
export async function paymentRoutes(app: FastifyInstance, opts: PaymentRoutesOptions): Promise<void> {
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });

  app.post<{ Body: Buffer }>(
    "/webhook",
    {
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
      const result = verifySignature({
        secret: opts.webhookSecret,
        header: typeof header === "string" ? header : undefined,
        rawBody,
        nowSec: Math.floor(Date.now() / 1000),
      });
      if (!result.ok) {
        throw new AppError(
          result.code,
          400,
          result.code === "STALE_TIMESTAMP"
            ? "Webhook timestamp is outside the replay window"
            : "Invalid webhook signature",
        );
      }

      // Only after verification: never JSON.parse attacker-controlled bytes.
      const event = parseWebhookEvent(rawBody);
      const ack = await processWebhook({ db: app.db }, event, result.timestamp);
      return reply.code(200).send(ack);
    },
  );
}
