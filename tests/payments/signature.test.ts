import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { verifySignature } from "../../src/modules/payments/signature.js";

/**
 * Webhook signature verification.
 *
 * The pure section pins the HMAC contract: `<t>.<raw bytes>`, constant-time
 * compare, a 300 s replay window and INVALID_SIGNATURE for anything malformed.
 * The route section proves the raw-body parser is scoped to the webhook route
 * (the rest of the API keeps Fastify's JSON parser) and that verification
 * happens before the body is parsed.
 */

const SECRET = "whsec_test";
const body = Buffer.from(
  JSON.stringify({ id: "evt_1", type: "payment.succeeded", data: { order_id: "o1", amount: 100 } }),
);

/** The provider's header format: `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. */
function sign(secret: string, timestamp: number, raw: Buffer | string): string {
  const hmac = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex");
  return `t=${timestamp},v1=${hmac}`;
}

/** Flip one hex character of the signature so the MAC no longer matches. */
function forge(header: string): string {
  const [tPart, v1Part] = header.split(",");
  const hex = v1Part.slice("v1=".length);
  const flipped = (hex[0] === "a" ? "b" : "a") + hex.slice(1);
  return `${tPart},v1=${flipped}`;
}

describe("verifySignature", () => {
  it("accepts a valid signature", () => {
    const header = sign(SECRET, 1700000000, body);
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000005 })).toEqual({
      ok: true,
      timestamp: 1700000000,
    });
  });

  it("accepts a timestamp exactly at the tolerance edge", () => {
    const header = sign(SECRET, 1700000000, body);
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000300 }).ok).toBe(true);
  });

  it("rejects a forged signature", () => {
    const header = forge(sign(SECRET, 1700000000, body));
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000005 })).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects a tampered body", () => {
    const header = sign(SECRET, 1700000000, body);
    const tampered = Buffer.from(body.toString().replace("100", "999"));
    expect(verifySignature({ secret: SECRET, header, rawBody: tampered, nowSec: 1700000005 })).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects the right signature under the wrong secret", () => {
    const header = sign("whsec_other", 1700000000, body);
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000005 })).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects a stale timestamp", () => {
    const header = sign(SECRET, 1700000000, body);
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000400 })).toMatchObject({
      ok: false,
      code: "STALE_TIMESTAMP",
    });
  });

  it("rejects a timestamp too far in the future", () => {
    const header = sign(SECRET, 1700000400, body);
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000000 })).toMatchObject({
      ok: false,
      code: "STALE_TIMESTAMP",
    });
  });

  it("honours a custom tolerance", () => {
    const header = sign(SECRET, 1700000000, body);
    expect(
      verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000010, toleranceSec: 5 }),
    ).toMatchObject({ ok: false, code: "STALE_TIMESTAMP" });
  });

  it("rejects a malformed header", () => {
    expect(verifySignature({ secret: SECRET, header: "v1=abc", rawBody: body, nowSec: 1700000005 })).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects a missing header", () => {
    expect(verifySignature({ secret: SECRET, header: undefined, rawBody: body, nowSec: 1700000005 })).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects a non-hex signature", () => {
    const header = `t=1700000000,v1=${"zz".repeat(32)}`;
    expect(verifySignature({ secret: SECRET, header, rawBody: body, nowSec: 1700000005 })).toMatchObject({
      ok: false,
      code: "INVALID_SIGNATURE",
    });
  });

  it("rejects a non-numeric timestamp", () => {
    const hmac = createHmac("sha256", SECRET).update(`abc.`).update(body).digest("hex");
    expect(
      verifySignature({ secret: SECRET, header: `t=abc,v1=${hmac}`, rawBody: body, nowSec: 1700000005 }),
    ).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
  });
});

describe("POST /api/payments/webhook", () => {
  const nowSec = () => Math.floor(Date.now() / 1000);

  it("accepts a validly signed webhook and reports the unknown order", async () => {
    const app = await buildApp(loadConfig({ WEBHOOK_SECRET: SECRET }));
    try {
      // Deliberately not compact JSON: the signature covers these exact bytes,
      // so reaching the order lookup proves the parser handed us the raw body,
      // not a re-encoding. A non-UUID order id can never exist, so the answer
      // is 404 NOT_FOUND (not a signature or parse error).
      const raw = Buffer.from(
        '{ "id": "evt_1", "type": "payment.succeeded", "data": { "order_id": "o1", "amount": 100 } }',
      );
      const res = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: { "content-type": "application/json", "x-signature": sign(SECRET, nowSec(), raw) },
        payload: raw,
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
    } finally {
      await app.close();
    }
  });

  it("rejects a webhook with an invalid signature using the error envelope", async () => {
    const app = await buildApp(loadConfig({ WEBHOOK_SECRET: SECRET }));
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: { "content-type": "application/json", "x-signature": sign(SECRET, nowSec(), Buffer.from("other")) },
        payload: body,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "INVALID_SIGNATURE" } });
    } finally {
      await app.close();
    }
  });

  it("rejects a webhook with a stale timestamp", async () => {
    const app = await buildApp(loadConfig({ WEBHOOK_SECRET: SECRET }));
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: {
          "content-type": "application/json",
          "x-signature": sign(SECRET, nowSec() - 400, body),
        },
        payload: body,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "STALE_TIMESTAMP" } });
    } finally {
      await app.close();
    }
  });

  it("rejects a webhook with a malformed header", async () => {
    const app = await buildApp(loadConfig({ WEBHOOK_SECRET: SECRET }));
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: { "content-type": "application/json", "x-signature": "v1=abc" },
        payload: body,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "INVALID_SIGNATURE" } });
    } finally {
      await app.close();
    }
  });

  it("rejects signed but non-JSON bodies without leaking a parse error", async () => {
    const app = await buildApp(loadConfig({ WEBHOOK_SECRET: SECRET }));
    try {
      const raw = Buffer.from("{not json");
      const res = await app.inject({
        method: "POST",
        url: "/api/payments/webhook",
        headers: { "content-type": "application/json", "x-signature": sign(SECRET, nowSec(), raw) },
        payload: raw,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    } finally {
      await app.close();
    }
  });

  it("leaves the default JSON parser in place for the rest of the API", async () => {
    const app = await buildApp(loadConfig({ WEBHOOK_SECRET: SECRET }));
    try {
      const res = await app.inject({
        method: "POST",
        url: "/api/orders",
        headers: { "content-type": "application/json" },
        payload: "{not json",
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: { code: "FST_ERR_CTP_INVALID_JSON_BODY" } });
    } finally {
      await app.close();
    }
  });
});
