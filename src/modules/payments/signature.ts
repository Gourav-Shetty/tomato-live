import { createHmac, timingSafeEqual } from "node:crypto";

/** Replay window for a webhook timestamp, in seconds. */
export const DEFAULT_TOLERANCE_SEC = 300;

export type VerifySignatureInput = {
  /** Shared secret from configuration; never logged. */
  secret: string;
  /** Raw `X-Signature` header: `t=<unix>,v1=<hex HMAC-SHA256>`. */
  header: string | undefined;
  /** Exact request bytes, before any JSON parsing. */
  rawBody: Buffer;
  /** Current time in seconds, injected so the window is testable. */
  nowSec: number;
  /** Allowed clock skew in seconds; defaults to 300. */
  toleranceSec?: number;
};

export type VerifySignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; code: "INVALID_SIGNATURE" | "STALE_TIMESTAMP" };

type ParsedHeader = { timestamp: number; signatureHex: string };

const HEX_PATTERN = /^[0-9a-fA-F]+$/;

/**
 * Parse `t=<unix>,v1=<hex>`.
 *
 * Returns null for anything else (missing parts, non-numeric timestamp, odd
 * length or non-hex signature): a malformed header is never a valid signature.
 */
function parseHeader(header: string | undefined): ParsedHeader | null {
  if (!header) return null;

  let timestampPart: string | undefined;
  let signaturePart: string | undefined;
  for (const part of header.split(",")) {
    const [name, ...rest] = part.trim().split("=");
    const value = rest.join("=");
    if (name === "t") timestampPart = value;
    else if (name === "v1") signaturePart = value;
  }

  if (!timestampPart || !signaturePart) return null;
  if (!/^\d+$/.test(timestampPart)) return null;
  if (signaturePart.length % 2 !== 0 || !HEX_PATTERN.test(signaturePart)) return null;

  const timestamp = Number(timestampPart);
  if (!Number.isSafeInteger(timestamp)) return null;

  return { timestamp, signatureHex: signaturePart };
}

/**
 * Verify a payment-provider webhook signature.
 *
 * The MAC is HMAC-SHA256 over `<t>.<raw bytes>`, compared in constant time
 * (with a length guard) so a wrong signature cannot be distinguished by time.
 * A correctly signed but old/new timestamp is STALE_TIMESTAMP; every other
 * failure is INVALID_SIGNATURE.
 */
export function verifySignature(input: VerifySignatureInput): VerifySignatureResult {
  const parsed = parseHeader(input.header);
  if (!parsed) return { ok: false, code: "INVALID_SIGNATURE" };

  const expected = createHmac("sha256", input.secret)
    .update(`${parsed.timestamp}.`)
    .update(input.rawBody)
    .digest();
  const provided = Buffer.from(parsed.signatureHex, "hex");

  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return { ok: false, code: "INVALID_SIGNATURE" };
  }

  const tolerance = input.toleranceSec ?? DEFAULT_TOLERANCE_SEC;
  if (Math.abs(input.nowSec - parsed.timestamp) > tolerance) {
    return { ok: false, code: "STALE_TIMESTAMP" };
  }

  return { ok: true, timestamp: parsed.timestamp };
}
