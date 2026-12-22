import type { Role } from "../../auth/guards.js";
import { getOrder } from "../orders/service.js";
import { type DelayClassification } from "./delayClassifier.js";
import {
  getDelayReason,
  getEta,
  getOrderStatus,
  getRiderLocation,
  type EtaResult,
  type OrderStatusResult,
  type RiderLocationResult,
  type SupportToolDeps,
  type ToolName,
} from "./tools.js";

/**
 * Grounded support answers.
 *
 * The pipeline is deterministic: parse the intent from keywords, resolve one
 * order (authorized), call only the tools that intent needs, and build the
 * answer from a template over their real output. An optional LLM rephrase can
 * reword that answer when configured, but it never runs in tests and never
 * gets to change a status or a number.
 */

/** Intents the keyword parser can return. */
export const SUPPORT_INTENTS = [
  "WHERE_IS_MY_ORDER",
  "WHY_LATE",
  "ETA",
  "STATUS",
  "GENERAL",
] as const;
export type SupportIntent = (typeof SUPPORT_INTENTS)[number];

/** The caller, from the JWT. */
export type SupportActor = { userId: string; role: Role };

/** Body of `POST /api/support/ask`. */
export type SupportInput = { question: string; order_id?: string };

/** Exact response contract of the support endpoint. */
export type SupportAnswer = {
  answer: string;
  order_id: string | null;
  tools_used: ToolName[];
  grounded: true;
};

/** Dependencies the support service needs: Postgres and Redis. */
export type SupportDeps = SupportToolDeps;

/** Status words the contract defines; used to guard any LLM rephrase. */
const STATUS_WORDS = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] as const;

/**
 * Parse the question into one intent. Delay questions win over ETA and
 * location ones ("why is it taking so long"), then ETA, then location.
 */
export function classifySupportIntent(question: string): SupportIntent {
  const q = question.toLowerCase();
  if (/\b(?:late|delay|delayed|slow|stuck|taking so long|why so long)\b/.test(q)) {
    return "WHY_LATE";
  }
  if (/\b(?:eta|how long|when (?:will|should)|arriv\w*|time left)\b/.test(q)) return "ETA";
  if (/\b(?:where|track\w*|location|on the way)\b/.test(q)) return "WHERE_IS_MY_ORDER";
  if (/\bstatus\b/.test(q)) return "STATUS";
  return "GENERAL";
}

/** One plain-English clause per order status. */
const STATUS_DETAIL: Record<string, string> = {
  PLACED: "it has been placed and the restaurant has not accepted it yet",
  ACCEPTED: "the restaurant has accepted it and is preparing it",
  READY: "it is ready at the restaurant",
  PICKED_UP: "a rider has picked it up and is on the way to you",
  DELIVERED: "it has been delivered",
  CANCELLED: "it was cancelled",
};

const NO_ORDER_ANSWER =
  "I don't have an order to look at yet - I couldn't find an active order on your account. " +
  "Once you place an order, ask me again and I can check its status.";

const GENERAL_HELP =
  "I can check where your order is, why it might be late, or give you an ETA. " +
  "Ask about one of those and I'll look at your latest order.";

function statusDetail(status: string): string {
  return STATUS_DETAIL[status] ?? "it is still in progress";
}

/** Human age of an ISO timestamp relative to `now`. */
function formatAge(iso: string | null, now: Date): string {
  if (iso === null) return "never";
  const ms = Math.max(0, now.getTime() - new Date(iso).getTime());
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60}m ago`;
}

/** Answer for "where is my order" / "status", built from the status tool. */
function locationAnswer(
  status: OrderStatusResult,
  rider: RiderLocationResult | null,
  now: Date,
): string {
  const lines = [`Your order is ${status.status} - ${statusDetail(status.status)}.`];

  if (rider !== null) {
    if (rider.rider_id === null) {
      lines.push("No rider has been assigned yet.");
    } else if (rider.lat !== null && rider.lng !== null) {
      const place = `Your rider was last at ${rider.lat.toFixed(4)}, ${rider.lng.toFixed(4)}`;
      lines.push(
        rider.online
          ? `${place}, seen ${formatAge(rider.last_seen_at, now)}.`
          : `${place} (${formatAge(rider.last_seen_at, now)}), but they are not pinging right now.`,
      );
    } else {
      lines.push("I don't have a rider location yet.");
    }
  }

  return lines.join(" ");
}

/** Answer for the ETA intent, built from the status and ETA tools. */
function etaAnswer(status: OrderStatusResult, eta: EtaResult): string {
  const head = `Your order is ${status.status}.`;
  if (eta.eta_seconds === null) {
    return `${head} I can't estimate an ETA yet - no rider location is available.`;
  }
  if (eta.eta_seconds === 0) return `${head} It has already arrived.`;
  const minutes = Math.max(1, Math.ceil(eta.eta_seconds / 60));
  return `${head} Estimated arrival in about ${minutes} minute${minutes === 1 ? "" : "s"}.`;
}

/**
 * Answer for the delay intent, built from the classifier's reason and
 * evidence. The wording never outruns the evidence.
 */
function delayAnswer(classification: DelayClassification): string {
  const evidence = classification.evidence.join("; ");
  const suffix = evidence === "" ? "" : ` (${evidence})`;
  switch (classification.reason) {
    case "PAYMENT_PENDING":
      return `Your payment is still pending, so the order can't move forward yet${suffix}.`;
    case "NO_RIDER_AVAILABLE":
      return `Your order is ready, but no rider has accepted it yet - that's what's holding it up${suffix}.`;
    case "RESTAURANT_PREP_SLOW":
      return `The restaurant is taking longer than usual to prepare your order${suffix}.`;
    case "RIDER_DELAYED":
      return `Your rider seems to be delayed - they haven't pinged recently${suffix}.`;
    case "TRAFFIC":
      return `Your rider is on the way, but traffic is slowing things down${suffix}.`;
    default:
      return `I don't see a specific delay reason for this order${suffix}.`;
  }
}

/**
 * Resolve the one order a question is about.
 *
 * An explicit id goes through `getOrder`, so object-level authorization is
 * exactly the same as `GET /api/orders/:id` (403 for a stranger, 404 for an
 * unknown id). Without an id only a customer has an implicit order: their
 * latest active one. Everyone else must be explicit.
 */
async function resolveOrderId(
  deps: SupportDeps,
  actor: SupportActor,
  orderId: string | undefined,
): Promise<string | null> {
  if (orderId !== undefined) {
    const order = await getOrder({ db: deps.db }, orderId, actor);
    return order.id;
  }
  if (actor.role !== "customer") return null;

  const latest = await deps.db.query<{ id: string }>(
    `SELECT id FROM orders
      WHERE customer_id = $1 AND status NOT IN ('DELIVERED', 'CANCELLED')
      ORDER BY created_at DESC
      LIMIT 1`,
    [actor.userId],
  );
  return latest.rows[0]?.id ?? null;
}

/** Status words in a piece of text. */
function statusTokens(text: string): Set<string> {
  return new Set(STATUS_WORDS.filter((word) => new RegExp(`\\b${word}\\b`).test(text)));
}

/** Numeric tokens in a piece of text. */
function numberTokens(text: string): Set<string> {
  return new Set(text.match(/\d+(?:\.\d+)?/g) ?? []);
}

/** True when both sets hold exactly the same members. */
function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((value) => b.has(value));
}

/** Case- and whitespace-insensitive form for containment checks. */
function normalizeText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Split text into sentences, keeping terminal punctuation. A decimal point
 * also splits ("12.97" -> "12." + "97"), which only makes the guard below
 * more conservative: fragments must survive too.
 */
function splitSentences(text: string): string[] {
  return (text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== "");
}

/** A sentence is factual when it carries a status word or a number. */
const FACT_TOKEN = /\b(?:PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b|\d/;

/**
 * The template's factual sentences: the ones a rephrase must keep verbatim.
 * Everything else is connective prose the model may reword.
 */
function factualSentences(template: string): string[] {
  return splitSentences(template).filter((sentence) => FACT_TOKEN.test(sentence));
}

/**
 * Deterministic fact guard for an LLM rephrase.
 *
 * Returns `candidate` only when it holds exactly the template's numbers and
 * status words (no additions, no drops, no changes) and still contains every
 * factual sentence of the template verbatim (modulo case/whitespace).
 * Otherwise returns `template`. This is the last line of defence: the model
 * may reword connective prose, never the facts.
 */
export function guardRephrase(template: string, candidate: string): string {
  const numbersEqual = sameSet(numberTokens(template), numberTokens(candidate));
  const statusesEqual = sameSet(statusTokens(template), statusTokens(candidate));
  const normalizedCandidate = normalizeText(candidate);
  const factualKept = factualSentences(template).every((sentence) =>
    normalizedCandidate.includes(normalizeText(sentence)),
  );
  return numbersEqual && statusesEqual && factualKept ? candidate : template;
}

/** Pull the assistant message out of an OpenAI-compatible response. */
function extractRephrase(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const message = (choices[0] as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return null;
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" && content.trim() !== "" ? content.trim() : null;
}

/**
 * Optionally reword `template` with an LLM, keeping it as the fallback.
 *
 * Disabled unless both `LLM_API_KEY` and `LLM_PROVIDER` are set, so tests and
 * the default deployment never touch the network. Without any tool facts there
 * is nothing safe to rephrase, so the template is returned as is. A rephrase
 * is accepted only through `guardRephrase`; anything else (error, timeout,
 * drifted facts) returns the template untouched.
 */
async function maybeRephrase(template: string, facts: string[]): Promise<string> {
  const apiKey = process.env.LLM_API_KEY;
  const provider = process.env.LLM_PROVIDER;
  if (
    facts.length === 0 ||
    apiKey === undefined ||
    apiKey === "" ||
    provider === undefined ||
    provider === ""
  ) {
    return template;
  }

  const baseUrl = (process.env.LLM_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const model = process.env.LLM_MODEL ?? provider;
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              "You rephrase a customer-support answer. Keep every fact, number and order " +
              "status exactly as given; never add facts and never change a status. " +
              "Reply with only the rephrased answer.",
          },
          {
            role: "user",
            content: `Facts from tools:\n${facts.join("\n")}\n\nDraft answer:\n${template}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return template;
    const rephrased = extractRephrase(await response.json());
    if (rephrased === null) return template;
    return guardRephrase(template, rephrased);
  } catch {
    // A rephrase is best effort: network failures keep the template.
    return template;
  }
}

/**
 * Answer one support question for `actor`.
 *
 * Returns `{answer, order_id, tools_used, grounded: true}`. `tools_used`
 * lists only the tools actually called, in call order. When no order can be
 * resolved the answer says so without naming any status.
 */
export async function answerSupportQuestion(
  deps: SupportDeps,
  actor: SupportActor,
  input: SupportInput,
): Promise<SupportAnswer> {
  const intent = classifySupportIntent(input.question);
  const now = new Date();
  const orderId = await resolveOrderId(deps, actor, input.order_id);

  if (orderId === null) {
    return {
      answer: intent === "GENERAL" ? GENERAL_HELP : NO_ORDER_ANSWER,
      order_id: null,
      tools_used: [],
      grounded: true,
    };
  }

  const toolsUsed: ToolName[] = [];
  const facts: string[] = [];
  let answer: string;

  switch (intent) {
    case "WHERE_IS_MY_ORDER":
    case "STATUS": {
      toolsUsed.push("getOrderStatus");
      const status = await getOrderStatus(deps, orderId);
      facts.push(JSON.stringify(status));

      const trackable =
        intent === "WHERE_IS_MY_ORDER" &&
        status.rider_id !== null &&
        status.status !== "DELIVERED" &&
        status.status !== "CANCELLED";
      let rider: RiderLocationResult | null = null;
      if (trackable) {
        toolsUsed.push("getRiderLocation");
        rider = await getRiderLocation(deps, orderId);
        facts.push(JSON.stringify(rider));
      }
      answer = locationAnswer(status, rider, now);
      break;
    }
    case "WHY_LATE": {
      toolsUsed.push("getDelayReason");
      const delay = await getDelayReason(deps, orderId, now);
      facts.push(JSON.stringify(delay));
      answer = delayAnswer(delay);
      break;
    }
    case "ETA": {
      toolsUsed.push("getOrderStatus");
      const status = await getOrderStatus(deps, orderId);
      facts.push(JSON.stringify(status));
      toolsUsed.push("getEta");
      const eta = await getEta(deps, orderId, now);
      facts.push(JSON.stringify(eta));
      answer = etaAnswer(status, eta);
      break;
    }
    default:
      answer = GENERAL_HELP;
  }

  return {
    answer: await maybeRephrase(answer, facts),
    order_id: orderId,
    tools_used: toolsUsed,
    grounded: true,
  };
}
