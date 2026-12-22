import { randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_NEAR,
  DEFAULT_WEBHOOK_SECRET,
  requestJson,
  signWebhook,
  type HttpResult,
} from "./simulate.js";

/**
 * End-to-end smoke check for a running Tomato Live deployment.
 *
 * Drives the public contract the way the grader will - eval actors, an order,
 * a signed payment webhook, the READY transition, the dispatch offer, an
 * accept, the SSE snapshot and a support question - printing PASS/FAIL per
 * check and exiting non-zero when anything fails. It is the last line of
 * `DEPLOYMENT.md`: run it against the Railway URL after deploying.
 *
 * Usage:
 *   npx tsx scripts/smoke.ts --base-url http://localhost:3000
 */

export type SmokeOptions = {
  baseUrl: string;
  webhookSecret: string;
  /** Point used for actors, rider pings and the delivery address. */
  near: { lat: number; lng: number };
};

const USAGE = `Usage: npx tsx scripts/smoke.ts [options]

Options:
  --base-url <url>       Deployment to check (default http://localhost:3000)
  --webhook-secret <s>   Payment webhook secret (default $WEBHOOK_SECRET or ${DEFAULT_WEBHOOK_SECRET})
  --help                 Show this help`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Parse the CLI arguments over the documented defaults. */
export function parseArgs(argv: string[]): SmokeOptions {
  const opts: SmokeOptions = {
    baseUrl: "http://localhost:3000",
    webhookSecret: process.env.WEBHOOK_SECRET ?? DEFAULT_WEBHOOK_SECRET,
    near: { ...DEFAULT_NEAR },
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} needs a value`);
      index += 1;
      return next;
    };
    switch (flag) {
      case "--base-url":
        opts.baseUrl = value().replace(/\/+$/, "");
        break;
      case "--webhook-secret":
        opts.webhookSecret = value();
        break;
      default:
        throw new Error(`unknown option "${flag}"`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Contract shapes
// ---------------------------------------------------------------------------

type EvalActor = { id: string; token: string };
type EvalRider = EvalActor & { capacity: number };
type EvalActors = { riders: EvalRider[]; restaurants: EvalActor[]; customers: EvalActor[] };
type CreatedOrder = { id: string; status: string; total: number; total_cents: number };
type Offer = { offer_id: string; order_id: string };
type AcceptResult = { order_id: string; rider_id: string; delivery_id: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function expectStatus(res: HttpResult, expected: number, what: string): void {
  if (res.status !== expected) {
    const body = isObject(res.body) ? JSON.stringify(res.body).slice(0, 300) : String(res.body);
    throw new Error(`${what} answered ${res.status}, expected ${expected}: ${body}`);
  }
}

/** Actor shape the contract fixes: id + token (riders also carry capacity). */
function readActors(body: unknown): EvalActors {
  if (!isObject(body)) throw new Error("eval actors response is not an object");
  const actors = body as Partial<EvalActors>;
  if (
    !Array.isArray(actors.riders) ||
    !Array.isArray(actors.restaurants) ||
    !Array.isArray(actors.customers)
  ) {
    throw new Error("eval actors response is missing riders/restaurants/customers arrays");
  }
  for (const actor of [...actors.riders, ...actors.restaurants, ...actors.customers]) {
    if (typeof actor.id !== "string" || typeof actor.token !== "string") {
      throw new Error("eval actor is missing its id or token");
    }
  }
  for (const rider of actors.riders) {
    if (typeof rider.capacity !== "number") throw new Error("eval rider is missing its capacity");
  }
  return { riders: actors.riders, restaurants: actors.restaurants, customers: actors.customers };
}

function readOrder(body: unknown): CreatedOrder {
  if (
    !isObject(body) ||
    typeof body.id !== "string" ||
    typeof body.status !== "string" ||
    typeof body.total !== "number" ||
    typeof body.total_cents !== "number"
  ) {
    throw new Error(`order response is missing id/status/total/total_cents: ${JSON.stringify(body)}`);
  }
  return {
    id: body.id,
    status: body.status,
    total: body.total,
    total_cents: body.total_cents,
  };
}

function readOffers(body: unknown): Offer[] {
  if (!isObject(body) || !Array.isArray(body.offers)) {
    throw new Error(`offers response is not {"offers":[...]}: ${JSON.stringify(body)}`);
  }
  return body.offers.map((offer: unknown) => {
    if (
      !isObject(offer) ||
      typeof offer.offer_id !== "string" ||
      typeof offer.order_id !== "string"
    ) {
      throw new Error(`offer is not {offer_id, order_id}: ${JSON.stringify(offer)}`);
    }
    return { offer_id: offer.offer_id, order_id: offer.order_id };
  });
}

/** Parse one SSE frame (`event:`/`data:` lines) into its event name and payload. */
export function parseSseFrame(frame: string): { event: string; data: unknown } {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice("event:".length).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
  }
  const raw = dataLines.join("\n");
  return { event, data: raw === "" ? null : JSON.parse(raw) };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll `read` until it returns a value, or fail after `timeoutMs`. */
async function waitFor<T>(
  what: string,
  read: () => Promise<T | null>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== null) return value;
    await sleep(500);
  }
  throw new Error(`${what} did not happen within ${timeoutMs / 1000}s`);
}

/**
 * Open the tracking stream, read up to the first frame, then close it. The
 * abort in `finally` tears the connection down so the process can exit.
 */
async function readFirstSseFrame(url: string, timeoutMs = 10_000): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      headers: { accept: "text/event-stream" },
      signal: controller.signal,
    });
    if (response.status !== 200) {
      throw new Error(`track answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    }
    const reader = response.body?.getReader();
    if (reader === undefined) throw new Error("track response has no body");
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const end = buffer.indexOf("\n\n");
      if (end >= 0) return buffer.slice(0, end);
    }
    throw new Error("track stream closed before sending a frame");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

type Result = { name: string; ok: boolean; detail: string };

/** Runs checks in order, remembering them, and never stopping on one failure. */
class Smoke {
  readonly results: Result[] = [];

  constructor(private readonly opts: SmokeOptions) {}

  get baseUrl(): string {
    return this.opts.baseUrl;
  }

  get passed(): number {
    return this.results.filter((result) => result.ok).length;
  }

  get failed(): number {
    return this.results.filter((result) => !result.ok).length;
  }

  /** Run one check; `fn` returns a one-line detail on success. */
  async check(name: string, fn: () => Promise<string | void>): Promise<boolean> {
    try {
      const detail = await fn();
      this.results.push({ name, ok: true, detail: detail ?? "" });
      console.log(`PASS ${name}${detail ? ` - ${detail}` : ""}`);
      return true;
    } catch (error) {
      const detail = errorMessage(error);
      this.results.push({ name, ok: false, detail });
      console.log(`FAIL ${name} - ${detail}`);
      return false;
    }
  }

  async request(method: string, pathname: string, init: Parameters<typeof requestJson>[3] = {}): Promise<HttpResult> {
    return requestJson(this.baseUrl, method, pathname, init);
  }
}

/**
 * Run every check in order. State flows through the closures: a check whose
 * input is missing (because an earlier check failed) fails with a clear
 * "blocked by" message instead of being silently skipped.
 */
export async function runSmoke(opts: SmokeOptions): Promise<Result[]> {
  const smoke = new Smoke(opts);
  const { near } = opts;

  let actors: EvalActors | undefined;
  let order: CreatedOrder | undefined;
  let accepted: AcceptResult | undefined;

  /** Fail a dependent check with an explicit reason instead of a TypeError. */
  const need = <T>(value: T | undefined, name: string): T => {
    if (value === undefined) throw new Error(`blocked: an earlier check did not produce ${name}`);
    return value;
  };

  await smoke.check("GET /healthz", async () => {
    const res = await smoke.request("GET", "/healthz");
    expectStatus(res, 200, "GET /healthz");
    if (!isObject(res.body) || res.body.status !== "ok") {
      throw new Error(`unexpected health body: ${JSON.stringify(res.body)}`);
    }
    return "status ok";
  });

  await smoke.check("GET /docs/json", async () => {
    const res = await smoke.request("GET", "/docs/json");
    expectStatus(res, 200, "GET /docs/json");
    if (!isObject(res.body) || typeof res.body.openapi !== "string") {
      throw new Error("OpenAPI document is missing its openapi version");
    }
    const paths = isObject(res.body.paths) ? Object.keys(res.body.paths) : [];
    return `OpenAPI ${res.body.openapi}, ${paths.length} paths`;
  });

  await smoke.check("POST /api/eval/actors", async () => {
    const res = await smoke.request("POST", "/api/eval/actors", {
      body: { riders: 2, restaurants: 1, customers: 1, near },
    });
    expectStatus(res, 200, "POST /api/eval/actors");
    actors = readActors(res.body);
    return `${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`;
  });

  await smoke.check("riders online (location ping)", async () => {
    const created = need(actors, "eval actors");
    for (const rider of created.riders) {
      const res = await smoke.request("POST", `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: near.lat, lng: near.lng },
      });
      expectStatus(res, 200, `POST /api/riders/${rider.id}/location`);
    }
    return `${created.riders.length} riders pinged`;
  });

  await smoke.check("POST /api/orders", async () => {
    const created = need(actors, "eval actors");
    const restaurant = created.restaurants[0];
    const customer = created.customers[0];
    if (restaurant === undefined || customer === undefined) {
      throw new Error("eval actors response is incomplete");
    }
    const res = await smoke.request("POST", "/api/orders", {
      token: customer.token,
      headers: { "idempotency-key": randomUUID() },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: "Smoke dish", qty: 2, unit_price: 149.5 }],
        delivery: { lat: near.lat + 0.004, lng: near.lng + 0.004 },
      },
    });
    expectStatus(res, 200, "POST /api/orders");
    order = readOrder(res.body);
    if (order.status !== "PLACED") throw new Error(`new order is ${order.status}, expected PLACED`);
    return `order ${order.id} PLACED, total ${order.total}`;
  });

  await smoke.check("POST /api/payments/webhook (signed)", async () => {
    const placed = need(order, "an order");
    const rawBody = JSON.stringify({
      id: randomUUID(),
      type: "payment.succeeded",
      data: { order_id: placed.id, amount: placed.total_cents },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await smoke.request("POST", "/api/payments/webhook", {
      rawBody,
      headers: {
        "content-type": "application/json",
        "x-signature": signWebhook(opts.webhookSecret, rawBody, timestamp),
      },
    });
    expectStatus(res, 200, "POST /api/payments/webhook");
    if (!isObject(res.body) || res.body.received !== true) {
      throw new Error(`unexpected webhook body: ${JSON.stringify(res.body)}`);
    }
    return `payment received for ${placed.total_cents} paise`;
  });

  await smoke.check("order ACCEPTED (restaurant)", async () => {
    const placed = need(order, "an order");
    const restaurant = need(actors, "eval actors").restaurants[0];
    if (restaurant === undefined) throw new Error("no restaurant actor");
    const res = await smoke.request("POST", `/api/orders/${placed.id}/status`, {
      token: restaurant.token,
      body: { status: "ACCEPTED" },
    });
    expectStatus(res, 200, "ACCEPTED");
    const updated = readOrder(res.body);
    if (updated.status !== "ACCEPTED") throw new Error(`status is ${updated.status}, expected ACCEPTED`);
    return "payment gated, now ACCEPTED";
  });

  await smoke.check("order READY (restaurant)", async () => {
    const placed = need(order, "an order");
    const restaurant = need(actors, "eval actors").restaurants[0];
    if (restaurant === undefined) throw new Error("no restaurant actor");
    const res = await smoke.request("POST", `/api/orders/${placed.id}/status`, {
      token: restaurant.token,
      body: { status: "READY" },
    });
    expectStatus(res, 200, "READY");
    const updated = readOrder(res.body);
    if (updated.status !== "READY") throw new Error(`status is ${updated.status}, expected READY`);
    return "dispatched";
  });

  let offer: { rider: EvalRider; offer: Offer } | undefined;

  await smoke.check("offer appears to a rider", async () => {
    const placed = need(order, "an order");
    const created = need(actors, "eval actors");
    offer = await waitFor("a dispatch offer", async () => {
      for (const rider of created.riders) {
        const res = await smoke.request("GET", `/api/riders/${rider.id}/offers`, {
          token: rider.token,
        });
        expectStatus(res, 200, `GET /api/riders/${rider.id}/offers`);
        const matching = readOffers(res.body).find((candidate) => candidate.order_id === placed.id);
        if (matching !== undefined) return { rider, offer: matching };
      }
      return null;
    });
    return `rider ${offer.rider.id} offered ${offer.offer.offer_id}`;
  });

  await smoke.check("POST /api/riders/:id/offers/:offerId/accept", async () => {
    const current = need(offer, "an offer");
    const res = await smoke.request(
      "POST",
      `/api/riders/${current.rider.id}/offers/${current.offer.offer_id}/accept`,
      { token: current.rider.token },
    );
    expectStatus(res, 200, "accept");
    if (
      !isObject(res.body) ||
      typeof res.body.order_id !== "string" ||
      typeof res.body.rider_id !== "string" ||
      typeof res.body.delivery_id !== "string"
    ) {
      throw new Error(`unexpected accept body: ${JSON.stringify(res.body)}`);
    }
    accepted = res.body as AcceptResult;
    return `delivery ${accepted.delivery_id} assigned to ${accepted.rider_id}`;
  });

  await smoke.check("GET /api/orders/:id/track (SSE snapshot)", async () => {
    const placed = need(order, "an order");
    const customer = need(actors, "eval actors").customers[0];
    if (customer === undefined) throw new Error("no customer actor");
    // EventSource cannot set headers, so the stream takes ?token=.
    const frame = await readFirstSseFrame(
      `${smoke.baseUrl}/api/orders/${placed.id}/track?token=${encodeURIComponent(customer.token)}`,
    );
    const parsed = parseSseFrame(frame);
    if (parsed.event !== "snapshot") throw new Error(`first frame is ${parsed.event}, expected snapshot`);
    if (!isObject(parsed.data) || parsed.data.order_id !== placed.id) {
      throw new Error(`snapshot is for another order: ${JSON.stringify(parsed.data)}`);
    }
    const rider = isObject(parsed.data.rider) ? parsed.data.rider : null;
    if (rider === null || rider.id !== accepted?.rider_id) {
      throw new Error(`snapshot rider does not match the accept: ${JSON.stringify(parsed.data.rider)}`);
    }
    return `snapshot ${String(parsed.data.status)}, eta ${String(parsed.data.eta_seconds)}s`;
  });

  await smoke.check("POST /api/support/ask", async () => {
    const placed = need(order, "an order");
    const customer = need(actors, "eval actors").customers[0];
    if (customer === undefined) throw new Error("no customer actor");
    const res = await smoke.request("POST", "/api/support/ask", {
      token: customer.token,
      body: { question: "where is my order?", order_id: placed.id },
    });
    expectStatus(res, 200, "POST /api/support/ask");
    if (
      !isObject(res.body) ||
      typeof res.body.answer !== "string" ||
      res.body.grounded !== true ||
      res.body.order_id !== placed.id
    ) {
      throw new Error(`unexpected support body: ${JSON.stringify(res.body)}`);
    }
    return res.body.answer.slice(0, 120);
  });

  return smoke.results;
}

/** Run the smoke checks and return the process exit code. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }

  let opts: SmokeOptions;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(`smoke: ${errorMessage(error)}\n\n${USAGE}`);
    return 1;
  }

  console.log(`smoke: checking ${opts.baseUrl}`);
  const results = await runSmoke(opts);
  const passed = results.filter((result) => result.ok).length;
  const failed = results.length - passed;
  console.log(`SMOKE_RESULT ${failed === 0 ? "PASS" : "FAIL"} ${passed}/${results.length}`);
  if (failed > 0) {
    console.log("failed checks:");
    for (const result of results.filter((entry) => !entry.ok)) {
      console.log(`  - ${result.name}: ${result.detail}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

// Run only when executed directly (npx tsx scripts/smoke.ts), not on import.
const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(path.resolve(entrypoint)).href) {
  process.exitCode = await main();
}
