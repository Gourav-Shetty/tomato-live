import { createHmac, randomUUID } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";

/**
 * Dispatch simulator (G2).
 *
 * Drives a running Tomato Live backend through its public HTTP contract with
 * eval actors: places orders as customers, pays each one with a signed
 * `payment.succeeded` webhook, moves them READY as the restaurant, and lets
 * riders random-walk, ping their location, poll offers and accept them (then
 * pick up and deliver, which is what frees capacity again). At the end it
 * checks the dispatch invariants - no order with two accepted deliveries or
 * two riders, no rider over capacity - both from what the API reported and
 * from Postgres, and prints a JSON summary line.
 *
 * Usage:
 *   npx tsx scripts/simulate.ts --base-url http://localhost:3000 \
 *     --orders 200 --riders 100 --duration 120
 */

export type Near = { lat: number; lng: number };

export type SimulateOptions = {
  baseUrl: string;
  orders: number;
  riders: number;
  durationSec: number;
  near: Near;
  webhookSecret: string;
  databaseUrl: string | undefined;
};

/** Bengaluru centre, matching the eval actor factory's default. */
export const DEFAULT_NEAR: Near = { lat: 12.97, lng: 77.59 };
export const DEFAULT_WEBHOOK_SECRET = "whsec_aiopen_r2_test";

/** How far past `--duration` the riders keep working while dispatch settles. */
const SETTLE_MAX_MS = 15_000;
/** Minimum gap between over-capacity probes for one rider. */
const PROBE_INTERVAL_MS = 5_000;

const USAGE = `Usage: npx tsx scripts/simulate.ts [options]

Options:
  --base-url <url>       Server to drive (default http://localhost:3000)
  --orders <n>           Orders to place (default 200)
  --riders <n>           Riders to create (default 100)
  --duration <seconds>   Run window for the riders (default 120)
  --near <lat,lng>       Centre of the simulated city (default 12.97,77.59)
  --webhook-secret <s>   Payment webhook secret (default $WEBHOOK_SECRET or ${DEFAULT_WEBHOOK_SECRET})
  --database-url <url>   Postgres for the final DB checks (default $DATABASE_URL)
  --help                 Show this help`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function warn(message: string): void {
  console.error(`simulate: ${message}`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function positiveInt(raw: string, flag: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function parseNear(raw: string): Near {
  const [latRaw, lngRaw] = raw.split(",");
  const lat = Number(latRaw);
  const lng = Number(lngRaw);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    throw new Error(`--near must be "lat,lng" within the coordinate ranges, got "${raw}"`);
  }
  return { lat, lng };
}

/** Parse the CLI arguments over the documented defaults. */
export function parseArgs(argv: string[]): SimulateOptions {
  const opts: SimulateOptions = {
    baseUrl: "http://localhost:3000",
    orders: 200,
    riders: 100,
    durationSec: 120,
    near: { ...DEFAULT_NEAR },
    webhookSecret: process.env.WEBHOOK_SECRET ?? DEFAULT_WEBHOOK_SECRET,
    databaseUrl: process.env.DATABASE_URL,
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
      case "--orders":
        opts.orders = positiveInt(value(), flag);
        break;
      case "--riders":
        opts.riders = positiveInt(value(), flag);
        break;
      case "--duration":
        opts.durationSec = positiveInt(value(), flag);
        break;
      case "--near":
        opts.near = parseNear(value());
        break;
      case "--webhook-secret":
        opts.webhookSecret = value();
        break;
      case "--database-url":
        opts.databaseUrl = value();
        break;
      default:
        throw new Error(`unknown option "${flag}"`);
    }
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Sleep in short chunks so a long wait ends promptly once the run stops. */
async function sleepWhile(ms: number, stopped: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (!stopped()) {
    const remaining = end - Date.now();
    if (remaining <= 0) return;
    await sleep(Math.min(remaining, 250));
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

/** Inclusive integer range. */
function randomInt(min: number, max: number): number {
  return Math.floor(randomBetween(min, max + 1));
}

function pick<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** Nearest-rank percentile (p in 0..100); 0 for an empty sample. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return Math.round(sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]);
}

function ratio(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// HTTP client
// ---------------------------------------------------------------------------

export type HttpResult = { status: number; body: unknown };

type RequestOptions = {
  token?: string;
  body?: unknown;
  /** Exact request body, sent as-is (the webhook signs the raw bytes). */
  rawBody?: string;
  headers?: Record<string, string>;
  /** Retry a 429 after its Retry-After; off for poll loops that can just skip. */
  retryThrottled?: boolean;
};

const MAX_ATTEMPTS = 6;

/** The error code/message of the contract envelope, for readable logs. */
function describeError(body: unknown): string {
  if (typeof body === "object" && body !== null && "error" in body) {
    const error = (body as { error?: { code?: unknown; message?: unknown } }).error;
    if (error !== undefined) return `${String(error.code)}: ${String(error.message)}`;
  }
  if (typeof body === "string") return body.slice(0, 200);
  return JSON.stringify(body)?.slice(0, 200) ?? "no body";
}

/**
 * Wait before retrying a throttled request: Retry-After, else backoff.
 *
 * A full 60 s rate-limit window is never worth waiting out inside one request,
 * but a request that gives up is a lost order or an undelivered one, so the
 * wait goes up to 30 s: long enough to outlast most windows.
 */
function retryDelayMs(headers: Headers, attempt: number): number {
  const retryAfter = Number(headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, 30_000);
  return Math.min(250 * 2 ** attempt, 5_000);
}

/**
 * One JSON request with retries for throttling (429), transient 5xx and
 * network errors. Every other status - 200, 402, 409, 404 - is returned to the
 * caller, because those are answers the simulation must react to.
 */
export async function requestJson(
  baseUrl: string,
  method: string,
  pathname: string,
  opts: RequestOptions = {},
): Promise<HttpResult> {
  const url = `${baseUrl}${pathname}`;
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token !== undefined) headers.authorization = `Bearer ${opts.token}`;

  let payload: string | undefined;
  if (opts.rawBody !== undefined) {
    payload = opts.rawBody;
  } else if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }

  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(url, { method, headers, body: payload });
    } catch (error) {
      lastError = error;
      await sleep(Math.min(250 * 2 ** attempt, 2_000));
      continue;
    }

    const retryable =
      response.status === 429 || (response.status >= 500 && response.status < 600);
    const mayRetry = attempt < MAX_ATTEMPTS - 1 && retryable;
    if (mayRetry && (response.status !== 429 || opts.retryThrottled !== false)) {
      const delay = retryDelayMs(response.headers, attempt);
      await response.text().catch(() => undefined);
      await sleep(delay);
      continue;
    }

    const text = await response.text();
    let body: unknown = null;
    if (text !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.status, body };
  }
  throw new Error(`${method} ${url} failed after ${MAX_ATTEMPTS} attempts: ${errorMessage(lastError)}`);
}

/**
 * The `X-Signature` header of a payment webhook:
 * `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 */
export function signWebhook(secret: string, rawBody: string, timestampSec: number): string {
  const signature = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `t=${timestampSec},v1=${signature}`;
}

// ---------------------------------------------------------------------------
// Contract shapes the simulator reads
// ---------------------------------------------------------------------------

type EvalActor = { id: string; token: string };
type EvalRider = EvalActor & { capacity: number };
type EvalActors = { riders: EvalRider[]; restaurants: EvalActor[]; customers: EvalActor[] };

type CreatedOrder = { id: string; total_cents: number };

type Offer = { offer_id: string; order_id: string };
type OffersResponse = { offers: Offer[] };

type AcceptResponse = { order_id: string; rider_id: string; delivery_id: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isEvalActors(body: unknown): body is EvalActors {
  if (!isObject(body)) return false;
  return (
    Array.isArray(body.riders) &&
    Array.isArray(body.restaurants) &&
    Array.isArray(body.customers)
  );
}

function isCreatedOrder(body: unknown): body is CreatedOrder {
  return isObject(body) && typeof body.id === "string" && typeof body.total_cents === "number";
}

function isOffersBody(body: unknown): body is OffersResponse {
  if (!isObject(body) || !Array.isArray(body.offers)) return false;
  return body.offers.every(
    (offer: unknown) =>
      isObject(offer) && typeof offer.offer_id === "string" && typeof offer.order_id === "string",
  );
}

function isAcceptResponse(body: unknown): body is AcceptResponse {
  if (!isObject(body)) return false;
  return (
    typeof body.order_id === "string" &&
    typeof body.rider_id === "string" &&
    typeof body.delivery_id === "string"
  );
}

// ---------------------------------------------------------------------------
// Simulation state
// ---------------------------------------------------------------------------

type RiderState = {
  actor: EvalRider;
  lat: number;
  lng: number;
  /** Accepted deliveries not yet delivered, as far as the API told us. */
  active: number;
  /** Highest concurrent active count seen; over capacity would be a bug. */
  maxActive: number;
  accepted: number;
  rejected: number;
  /** Accepts attempted while the rider was already at capacity. */
  capacityProbes: number;
  /** Probes the server wrongly accepted: a real over-capacity assignment. */
  capacityProbeAssignments: number;
  lastProbeAt: number;
};

type OrderState = {
  id: string;
  totalCents: number;
  readyAt: number | null;
  firstOfferAt: number | null;
  acceptedAt: number | null;
  everOffered: boolean;
  /** Successful accepts for this order; more than one is a double assignment. */
  acceptedDeliveries: number;
  /** Distinct riders that accepted it; more than one is a double assignment. */
  riderIds: Set<string>;
  assigned: boolean;
  failure: string | null;
};

type Counters = {
  ordersCreated: number;
  ordersPaid: number;
  ordersReady: number;
  acceptsSucceeded: number;
  acceptsRejected: number;
  pingFailures: number;
  statusFailures: number;
  deliveryFailures: number;
};

type SimContext = {
  opts: SimulateOptions;
  startedAt: number;
  deadline: number;
  stopped: boolean;
  orders: Map<string, OrderState>;
  riders: RiderState[];
  /** Customer actor, used to re-read orders during the final checks. */
  customer: EvalActor | null;
  counters: Counters;
  deliveryTasks: Set<Promise<void>>;
};

export type SimulationSummary = {
  ok: boolean;
  base_url: string;
  orders_requested: number;
  orders_created: number;
  orders_paid: number;
  orders_ready: number;
  /** Orders that never reached READY, for any reason (create/pay/status). */
  setup_failures: number;
  riders: number;
  duration_seconds: number;
  offered_orders: number;
  assigned_orders: number;
  dispatch_success_rate: number;
  offer_success_rate: number;
  dispatch_latency_ms: { p50: number; p95: number };
  assignment_latency_ms: { p50: number; p95: number };
  accepts_succeeded: number;
  accepts_rejected: number;
  capacity_probes: number;
  capacity_probe_assignments: number;
  ping_failures: number;
  status_failures: number;
  delivery_failures: number;
  double_assignments: number;
  capacity_violations: number;
  api_double_assignments: number;
  api_capacity_violations: number;
  db_double_assignments: number | null;
  db_capacity_violations: number | null;
  /** Unassigned orders that were not READY with a pending offer at the end. */
  orders_without_current_offer: number;
};

/** Everything the pass gate needs to know about a finished run. */
export type PassGateInput = {
  ordersRequested: number;
  ordersPaid: number;
  ordersReady: number;
  doubleAssignments: number;
  capacityViolations: number;
  ordersWithoutRiderOrOffer: number;
};

/**
 * The pass gate for one run.
 *
 * A run only passes when every requested order was placed, paid and made
 * READY - a run where nothing got through must never exit 0 - and when no
 * dispatch invariant was violated: no double assignment, no rider over
 * capacity, no unassigned order left without a current offer.
 */
export function summaryOk(input: PassGateInput): boolean {
  return (
    input.ordersPaid === input.ordersRequested &&
    input.ordersReady === input.ordersPaid &&
    input.doubleAssignments === 0 &&
    input.capacityViolations === 0 &&
    input.ordersWithoutRiderOrOffer === 0
  );
}

function createContext(opts: SimulateOptions): SimContext {
  const startedAt = Date.now();
  return {
    opts,
    startedAt,
    deadline: startedAt + opts.durationSec * 1000,
    stopped: false,
    orders: new Map(),
    riders: [],
    customer: null,
    counters: {
      ordersCreated: 0,
      ordersPaid: 0,
      ordersReady: 0,
      acceptsSucceeded: 0,
      acceptsRejected: 0,
      pingFailures: 0,
      statusFailures: 0,
      deliveryFailures: 0,
    },
    deliveryTasks: new Set(),
  };
}

// ---------------------------------------------------------------------------
// Actors
// ---------------------------------------------------------------------------

/**
 * Create the eval actors and seed the rider states around `near`.
 *
 * The riders exist before any order does so their presence and GEO entries are
 * warm by the time the first order goes READY.
 */
async function createActors(
  ctx: SimContext,
): Promise<{ restaurant: EvalActor; customer: EvalActor }> {
  const res = await requestJson(ctx.opts.baseUrl, "POST", "/api/eval/actors", {
    body: {
      riders: ctx.opts.riders,
      restaurants: 1,
      customers: 1,
      near: ctx.opts.near,
    },
  });
  if (res.status !== 200) {
    throw new Error(
      `POST /api/eval/actors -> ${res.status} ${describeError(res.body)} (is EVAL_MODE=true on the target?)`,
    );
  }
  if (!isEvalActors(res.body)) throw new Error("eval actors response has the wrong shape");

  const restaurant = res.body.restaurants[0];
  const customer = res.body.customers[0];
  if (restaurant === undefined || customer === undefined || res.body.riders.length === 0) {
    throw new Error("eval actors response is incomplete");
  }

  ctx.riders = res.body.riders.map((actor) => ({
    actor,
    lat: ctx.opts.near.lat + randomBetween(-0.003, 0.003),
    lng: ctx.opts.near.lng + randomBetween(-0.003, 0.003),
    active: 0,
    maxActive: 0,
    accepted: 0,
    rejected: 0,
    capacityProbes: 0,
    capacityProbeAssignments: 0,
    lastProbeAt: 0,
  }));
  return { restaurant, customer };
}

// ---------------------------------------------------------------------------
// Orders: create, pay, READY
// ---------------------------------------------------------------------------

/** Sign and deliver one `payment.succeeded` webhook for an order. */
async function payOrder(ctx: SimContext, order: OrderState): Promise<boolean> {
  const rawBody = JSON.stringify({
    id: randomUUID(),
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.totalCents },
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const res = await requestJson(ctx.opts.baseUrl, "POST", "/api/payments/webhook", {
    rawBody,
    headers: {
      "content-type": "application/json",
      "x-signature": signWebhook(ctx.opts.webhookSecret, rawBody, timestamp),
    },
  });
  if (res.status !== 200) {
    warn(`payment for order ${order.id} was not accepted: ${res.status} ${describeError(res.body)}`);
    return false;
  }
  return true;
}

async function changeStatus(
  ctx: SimContext,
  orderId: string,
  status: string,
  token: string,
): Promise<boolean> {
  const res = await requestJson(ctx.opts.baseUrl, "POST", `/api/orders/${orderId}/status`, {
    token,
    body: { status },
  });
  if (res.status !== 200) {
    ctx.counters.statusFailures += 1;
    return false;
  }
  return true;
}

/**
 * Place every order, pay it, and move it READY as the restaurant.
 *
 * Riders are already working while this runs: the first READY orders get
 * dispatched and accepted while later ones are still being placed.
 */
async function setupOrders(
  ctx: SimContext,
  restaurant: EvalActor,
  customer: EvalActor,
): Promise<void> {
  for (let n = 0; n < ctx.opts.orders; n += 1) {
    const created = await requestJson(ctx.opts.baseUrl, "POST", "/api/orders", {
      token: customer.token,
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: "Sim dish", qty: 1, unit_price: randomInt(50, 500) }],
        delivery: {
          lat: ctx.opts.near.lat + randomBetween(-0.005, 0.005),
          lng: ctx.opts.near.lng + randomBetween(-0.005, 0.005),
        },
      },
    });
    if (created.status !== 200 || !isCreatedOrder(created.body)) {
      warn(`order ${n + 1}/${ctx.opts.orders} was not created: ${created.status} ${describeError(created.body)}`);
      continue;
    }

    const order: OrderState = {
      id: created.body.id,
      totalCents: created.body.total_cents,
      readyAt: null,
      firstOfferAt: null,
      acceptedAt: null,
      everOffered: false,
      acceptedDeliveries: 0,
      riderIds: new Set(),
      assigned: false,
      failure: null,
    };
    ctx.orders.set(order.id, order);
    ctx.counters.ordersCreated += 1;

    if (!(await payOrder(ctx, order))) {
      order.failure = "payment";
      continue;
    }
    ctx.counters.ordersPaid += 1;

    if (!(await changeStatus(ctx, order.id, "ACCEPTED", restaurant.token))) {
      order.failure = "restaurant accept";
      continue;
    }
    if (!(await changeStatus(ctx, order.id, "READY", restaurant.token))) {
      order.failure = "ready";
      continue;
    }
    order.readyAt = Date.now();
    ctx.counters.ordersReady += 1;
  }
}

// ---------------------------------------------------------------------------
// Riders: ping, poll, accept, deliver
// ---------------------------------------------------------------------------

/** Random-walk around `near` and post the location every 5 s. */
async function pingLoop(ctx: SimContext, rider: RiderState): Promise<void> {
  const { near } = ctx.opts;
  const stopped = (): boolean => ctx.stopped;
  while (!stopped()) {
    rider.lat = clamp(rider.lat + randomBetween(-0.0004, 0.0004), near.lat - 0.01, near.lat + 0.01);
    rider.lng = clamp(rider.lng + randomBetween(-0.0004, 0.0004), near.lng - 0.01, near.lng + 0.01);
    try {
      const res = await requestJson(
        ctx.opts.baseUrl,
        "POST",
        `/api/riders/${rider.actor.id}/location`,
        { token: rider.actor.token, body: { lat: rider.lat, lng: rider.lng } },
      );
      if (res.status !== 200) ctx.counters.pingFailures += 1;
    } catch {
      ctx.counters.pingFailures += 1;
    }
    await sleepWhile(5_000, stopped);
  }
}

/** Pick up and deliver an accepted order in the background, freeing capacity. */
async function completeDelivery(
  ctx: SimContext,
  rider: RiderState,
  orderId: string,
): Promise<void> {
  try {
    await sleep(randomInt(400, 900));
    await changeStatus(ctx, orderId, "PICKED_UP", rider.actor.token);
    await sleep(randomInt(400, 900));
    const delivered = await changeStatus(ctx, orderId, "DELIVERED", rider.actor.token);
    if (delivered) {
      rider.active = Math.max(0, rider.active - 1);
    } else {
      ctx.counters.deliveryFailures += 1;
    }
  } catch (error) {
    ctx.counters.deliveryFailures += 1;
    warn(`delivery of order ${orderId} failed: ${errorMessage(error)}`);
  }
}

/**
 * Poll this rider's offers and accept one with a small random delay.
 *
 * Every poll also records the first time an order was seen offered, which is
 * the dispatch latency sample. Accepts are allowed only below the rider's
 * capacity, and the server enforces the same rule regardless.
 */
async function workLoop(ctx: SimContext, rider: RiderState): Promise<void> {
  const stopped = (): boolean => ctx.stopped;
  while (!stopped()) {
    await sleepWhile(randomInt(800, 1_600), stopped);
    if (stopped()) return;

    try {
      const listed = await requestJson(
        ctx.opts.baseUrl,
        "GET",
        `/api/riders/${rider.actor.id}/offers`,
        { token: rider.actor.token, retryThrottled: false },
      );
      if (listed.status === 429) {
        // Shared-IP throttling: back off a little instead of retrying now.
        await sleepWhile(randomInt(1_000, 2_000), stopped);
        continue;
      }
      if (listed.status !== 200 || !isOffersBody(listed.body)) continue;

      const offers = listed.body.offers;
      const seenAt = Date.now();
      for (const offer of offers) {
        const order = ctx.orders.get(offer.order_id);
        if (order === undefined) continue;
        order.everOffered = true;
        order.firstOfferAt ??= seenAt;
      }
      if (offers.length === 0) continue;

      // At capacity a rider must not accept - with one exception: the
      // over-capacity probe. A pending offer while the rider is full is a rare
      // window, and there the server's answer is the assertion: a 409 is the
      // expected refusal, a 200 would mean capacity was not enforced.
      const atCapacity = rider.active >= rider.actor.capacity;
      const probe = atCapacity && Date.now() - rider.lastProbeAt >= PROBE_INTERVAL_MS;
      if (atCapacity && !probe) continue;
      if (probe) {
        rider.lastProbeAt = Date.now();
        rider.capacityProbes += 1;
      }

      const offer = pick(offers);
      await sleepWhile(randomInt(50, 350), stopped);
      if (stopped()) return;

      const accepted = await requestJson(
        ctx.opts.baseUrl,
        "POST",
        `/api/riders/${rider.actor.id}/offers/${offer.offer_id}/accept`,
        { token: rider.actor.token },
      );
      if (accepted.status !== 200 || !isAcceptResponse(accepted.body)) {
        rider.rejected += 1;
        ctx.counters.acceptsRejected += 1;
        continue;
      }

      if (probe) rider.capacityProbeAssignments += 1;
      rider.accepted += 1;
      rider.active += 1;
      rider.maxActive = Math.max(rider.maxActive, rider.active);
      ctx.counters.acceptsSucceeded += 1;

      const order = ctx.orders.get(accepted.body.order_id);
      if (order !== undefined) {
        order.acceptedDeliveries += 1;
        order.riderIds.add(accepted.body.rider_id);
        order.assigned = true;
        order.acceptedAt ??= Date.now();
      }

      const task = completeDelivery(ctx, rider, accepted.body.order_id).finally(() => {
        ctx.deliveryTasks.delete(task);
      });
      ctx.deliveryTasks.add(task);
    } catch (error) {
      warn(`rider ${rider.actor.id} work cycle failed: ${errorMessage(error)}`);
      await sleep(500);
    }
  }
}

// ---------------------------------------------------------------------------
// Run window
// ---------------------------------------------------------------------------

/** True once every READY order is assigned or was offered at least once. */
function isSettled(ctx: SimContext): boolean {
  for (const order of ctx.orders.values()) {
    if (order.readyAt === null || order.assigned || order.everOffered) continue;
    return false;
  }
  return true;
}

function logProgress(ctx: SimContext): void {
  let ready = 0;
  let assigned = 0;
  for (const order of ctx.orders.values()) {
    if (order.readyAt !== null) ready += 1;
    if (order.assigned) assigned += 1;
  }
  const elapsed = Math.round((Date.now() - ctx.startedAt) / 1000);
  const { counters } = ctx;
  console.log(
    `[${elapsed}s] ready=${ready} assigned=${assigned} accepts=${counters.acceptsSucceeded} rejected=${counters.acceptsRejected}`,
  );
}

/**
 * Let the riders work for `--duration`, then keep them working a little longer
 * until dispatch has settled (every READY order offered at least once). The
 * tail matters: an order waiting for a free rider has no offer yet, and the
 * settle window is what gives it one instead of counting as a failure.
 */
async function runRiderWindow(ctx: SimContext): Promise<void> {
  let lastLog = 0;
  while (Date.now() < ctx.deadline) {
    await sleep(250);
    if (Date.now() - lastLog >= 5_000) {
      lastLog = Date.now();
      logProgress(ctx);
    }
  }
  const settleDeadline = Date.now() + SETTLE_MAX_MS;
  while (!isSettled(ctx) && Date.now() < settleDeadline) {
    await sleep(250);
    if (Date.now() - lastLog >= 5_000) {
      lastLog = Date.now();
      logProgress(ctx);
    }
  }
}

// ---------------------------------------------------------------------------
// Final checks
// ---------------------------------------------------------------------------

type DbChecks = { doubleAssignments: number; capacityViolations: number };

/**
 * Authoritative invariant checks straight from Postgres, scoped to this run's
 * orders and riders so old data in a shared database never counts:
 * - an order with more than one non-cancelled delivery, or more than one
 *   distinct rider on its deliveries, was double-assigned;
 * - a rider whose deliveries ever overlapped more than its capacity was over
 *   capacity at some point. Concurrency comes from the delivery intervals
 *   (assigned_at until delivered_at, or now while still active), not from a
 *   single end-of-run snapshot, so a violation that has since been delivered
 *   is still seen. Cancelled deliveries are ignored: the table has no
 *   cancellation timestamp to end their interval.
 */
async function databaseChecks(
  pool: Pool,
  orderIds: string[],
  riderIds: string[],
): Promise<DbChecks> {
  const double = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM (SELECT order_id
               FROM deliveries
              WHERE order_id = ANY($1::uuid[]) AND status <> 'cancelled'
              GROUP BY order_id
             HAVING count(*) > 1 OR count(DISTINCT rider_id) > 1) doubled`,
    [orderIds],
  );
  const capacity = await pool.query<{ n: number }>(
    `WITH events AS (
       SELECT rider_id, assigned_at AS at, 1 AS delta
         FROM deliveries
        WHERE rider_id = ANY($1::uuid[]) AND status <> 'cancelled'
       UNION ALL
       SELECT rider_id, COALESCE(delivered_at, now()) AS at, -1 AS delta
         FROM deliveries
        WHERE rider_id = ANY($1::uuid[]) AND status <> 'cancelled'
     ),
     running AS (
       -- -1 sorts before +1 on a tie: a delivery ending as another starts
       -- is a handoff, not an overlap.
       SELECT rider_id, sum(delta) OVER (PARTITION BY rider_id ORDER BY at, delta) AS concurrent
         FROM events
     ),
     peaks AS (
       SELECT rider_id, max(concurrent)::int AS peak
         FROM running
        GROUP BY rider_id
     )
     SELECT count(*)::int AS n
       FROM peaks
       JOIN riders r ON r.id = peaks.rider_id
      WHERE peaks.peak > r.capacity`,
    [riderIds],
  );
  return {
    doubleAssignments: double.rows[0].n,
    capacityViolations: capacity.rows[0].n,
  };
}

type OrderSnapshot = { status: string; rider_id: string | null };

function isOrderSnapshot(body: unknown): body is OrderSnapshot {
  return (
    isObject(body) &&
    typeof body.status === "string" &&
    (body.rider_id === null || typeof body.rider_id === "string")
  );
}

/** The order's current state, straight from `GET /api/orders/:id`. */
async function getOrderSnapshot(
  ctx: SimContext,
  orderId: string,
  token: string,
): Promise<OrderSnapshot | null> {
  const res = await requestJson(ctx.opts.baseUrl, "GET", `/api/orders/${orderId}`, { token });
  if (res.status !== 200 || !isOrderSnapshot(res.body)) return null;
  return res.body;
}

/** Order ids with a pending offer, from every rider's listing; null when unknown. */
async function pendingOffersFromApi(ctx: SimContext): Promise<Set<string> | null> {
  const pending = new Set<string>();
  for (const rider of ctx.riders) {
    const listed = await requestJson(
      ctx.opts.baseUrl,
      "GET",
      `/api/riders/${rider.actor.id}/offers`,
      { token: rider.actor.token },
    );
    if (listed.status !== 200 || !isOffersBody(listed.body)) return null;
    for (const offer of listed.body.offers) pending.add(offer.order_id);
  }
  return pending;
}

/** Order ids with a pending offer, straight from Postgres (exact and cheap). */
async function pendingOffersFromDb(pool: Pool, orderIds: string[]): Promise<Set<string>> {
  if (orderIds.length === 0) return new Set();
  const res = await pool.query<{ order_id: string }>(
    "SELECT DISTINCT order_id FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'pending'",
    [orderIds],
  );
  return new Set(res.rows.map((row) => row.order_id));
}

/**
 * Unassigned orders that are not READY with a current pending offer.
 *
 * Local state can be stale, so each order is re-read from the API: only a
 * READY, riderless order needs an offer. A dispatch retry may sit between two
 * offers, so one retry window is allowed before an order counts as failed.
 * When the pending offers cannot be listed, an order that was offered at
 * least once is given the benefit of the doubt instead of inventing a
 * violation.
 */
async function countWithoutCurrentOffer(
  ctx: SimContext,
  pool: Pool | null,
  orderIds: string[],
): Promise<number> {
  const unassigned = [...ctx.orders.values()].filter(
    (order) => order.readyAt !== null && !order.assigned,
  );
  const customer = ctx.customer;
  if (unassigned.length === 0 || customer === null) return 0;

  const listPending = (): Promise<Set<string> | null> =>
    pool !== null ? pendingOffersFromDb(pool, orderIds) : pendingOffersFromApi(ctx);

  const check = async (pending: Set<string> | null): Promise<string[]> => {
    const offenders: string[] = [];
    for (const order of unassigned) {
      const snapshot = await getOrderSnapshot(ctx, order.id, customer.token);
      if (snapshot === null) continue; // unknown: never invent a violation
      // Assigned, or no longer READY (a setup failure counted elsewhere).
      if (snapshot.rider_id !== null || snapshot.status !== "READY") continue;
      const hasOffer = pending !== null ? pending.has(order.id) : order.everOffered;
      if (!hasOffer) offenders.push(order.id);
    }
    return offenders;
  };

  let offenders = await check(await listPending());
  if (offenders.length > 0) {
    // The dispatch retry delay is 5 s: give a between-offers order one window.
    await sleep(5_500);
    offenders = await check(await listPending());
  }
  return offenders.length;
}

/** Tally the run and check the invariants from the API's answers and from Postgres. */
async function finalChecks(ctx: SimContext): Promise<SimulationSummary> {
  const ready = [...ctx.orders.values()].filter((order) => order.readyAt !== null);
  const assigned = ready.filter((order) => order.assigned);
  const offered = ready.filter((order) => order.everOffered);

  const offerLatencies = ready.flatMap((order) =>
    order.readyAt !== null && order.firstOfferAt !== null ? [order.firstOfferAt - order.readyAt] : [],
  );
  const assignLatencies = ready.flatMap((order) =>
    order.readyAt !== null && order.acceptedAt !== null ? [order.acceptedAt - order.readyAt] : [],
  );

  const apiDoubleAssignments = [...ctx.orders.values()].filter(
    (order) => order.acceptedDeliveries > 1 || order.riderIds.size > 1,
  ).length;
  const apiCapacityViolations = ctx.riders.filter(
    (rider) => rider.maxActive > rider.actor.capacity || rider.capacityProbeAssignments > 0,
  ).length;
  const capacityProbes = ctx.riders.reduce((sum, rider) => sum + rider.capacityProbes, 0);
  const capacityProbeAssignments = ctx.riders.reduce(
    (sum, rider) => sum + rider.capacityProbeAssignments,
    0,
  );

  const orderIds = [...ctx.orders.keys()];
  const riderIds = ctx.riders.map((rider) => rider.actor.id);
  let db: DbChecks | null = null;
  let ordersWithoutCurrentOffer: number;
  if (ctx.opts.databaseUrl !== undefined && ctx.opts.databaseUrl !== "") {
    const pool = new Pool({ connectionString: ctx.opts.databaseUrl, max: 1 });
    try {
      db = await databaseChecks(pool, orderIds, riderIds);
      ordersWithoutCurrentOffer = await countWithoutCurrentOffer(ctx, pool, orderIds);
    } catch (error) {
      warn(`database checks skipped: ${errorMessage(error)}`);
      ordersWithoutCurrentOffer = await countWithoutCurrentOffer(ctx, null, orderIds);
    } finally {
      await pool.end();
    }
  } else {
    warn("database checks skipped: no DATABASE_URL");
    ordersWithoutCurrentOffer = await countWithoutCurrentOffer(ctx, null, orderIds);
  }

  const doubleAssignments = Math.max(apiDoubleAssignments, db?.doubleAssignments ?? 0);
  const capacityViolations = Math.max(apiCapacityViolations, db?.capacityViolations ?? 0);

  const summary: SimulationSummary = {
    ok: false,
    base_url: ctx.opts.baseUrl,
    orders_requested: ctx.opts.orders,
    orders_created: ctx.counters.ordersCreated,
    orders_paid: ctx.counters.ordersPaid,
    orders_ready: ctx.counters.ordersReady,
    setup_failures: ctx.opts.orders - ctx.counters.ordersReady,
    riders: ctx.opts.riders,
    duration_seconds: ctx.opts.durationSec,
    offered_orders: offered.length,
    assigned_orders: assigned.length,
    dispatch_success_rate: ratio(assigned.length, ready.length),
    offer_success_rate: ratio(offered.length, ready.length),
    dispatch_latency_ms: {
      p50: percentile(offerLatencies, 50),
      p95: percentile(offerLatencies, 95),
    },
    assignment_latency_ms: {
      p50: percentile(assignLatencies, 50),
      p95: percentile(assignLatencies, 95),
    },
    accepts_succeeded: ctx.counters.acceptsSucceeded,
    accepts_rejected: ctx.counters.acceptsRejected,
    capacity_probes: capacityProbes,
    capacity_probe_assignments: capacityProbeAssignments,
    ping_failures: ctx.counters.pingFailures,
    status_failures: ctx.counters.statusFailures,
    delivery_failures: ctx.counters.deliveryFailures,
    double_assignments: doubleAssignments,
    capacity_violations: capacityViolations,
    api_double_assignments: apiDoubleAssignments,
    api_capacity_violations: apiCapacityViolations,
    db_double_assignments: db?.doubleAssignments ?? null,
    db_capacity_violations: db?.capacityViolations ?? null,
    orders_without_current_offer: ordersWithoutCurrentOffer,
  };
  summary.ok = summaryOk({
    ordersRequested: summary.orders_requested,
    ordersPaid: summary.orders_paid,
    ordersReady: summary.orders_ready,
    doubleAssignments: summary.double_assignments,
    capacityViolations: summary.capacity_violations,
    ordersWithoutRiderOrOffer: summary.orders_without_current_offer,
  });
  return summary;
}

/** Print the machine-readable summary line and a human one-liner. */
function printSummary(summary: SimulationSummary): void {
  console.log(`SIMULATION_SUMMARY ${JSON.stringify(summary)}`);
  console.log(
    `double_assignments: ${summary.double_assignments}  capacity_violations: ${summary.capacity_violations}  ` +
      `dispatch_success_rate: ${summary.dispatch_success_rate}  ` +
      `p50_dispatch_ms: ${summary.dispatch_latency_ms.p50}  p95_dispatch_ms: ${summary.dispatch_latency_ms.p95}`,
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** Run one full simulation; returns the process exit code. */
export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }

  let opts: SimulateOptions;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(`simulate: ${errorMessage(error)}\n\n${USAGE}`);
    return 1;
  }

  const ctx = createContext(opts);
  const riderTasks: Promise<void>[] = [];
  console.log(
    `simulating ${opts.orders} orders against ${opts.baseUrl} with ${opts.riders} riders for ${opts.durationSec}s`,
  );

  try {
    const { restaurant, customer } = await createActors(ctx);
    ctx.customer = customer;
    for (const rider of ctx.riders) {
      riderTasks.push(pingLoop(ctx, rider), workLoop(ctx, rider));
    }
    await setupOrders(ctx, restaurant, customer);
    await runRiderWindow(ctx);
  } catch (error) {
    warn(`simulation failed: ${errorMessage(error)}`);
    ctx.stopped = true;
    await Promise.allSettled(riderTasks);
    return 1;
  }

  ctx.stopped = true;
  await Promise.allSettled(riderTasks);
  await Promise.allSettled([...ctx.deliveryTasks]);

  const summary = await finalChecks(ctx);
  printSummary(summary);
  return summary.ok ? 0 : 1;
}

// Run only when executed directly (npx tsx scripts/simulate.ts), not on import.
const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(path.resolve(entrypoint)).href) {
  process.exitCode = await main();
}
