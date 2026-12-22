# Tomato Live Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the Tomato Live order-dispatch and live-tracking backend - API, async dispatch worker, Redis GEO location store, SSE tracking with ETA, signed payment webhooks, grounded AI support - and deploy it on Railway with the exact contract from the brief.

**Architecture:** One TypeScript/Fastify deployable with clear modules, backed by Postgres (source of truth for orders, offers, deliveries, payments) and Redis (GEO rider index, presence TTLs, BullMQ dispatch queue, offer-timeout keys, pub/sub for SSE). Correctness of dispatch lives in Postgres constraints and row locks, never in timing.

**Tech Stack:** Node 24, TypeScript (strict), Fastify 5, @fastify/jwt, @fastify/swagger + swagger-ui, @fastify/rate-limit, pg, ioredis, BullMQ, zod for env config, vitest for tests, Docker Compose for local Postgres 16 + Redis 7.

**Spec:** `docs/superpowers/specs/2026-12-21-tomato-live-design.md`

## Global Constraints

- Exact contract names: `POST /api/orders`, `POST /api/orders/:id/status`, `POST /api/riders/:id/location`, `POST /api/riders/:id/offers/:offerId/accept`, `GET /api/orders/:id`, `GET /api/orders/:id/track`, `GET /api/riders/:id/offers`, `POST /api/payments/webhook`, `POST /api/eval/actors`, OpenAPI at `/docs`.
- `GET /api/riders/:id/offers` returns exactly `{"offers":[{"offer_id","order_id"}]}`.
- Eval actors response: `{"riders":[{"id","token","capacity"}],"restaurants":[{"id","token"}],"customers":[{"id","token"}]}`; enabled only when `EVAL_MODE=true`.
- Webhook: header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`; secret `whsec_aiopen_r2_test`; body `{id,type:"payment.succeeded",data:{order_id,amount}}`.
- Order JSON always includes `id`, `status`, `total`; money is stored in integer paise and exposed as `total` (rupees, 2 dp) + `total_cents` + `currency:"INR"`.
- Status vocabulary exactly `PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, plus `CANCELLED`. Roles exactly `customer`, `restaurant`, `rider`, `admin`.
- Offer timeout 30 s (`OFFER_TIMEOUT_MS` default 30000), rider capacity default 2, rider considered offline after 60 s without a ping.
- Error format everywhere: `{"error":{"code","message","details"}}`.
- No secrets in the repo; `.env.example` only. JWT HS256.
- Deployment: Railway Free - app + Postgres + Redis, 3 services max, 1 vCPU / 0.5 GB each.
- TypeScript strict; no `any` in exported signatures; UUIDs from `crypto.randomUUID()`.

## Review Focus

- Two accepts racing on the same offer: exactly one 200, the rest 409.
- A replayed valid webhook: exactly one payment effect.
- A rider silent for more than 60 s: never offered an order, even if still in the GEO index.
- Accept after `expires_at` while the timeout job is delayed: 409, never a second assignment.
- SSE client reconnect or slow consumer: snapshot on connect, no leaked listeners or open handles.

---

### Task 1: Scaffold, config, health endpoint

**Files:**
- Create: `package.json`, `tsconfig.json`, `.gitignore`, `.env.example`, `docker-compose.yml`
- Create: `src/config.ts`, `src/app.ts`, `src/server.ts`
- Test: `tests/health.test.ts`

**Interfaces:**
- Produces: `type Config = { port:number; databaseUrl:string; redisUrl:string; jwtSecret:string; webhookSecret:string; evalMode:boolean; offerTimeoutMs:number; presenceTtlSec:number; rateLimitGlobalMax:number; rateLimitWindowMs:number }`
- Produces: `loadConfig(env: NodeJS.ProcessEnv): Config`
- Produces: `buildApp(config: Config): Promise<FastifyInstance>`

- [ ] **Step 1: Initialize the project**

Run: `npm init -y`, then install exactly:
`npm i fastify @fastify/jwt @fastify/swagger @fastify/swagger-ui @fastify/rate-limit @fastify/cors pg ioredis bullmq zod`
`npm i -D typescript tsx vitest @types/node @types/pg`
Set `"type":"module"`, scripts `dev: tsx watch src/server.ts`, `build: tsc -p tsconfig.json`, `start: node dist/server.js`, `test: vitest run`, `migrate: tsx scripts/migrate.ts`.
`tsconfig.json`: `strict: true`, `target: ES2022`, `module: NodeNext`, `moduleResolution: NodeNext`, `outDir: dist`, `rootDir: .`.

- [ ] **Step 2: Write the failing test**

`tests/health.test.ts`
```ts
import { describe, it, expect } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

describe("health", () => {
  it("returns ok", async () => {
    const app = await buildApp(loadConfig({}));
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "ok" });
    await app.close();
  });
});
```

- [ ] **Step 3: Run it to see it fail**

Run: `npm test -- health`
Expected: FAIL - cannot find module `../src/app.js`.

- [ ] **Step 4: Implement config and app**

`src/config.ts`: zod schema with defaults - `PORT=3000`, `DATABASE_URL=postgres://postgres:postgres@localhost:5432/tomato`, `REDIS_URL=redis://localhost:6379`, `JWT_SECRET=dev-secret`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_MODE=false`, `OFFER_TIMEOUT_MS=30000`, `PRESENCE_TTL_SEC=60`, `RATE_LIMIT_GLOBAL_MAX=1000`, `RATE_LIMIT_WINDOW_MS=60000`.
`src/app.ts`: create Fastify with logger, register `GET /healthz` returning `{status:"ok"}`, return app. `src/server.ts`: load config, build app, `listen({port, host:"0.0.0.0"})`.

- [ ] **Step 5: Add local infra files**

`docker-compose.yml`: `postgres:16` with `POSTGRES_PASSWORD=postgres`, `POSTGRES_DB=tomato`, port 5432; `redis:7` port 6379.
`.gitignore`: `node_modules/`, `dist/`, `.env`, `coverage/`.
`.env.example`: every env var name above with safe placeholder values.

- [ ] **Step 6: Run tests and commit**

Run: `npm test -- health` → PASS. Then `git init`, `git add -A`, `git commit -m "chore: scaffold fastify app with config and health check"`.

---

### Task 2: Database schema, pool and migration runner

**Files:**
- Create: `src/db/pool.ts`, `src/db/migrate.ts`, `src/db/migrations/001_init.sql`, `scripts/migrate.ts`
- Test: `tests/db/schema.test.ts`

**Interfaces:**
- Produces: `createPool(databaseUrl: string): Pool`
- Produces: `runMigrations(pool: Pool, dir: string): Promise<string[]>`

- [ ] **Step 1: Write the failing test**

`tests/db/schema.test.ts` - connects to `TEST_DATABASE_URL`, runs migrations, then:
```ts
const order = await insertOrder(pool);           // helper inserts minimal order
await pool.query("INSERT INTO offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'pending',now()+interval '30 seconds')", [order, rider]);
await expect(pool.query("INSERT INTO offers(order_id,rider_id,status,expires_at) VALUES($1,$2,'pending',now()+interval '30 seconds')", [order, rider]))
  .rejects.toMatchObject({ code: "23505" });
```
Also asserts a pending offer after an expired one is allowed (partial index only covers `pending`).

- [ ] **Step 2: Run it to see it fail**

Run: `npm test -- schema`
Expected: FAIL - `runMigrations` not defined.

- [ ] **Step 3: Implement the pool and runner**

`src/db/pool.ts`: `new Pool({connectionString, max:5})`.
`src/db/migrate.ts`: create `schema_migrations(name text primary key, applied_at timestamptz)`; read `*.sql` sorted, skip applied, run each inside a transaction, record name.
`scripts/migrate.ts`: load config, run migrations from `src/db/migrations`.

- [ ] **Step 4: Write `001_init.sql`**

Enums: `user_role`, `order_status` (`PLACED,ACCEPTED,READY,PICKED_UP,DELIVERED,CANCELLED`), `payment_status` (`pending,paid,failed,refunded`), `offer_status` (`pending,accepted,expired,declined,cancelled`), `delivery_status` (`assigned,picked_up,delivered,cancelled`).

Tables (exact columns from the spec section 6), plus these non-negotiable indexes:
```sql
CREATE UNIQUE INDEX one_pending_offer_per_order ON offers(order_id) WHERE status = 'pending';
CREATE INDEX deliveries_rider_active ON deliveries(rider_id, status);
CREATE UNIQUE INDEX deliveries_order_unique ON deliveries(order_id);
CREATE UNIQUE INDEX payments_event_unique ON payments(provider_event_id);
CREATE UNIQUE INDEX webhook_events_event_unique ON webhook_events(provider_event_id);
CREATE UNIQUE INDEX idempotency_unique ON idempotency_keys(user_id, key, endpoint);
CREATE INDEX orders_status_idx ON orders(status);
CREATE INDEX riders_user_idx ON riders(user_id);
```
`users.email` unique; `restaurants.user_id`, `riders.user_id` reference users; all FKs `ON DELETE RESTRICT`.

- [ ] **Step 5: Run tests and commit**

Run: `docker compose up -d`, `npm run migrate`, `npm test -- schema` → PASS.
Commit: `feat: add postgres schema with dispatch invariants and migration runner`.

---

### Task 3: Consistent errors and OpenAPI docs

**Files:**
- Create: `src/errors.ts`
- Modify: `src/app.ts`
- Test: `tests/errors.test.ts`

**Interfaces:**
- Produces: `class AppError extends Error { constructor(code: string, status: number, message: string, details?: unknown) }`
- Produces: `errorHandler(error, request, reply)` and `notFoundHandler(request, reply)` registered on the app.
- Produces: `registerOpenApi(app)` so `/docs` and `/docs/json` serve the spec.

- [ ] **Step 1: Write the failing tests**

```ts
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
it("serves openapi", async () => {
  const res = await app.inject({ method: "GET", url: "/docs/json" });
  expect(res.statusCode).toBe(200);
  expect(res.json().openapi).toMatch(/^3\./);
});
```
The test app registers a `POST /__test/echo` with a JSON schema `{n: {type:"integer"}}`, required `n`.

- [ ] **Step 2: Run to see them fail** - `npm test -- errors` → FAIL (no error format, no /docs).

- [ ] **Step 3: Implement**

`src/errors.ts`: `AppError`; `errorHandler` maps `AppError` to its status/code, Fastify validation (`error.validation`) to 400 `VALIDATION_ERROR` with details, JWT errors to 401 `UNAUTHORIZED`, and unknown errors to 500 `INTERNAL` (never leak the message). `notFoundHandler` returns 404 `NOT_FOUND`. Register `@fastify/swagger` with `openapi: {info:{title:"Tomato Live API",version:"1.0.0"}}` and `@fastify/swagger-ui` at `/docs`.

- [ ] **Step 4: Run tests and commit** - PASS, then `git commit -m "feat: consistent error format and openapi docs"`.

---

### Task 4: Auth, roles and seeded logins

**Files:**
- Create: `src/auth/password.ts`, `src/auth/guards.ts`, `src/modules/auth/routes.ts`, `src/modules/auth/service.ts`, `scripts/seed.ts`
- Modify: `src/app.ts`
- Test: `tests/auth/auth.test.ts`

**Interfaces:**
- Produces: `hashPassword(plain: string): Promise<string>`, `verifyPassword(plain: string, hash: string): Promise<boolean>` using `node:crypto` scrypt.
- Produces: `signToken(app, userId, role): string`; `authenticate(request)` sets `request.user = {sub, role}`; `requireRole(...roles)` preHandler returning 403 `FORBIDDEN`.
- Routes: `POST /api/auth/register` (customer only), `POST /api/auth/login`, `GET /api/auth/me`.
- Login response: `{token, user:{id, role, email}}`.
- `scripts/seed.ts` creates admin `admin@tomato.test / Admin123!`, customer `customer@tomato.test / Customer123!`, restaurant `restaurant@tomato.test / Restaurant123!`, rider `rider@tomato.test / Rider123!`.

- [ ] **Step 1: Write the failing tests**

```ts
it("registers, logs in and returns me", async () => {
  await app.inject({ method: "POST", url: "/api/auth/register", payload: { email: "a@b.test", password: "Secret123!", name: "A" } });
  const login = await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "a@b.test", password: "Secret123!" } });
  expect(login.statusCode).toBe(200);
  const { token } = login.json();
  const me = await app.inject({ method: "GET", url: "/api/auth/me", headers: { authorization: `Bearer ${token}` } });
  expect(me.json().user.role).toBe("customer");
});
it("rejects wrong password with 401", async () => { /* ... expects UNAUTHORIZED */ });
it("rejects privileged self-registration", async () => { /* role: "admin" → 400 or role ignored; assert role is customer */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- auth` → FAIL.

- [ ] **Step 3: Implement**

`src/auth/password.ts` with `randomBytes(16)` salt, `scrypt` 64-byte key, `timingSafeEqual` compare, format `scrypt$<salt>$<hash>`.
Register `@fastify/jwt` with `secret: config.jwtSecret`; `app.decorate("authenticate", ...)` verifies the bearer token and sets `request.user`. Guards check `request.user.role`.
Register only customers from `/register`; ignore any client `role` field.
`scripts/seed.ts` upserts users + rider/restaurant rows for the demo logins (idempotent by email).

- [ ] **Step 4: Run tests and commit** - `npm test -- auth` → PASS; `git commit -m "feat: jwt auth with roles and seeded demo logins"`.

---

### Task 5: Eval actor factory

**Files:**
- Create: `src/modules/eval/routes.ts`, `src/modules/eval/service.ts`
- Modify: `src/app.ts`
- Test: `tests/eval/actors.test.ts`

**Interfaces:**
- Produces: `createActors(deps, input: {riders:number; restaurants:number; customers:number; near:{lat:number; lng:number}; rider_capacity?:number}): Promise<{riders:{id,token,capacity}[]; restaurants:{id,token}[]; customers:{id,token}[]}>`
- Route `POST /api/eval/actors`: returns 404 `NOT_FOUND` when `EVAL_MODE` is false; otherwise 200 with exactly those keys (unauthenticated when enabled).

- [ ] **Step 1: Write the failing tests**

```ts
it("creates actors with tokens", async () => {
  const res = await app.inject({ method: "POST", url: "/api/eval/actors", payload: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 } });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(Object.keys(body).sort()).toEqual(["customers", "restaurants", "riders"]);
  expect(body.riders[0]).toEqual({ id: expect.any(String), token: expect.any(String), capacity: 2 });
  // rider id works on a rider route; token authenticates as rider
});
it("is hidden when eval mode is off", async () => { /* app with evalMode false → 404 */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- actors` → FAIL.

- [ ] **Step 3: Implement**

Create users `eval-rider-<n>@tomato.test` (password random), rider rows and restaurants and customers near `near`. Restaurants are spread within ~1 km of `near` (`near.lat + (Math.random()-0.5)*0.01`) and carry Postgres coordinates; customers are plain users near the same point. Rider rows are created **without** a Redis GEO entry or presence key (deviation from the original wording): a grader must `POST /api/riders/:id/location`, as the simulator does, before dispatch can offer that rider an order. `riders[].id` is `riders.id` (never the user id). Tokens are signed with the user's id and role. Use a transaction so a partial payload is never returned. Default capacity 2.

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: env-gated eval actor factory"`.

---

### Task 6: Order creation with idempotency

**Files:**
- Create: `src/modules/orders/routes.ts`, `src/modules/orders/service.ts`, `src/modules/orders/serializer.ts`
- Modify: `src/app.ts`
- Test: `tests/orders/create.test.ts`

**Interfaces:**
- Produces: `createOrder(deps, userId: string, body: CreateOrderInput, idempotencyKey?: string): Promise<{order: OrderJson; replayed: boolean}>`
- `CreateOrderInput` accepts `restaurant_id` (or `restaurantId`), `items[{name,qty,unit_price?|price?}]`, delivery coordinates as `delivery:{lat,lng}` or `delivery_lat`/`delivery_lng`, optional `total`.
- Produces: `serializeOrder(row, items): {id,status,total,total_cents,currency:"INR",items,restaurant_id,customer_id,rider_id,created_at}`.
- Route `POST /api/orders` (customer token) → 200 with the order JSON at the top level (the same stored response on replay).

- [ ] **Step 1: Write the failing tests**

```ts
it("creates an order with computed total", async () => {
  const res = await postOrder({ items: [{ name: "Dosa", qty: 2, unit_price: 120 }], restaurant_id: rid, delivery: { lat: 12.98, lng: 77.6 } }, "key-1");
  expect(res.statusCode).toBe(200);
  expect(res.json().status).toBe("PLACED");
  expect(res.json().total).toBe(240);
  expect(res.json().total_cents).toBe(24000);
});
it("replays the same key and body", async () => {
  const a = await postOrder(body, "key-1"); const b = await postOrder(body, "key-1");
  expect(b.json().id).toBe(a.json().id);
  expect(dbCountOrders()).toBe(1);
});
it("rejects same key with a different body", async () => {
  await postOrder(body, "key-1");
  const res = await postOrder({ ...body, items: [{ name: "Idli", qty: 1, unit_price: 50 }] }, "key-1");
  expect(res.statusCode).toBe(409);
  expect(res.json().error.code).toBe("CONFLICT");
});
it("works without the header", async () => { /* 201 */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- create` → FAIL.

- [ ] **Step 3: Implement**

Validate the body with a Fastify schema; normalize aliases in the service. Compute `total_cents` from items (`qty * unit_price_cents`; accept `unit_price` in rupees as a number, convert with `Math.round(x*100)`); if no items, require `total` (rupees) or `total_cents`. In one transaction: insert order + items; when a key is present, insert into `idempotency_keys` with `sha256(JSON.stringify(normalizedBody))`; on unique conflict, read the stored row - same hash → return stored status/body, different hash → `409 CONFLICT`. Store the response after commit.

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: idempotent order creation"`.

---

### Task 7: Order state machine and status endpoint

**Files:**
- Create: `src/modules/orders/stateMachine.ts`, `src/modules/orders/statusService.ts`
- Modify: `src/modules/orders/routes.ts`
- Test: `tests/orders/stateMachine.test.ts`, `tests/orders/status.test.ts`

**Interfaces:**
- Produces: `type OrderStatus`; `canTransition(from: OrderStatus, to: OrderStatus, actor: {role: Role; isAssignedRider: boolean; isRestaurantOwner: boolean; isOrderCustomer: boolean}): {ok: true} | {ok: false; code: string; message: string}`
- Produces: `changeStatus(deps, orderId, to, actor): Promise<OrderJson>`
- Route `POST /api/orders/:id/status` body `{status: OrderStatus}`.

- [ ] **Step 1: Write the failing unit tests**

Table-driven, one case per legal edge and several illegal ones:
```ts
it("allows the happy path", () => {
  expect(canTransition("PLACED", "ACCEPTED", restaurantActor).ok).toBe(true);
  expect(canTransition("ACCEPTED", "READY", restaurantActor).ok).toBe(true);
  expect(canTransition("READY", "PICKED_UP", assignedRider).ok).toBe(true);
  expect(canTransition("PICKED_UP", "DELIVERED", assignedRider).ok).toBe(true);
});
it("rejects skips and backwards moves", () => {
  expect(canTransition("PLACED", "READY", restaurantActor)).toMatchObject({ ok: false, code: "ILLEGAL_TRANSITION" });
  expect(canTransition("DELIVERED", "PICKED_UP", assignedRider).ok).toBe(false);
});
it("only the assigned rider can pick up", () => {
  expect(canTransition("READY", "PICKED_UP", otherRider).ok).toBe(false);
});
```
Integration test: POST status `READY` on a PLACED order → 409 `ILLEGAL_TRANSITION`; posting the same status twice → second is 200 no-op with no extra `order_events` row.

- [ ] **Step 2: Run to see them fail** - `npm test -- stateMachine` → FAIL.

- [ ] **Step 3: Implement**

A transition table exactly as spec section 8. `changeStatus` runs in a transaction: lock the order, load actor context (restaurant owner? assigned rider? customer?), check the transition, write `order_events`, update order. Same status → return unchanged. Illegal → `AppError("ILLEGAL_TRANSITION", 409)`. Role mismatch → 403. Cancellation rules per the table. When the new status is READY, call `enqueueDispatch(orderId)` (added in Task 12; leave a typed no-op seam `dispatchOnReady` now).

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: order state machine with role-aware transitions"`.

---

### Task 8: Get one order

**Files:**
- Modify: `src/modules/orders/routes.ts`, `src/modules/orders/service.ts`
- Test: `tests/orders/get.test.ts`

**Interfaces:**
- Produces: `getOrder(deps, orderId, actor): Promise<OrderJson>` (throws 404 `NOT_FOUND` or 403 `FORBIDDEN`).

- [ ] **Step 1: Write the failing tests** - owner customer 200 with `id/status/total`; another customer 403; assigned rider 200; admin 200; unknown id 404.
- [ ] **Step 2: Run to see them fail** - `npm test -- get` → FAIL.
- [ ] **Step 3: Implement** - load order + items; authorize owner customer, owning restaurant, assigned rider, admin; serialize.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: order detail with object-level authorization"`.

---

### Task 9: Rider location ingestion

**Files:**
- Create: `src/modules/riders/presence.ts`, `src/modules/riders/locationService.ts`
- Modify: `src/modules/riders/routes.ts` (create file), `src/app.ts`
- Test: `tests/riders/location.test.ts`

**Interfaces:**
- Produces: `recordPing(redis: Redis, riderId: string, lat: number, lng: number, now: Date): Promise<void>` using one pipeline.
- Produces: `isOnline(redis: Redis, riderId: string): Promise<boolean>` (`EXISTS riders:online:<id>`).
- Produces: keys `riders:geo` (GEO), `riders:online:<id>` (TTL), `riders:last_ping` (ZSET).
- Route `POST /api/riders/:id/location` body `{lat,lng}` (or latitude/longitude) → 200 `{ok:true}`.

- [ ] **Step 1: Write the failing tests**

```ts
it("stores the ping in geo and sets a 60s presence key", async () => {
  await recordPing(redis, riderId, 12.97, 77.59, new Date());
  const pos = await redis.geopos("riders:geo", riderId);
  expect(Number(pos[0][0])).toBeCloseTo(77.59, 5);
  expect(await redis.ttl(`riders:online:${riderId}`)).toBeGreaterThan(0);
  expect(await isOnline(redis, riderId)).toBe(true);
});
it("rejects a rider token for another rider", async () => { /* 403 */ });
it("rejects out-of-range coordinates", async () => { /* lat 91 → 400 VALIDATION_ERROR */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- location` → FAIL.

- [ ] **Step 3: Implement**

Validate lat ∈ [-90,90], lng ∈ [-180,180]. Authorize rider token whose rider row matches `:id`, or admin. Pipeline: `geoadd`, `set ... EX 60`, `zadd`. Return 200 `{ok:true}`. Update `riders.last_seen_at` opportunistically at most once per 30 s (optional, documented).

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: high-frequency rider location ingestion with presence ttl"`.

---

### Task 10: Offline detection sweeper

**Files:**
- Create: `src/modules/riders/offlineSweeper.ts`
- Modify: `src/server.ts` (start interval), `src/app.ts` (deps)
- Test: `tests/riders/offline.test.ts`

**Interfaces:**
- Produces: `sweepOfflineRiders(deps: {redis; db; now: Date}): Promise<string[]>` - ids marked offline.
- Produces: `startOfflineSweeper(deps, intervalMs = 15000): () => void` (returns stop; `unref()` the timer).

- [ ] **Step 1: Write the failing test**

```ts
it("marks silent riders offline and removes them from geo", async () => {
  await recordPing(redis, riderId, 12.97, 77.59, new Date(Date.now() - 120_000));
  await redis.zadd("riders:last_ping", Date.now() - 120_000, riderId);
  await redis.del(`riders:online:${riderId}`);          // simulate TTL expiry
  const offline = await sweepOfflineRiders({ redis, db, now: new Date() });
  expect(offline).toContain(riderId);
  expect(await redis.zscore("riders:geo", riderId)).toBeNull();
  expect((await getRider(db, riderId)).status).toBe("offline");
});
it("keeps recently pinged riders", async () => { /* 10s old ping stays online */ });
```

- [ ] **Step 2: Run to see it fail** - `npm test -- offline` → FAIL.
- [ ] **Step 3: Implement** - `ZRANGEBYSCORE riders:last_ping -inf (now-60000)`, for each id without presence key: `ZREM` from the ping ZSET, `ZREM` from `riders:geo`, batch `UPDATE riders SET status='offline' WHERE id = ANY($1)`. Presence TTL remains the source of truth for dispatch.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: offline detection for silent riders"`.

---

### Task 11: Rider offers listing

**Files:**
- Modify: `src/modules/riders/routes.ts`, create `src/modules/riders/offersService.ts`
- Test: `tests/riders/offers-list.test.ts`

**Interfaces:**
- Produces: `listPendingOffers(deps, riderId): Promise<{offers:{offer_id:string; order_id:string}[]}>`
- Route `GET /api/riders/:id/offers` → exactly that object.

- [ ] **Step 1: Write the failing test** - insert two pending offers and one expired for the rider; expect exactly the two pending, shape deep-equal `{offers:[{offer_id,order_id}]}`, and no extra keys.
- [ ] **Step 2: Run it to see it fail** - `npm test -- offers-list` → FAIL.
- [ ] **Step 3: Implement** - authorize rider-or-admin, `SELECT id, order_id FROM offers WHERE rider_id=$1 AND status='pending' ORDER BY created_at`, map to `offer_id`.
- [ ] **Step 4: Run test and commit** - PASS; `git commit -m "feat: rider pending offers endpoint"`.

---

### Task 12: Dispatch queue and nearest-rider offers

**Files:**
- Create: `src/modules/dispatch/queue.ts`, `src/modules/dispatch/worker.ts`, `src/modules/dispatch/dispatchService.ts`
- Modify: `src/modules/orders/statusService.ts` (wire `dispatchOnReady`), `src/server.ts` (start worker)
- Test: `tests/dispatch/dispatch.test.ts`

**Interfaces:**
- Produces: `createDispatchQueue(redisUrl: string): Queue`; `enqueueDispatch(queue, orderId): Promise<void>` with `jobId = "dispatch:" + orderId`.
- Produces: `dispatchOrder(deps, orderId): Promise<"offered" | "no_rider" | "skipped">`.
- Produces: `createDispatchWorker(deps): Worker`.

- [ ] **Step 1: Write the failing tests** (real Postgres + Redis, worker processor called directly)

```ts
it("offers a READY order to the nearest online rider", async () => {
  const near = await makeRider({ lat: 12.9701, lng: 77.5901, online: true });
  const far  = await makeRider({ lat: 13.10, lng: 77.70, online: true });
  const order = await makeReadyPaidOrder({ restaurant: { lat: 12.97, lng: 77.59 } });
  expect(await dispatchOrder(deps, order.id)).toBe("offered");
  const offers = await pendingOffers(order.id);
  expect(offers).toHaveLength(1);
  expect(offers[0].rider_id).toBe(near.id);
});
it("skips offline riders even if present in geo", async () => { /* geo has rider, presence key deleted → no offer */ });
it("skips riders at capacity", async () => { /* capacity 2, two active deliveries → next candidate */ });
it("is a no-op when a pending offer already exists", async () => { /* second dispatch → skipped, still one offer */ });
it("does not dispatch unpaid orders", async () => { /* payment_status pending → skipped */ });
it("retries when no rider is available", async () => { /* returns no_rider; no offer */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- dispatch` → FAIL.

- [ ] **Step 3: Implement**

`dispatchService.ts`:
1. Open a transaction, `SELECT ... FOR UPDATE` the order; require `status='READY'`, `payment_status='paid'`, `rider_id IS NULL`; require no pending offer (also protected by the unique index).
2. `redis.geosearch("riders:geo", "FROMLONLAT", restaurant.lng, restaurant.lat, "BYRADIUS", 5, "km", "ASC", "COUNT", 50)`.
3. For each candidate: `isOnline`, no pending offer for that rider, `countActiveDeliveries < capacity`, and not already tried (query offers history for the order).
4. Insert the offer with `expires_at = now + OFFER_TIMEOUT_MS`; catch `23505` and return `skipped`.
5. Publish `offer_created` on `order:<id>` and `rider:<id>` channels; add the delayed timeout job with `jobId = "offer-timeout:" + offerId` and `delay: OFFER_TIMEOUT_MS`.
6. No candidate → return `no_rider` and enqueue a retry with `delay: 5000` and a monotonically increasing job id.

Worker: `new Worker("dispatch", async job => dispatchOrder(deps, job.data.orderId), {connection})`; wire `dispatchOnReady = (orderId) => enqueueDispatch(queue, orderId)` into the status service.

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: async dispatch worker offering ready orders to nearest rider"`.

---

### Task 13: Atomic offer accept

**Files:**
- Create: `src/modules/riders/acceptService.ts`
- Modify: `src/modules/riders/routes.ts`
- Test: `tests/riders/accept.test.ts`

**Interfaces:**
- Produces: `acceptOffer(deps, riderId: string, offerId: string): Promise<{order_id:string; rider_id:string; delivery_id:string}>`
- Route `POST /api/riders/:id/offers/:offerId/accept` → 200 with that object.

- [ ] **Step 1: Write the failing tests**

```ts
it("assigns the order and creates a delivery", async () => { /* 200; order.rider_id set; delivery assigned */ });
it("rejects an offer for another rider", async () => { /* 404 */ });
it("rejects an expired offer even if still pending", async () => {
  await db.query("UPDATE offers SET expires_at = now() - interval '1 second' WHERE id=$1", [offer.id]);
  const res = await accept(rider, offer);
  expect(res.statusCode).toBe(409);
  expect(res.json().error.code).toBe("OFFER_EXPIRED");
});
it("rejects when the rider is at capacity", async () => { /* capacity 1 + one active delivery → 409 RIDER_AT_CAPACITY */ });
it("rejects a second accept of the same offer", async () => { /* first 200, second 409 OFFER_ALREADY_HANDLED */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- accept` → FAIL.

- [ ] **Step 3: Implement** exactly the transaction from spec section 10: `FOR UPDATE` the offer, verify rider and status and `expires_at > now()`, `FOR UPDATE` the rider row, count active deliveries, `FOR UPDATE` the order and verify READY/paid/unassigned, guarded `UPDATE offers ... WHERE status='pending'` (rowCount must be 1), insert the delivery, set `orders.rider_id`. On capacity or expiry, mark the offer `expired` in the same transaction (or a new one) and return the right code. After commit, remove the timeout job and publish `offer_accepted` + `rider_assigned`.

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: atomic offer acceptance with capacity and expiry checks"`.

---

### Task 14: Offer timeout and late accept

**Files:**
- Create: `src/modules/dispatch/timeoutService.ts`
- Modify: `src/modules/dispatch/worker.ts`
- Test: `tests/dispatch/timeout.test.ts`

**Interfaces:**
- Produces: `handleOfferTimeout(deps, offerId): Promise<"expired" | "noop">`; re-enqueues dispatch when the order is still READY and unassigned.
- Produces: `createOfferTimeoutWorker(deps): Worker` for the `offer-timeout` queue.

- [ ] **Step 1: Write the failing tests**

```ts
it("expires a pending offer and re-dispatches", async () => {
  expect(await handleOfferTimeout(deps, offer.id)).toBe("expired");
  expect(await offerStatus(offer.id)).toBe("expired");
  // job enqueued for the order
});
it("does nothing for an accepted offer", async () => { /* accept first → noop; order keeps its rider */ });
it("late accept loses after expiry", async () => {
  await db.query("UPDATE offers SET expires_at = now() - interval '1 ms' WHERE id=$1", [offer.id]);
  const res = await accept(rider, offer);          // timeout job intentionally not run
  expect(res.statusCode).toBe(409);
});
```

- [ ] **Step 2: Run to see them fail** - `npm test -- timeout` → FAIL.

- [ ] **Step 3: Implement** the guarded `UPDATE offers SET status='expired' WHERE id=$1 AND status='pending'`; if `rowCount === 1`, publish `offer_expired` and re-enqueue dispatch for the order (if READY, unassigned). Worker consumes the `offer-timeout` queue.

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: 30s offer timeout with safe re-dispatch"`.

---

### Task 15: Dispatch race tests (G1)

**Files:**
- Test: `tests/dispatch/races.test.ts`
- Create: `tests/helpers/stores.ts` (real Postgres + Redis setup, `FLUSHDB` on database 1)

**Interfaces:** Consumes Tasks 12-14. No production code changes expected; if a race fails, fix the owning service.

- [ ] **Step 1: Write the race tests**

```ts
it("only one of ten parallel accepts wins", async () => {
  const results = await Promise.allSettled(Array.from({length: 10}, () => acceptOffer(deps, rider.id, offer.id)));
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(await countDeliveries(order.id)).toBe(1);
});
it("parallel dispatch creates exactly one pending offer", async () => {
  await Promise.allSettled([dispatchOrder(deps, order.id), dispatchOrder(deps, order.id), dispatchOrder(deps, order.id)]);
  expect(await pendingOffers(order.id)).toHaveLength(1);
});
it("capacity 1: two parallel accepts from one rider yield one delivery", async () => {
  await db.query("UPDATE riders SET capacity=1 WHERE id=$1", [rider.id]);
  // two orders, two pending offers to the same rider
  const results = await Promise.allSettled([acceptOffer(deps, rider.id, o1), acceptOffer(deps, rider.id, o2)]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(await activeDeliveries(rider.id)).toBe(1);
});
```

- [ ] **Step 2: Run them** - `docker compose up -d && npm test -- races`. Expected: PASS. Any failure is a real bug in the accept/dispatch transaction - fix it there, never by weakening the test.
- [ ] **Step 3: Commit** - `git commit -m "test: dispatch race integration tests"`.

---

### Task 16: SSE tracking gateway

**Files:**
- Create: `src/modules/tracking/sse.ts`, `src/modules/tracking/pubsub.ts`
- Modify: `src/modules/orders/routes.ts`, `src/app.ts`
- Test: `tests/tracking/sse.test.ts`

**Interfaces:**
- Produces: `publishOrderEvent(redis, orderId, event: {type: string; data: unknown}): Promise<void>` on channel `order:<id>`; `publishRiderEvent` on `rider:<id>`.
- Produces: `formatSse(event: {type; data}): string` → `event: <type>\ndata: <json>\n\n`.
- Route `GET /api/orders/:id/track` (SSE; token from `Authorization` or `?token=`).

- [ ] **Step 1: Write the failing tests**

```ts
it("formats an sse frame", () => {
  expect(formatSse({ type: "status", data: { status: "READY" } }))
    .toBe('event: status\ndata: {"status":"READY"}\n\n');
});
it("streams a snapshot and then published events", async () => {
  const app = await buildApp(config); await app.listen({ port: 0, host: "127.0.0.1" });
  const url = `${app.listeningOrigin}/api/orders/${order.id}/track`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${customerToken}` } });
  const reader = res.body!.getReader();
  const first = await readFrame(reader);          // snapshot
  expect(first.type).toBe("snapshot");
  await publishOrderEvent(redis, order.id, { type: "status", data: { status: "READY" } });
  const second = await readFrame(reader);
  expect(second.type).toBe("status");
  await reader.cancel(); await app.close();
});
it("rejects a customer who does not own the order", async () => { /* 403 */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- sse` → FAIL.

- [ ] **Step 3: Implement**

Set `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`; disable compression for this route. Write the snapshot (`status`, rider summary, current ETA) immediately. Subscribe with a dedicated Redis subscriber connection to `order:<id>`; forward parsed messages as SSE frames. Heartbeat `event: ping` every 15 s. On `request.raw` close: unsubscribe, clear the interval, end the reply. Never buffer unbounded - write directly to `reply.raw` with backpressure check (`write()` false → wait for `drain`).

- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: sse order tracking gateway with redis pubsub"`.

---

### Task 17: ETA computation and live updates

**Files:**
- Create: `src/modules/tracking/eta.ts`
- Modify: `src/modules/riders/locationService.ts` (publish after ping), `src/modules/tracking/sse.ts` (include eta)
- Test: `tests/tracking/eta.test.ts`

**Interfaces:**
- Produces: `haversineMeters(a: LatLng, b: LatLng): number`
- Produces: `estimateEtaSeconds(input: {order: OrderRow; rider: LatLng | null; restaurant: LatLng; customer: LatLng; now: Date; batchStops?: number}): number | null` - null when no rider location exists.
- Constants: `AVG_SPEED_KMH = 18`, `PREP_BUFFER_SEC = 240`, `HANDOFF_BUFFER_SEC = 120`, `BATCH_STOP_PENALTY_SEC = 180`.

- [ ] **Step 1: Write the failing tests**

```ts
it("computes distance with haversine", () => {
  expect(haversineMeters({lat:12.97,lng:77.59},{lat:12.98,lng:77.59})).toBeCloseTo(1112, 0);
});
it("uses prep buffer before pickup", () => {
  // rider 1 km from restaurant: 1000 / 5 m/s = 200s + 240 = 440
  expect(estimateEtaSeconds({ ...readyOrder, rider: {lat:12.9701,lng:77.59}, now })).toBe(440);
});
it("uses handoff buffer after pickup and adds batch penalty", () => {
  // 1 km to customer after pickup: 200 + 120 = 320; with 1 batch stop: 500
});
it("returns null with no rider location", () => { /* ... */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- eta` → FAIL.
- [ ] **Step 3: Implement** - pure functions; `AVG_SPEED_KMH/3.6` m/s; round to whole seconds. After a ping, find the rider's active orders (`deliveries JOIN orders`), compute ETA, publish `rider_location` and `eta` events to each order channel (throttle to at most once per 5 s per order).
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: eta model and live tracking updates on rider ping"`.

---

### Task 18: Webhook signature verification

**Files:**
- Create: `src/modules/payments/signature.ts`, `src/modules/payments/routes.ts`
- Modify: `src/app.ts` (scoped raw-body parser for the webhook route)
- Test: `tests/payments/signature.test.ts`

**Interfaces:**
- Produces: `verifySignature(input: {secret: string; header: string | undefined; rawBody: Buffer; nowSec: number; toleranceSec?: number}): {ok: true; timestamp: number} | {ok: false; code: "INVALID_SIGNATURE" | "STALE_TIMESTAMP"}` using `createHmac("sha256", secret).update(`${t}.`).update(rawBody).digest("hex")` and `timingSafeEqual`.

- [ ] **Step 1: Write the failing tests**

```ts
const body = Buffer.from(JSON.stringify({ id: "evt_1", type: "payment.succeeded", data: { order_id: "o1", amount: 100 } }));
const header = sign("whsec_test", 1700000000, body);   // helper in the test
it("accepts a valid signature", () => expect(verifySignature({ secret: "whsec_test", header, rawBody: body, nowSec: 1700000005 }).ok).toBe(true));
it("rejects a forged signature", () => { /* flip one hex char → INVALID_SIGNATURE */ });
it("rejects a stale timestamp", () => expect(verifySignature({ ..., nowSec: 1700000400 })).toMatchObject({ ok: false, code: "STALE_TIMESTAMP" }));
it("rejects a malformed header", () => { /* "v1=abc" → INVALID_SIGNATURE */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- signature` → FAIL.
- [ ] **Step 3: Implement** - parse `t=...,v1=...`, hex validation, HMAC over `<t>.<raw bytes>`, constant-time compare, 300 s tolerance. Route-scoped content type parser: inside a Fastify plugin register `addContentTypeParser("application/json", {parseAs:"buffer"}, (_req, body, done) => done(null, body))`, then the webhook route parses `JSON.parse(rawBody.toString())` only after verification.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: hmac webhook signature verification with replay window"`.

---

### Task 19: Idempotent payment processing and gating

**Files:**
- Create: `src/modules/payments/service.ts`
- Modify: `src/modules/payments/routes.ts`, `src/modules/orders/stateMachine.ts` (ACCEPTED gate), `src/modules/dispatch/dispatchService.ts` (paid gate)
- Test: `tests/payments/process.test.ts`

**Interfaces:**
- Produces: `processWebhook(deps, rawBody: Buffer, signatureHeader: string | undefined): Promise<{status:number; body:{received?:true; duplicate?:true; ignored?:true}}>`
- Produces: `amountMatches(order: {total_cents:number}, amount: number): boolean` - true if amount equals `total_cents`, or equals `total_cents/100`, or `Math.round(amount*100) === total_cents`.

- [ ] **Step 1: Write the failing tests**

```ts
it("marks the order paid once", async () => {
  const res = await postSigned(webhookFor(order, "evt_1"));
  expect(res.statusCode).toBe(200);
  expect((await getOrderRow(order.id)).payment_status).toBe("paid");
  expect(await countPayments(order.id)).toBe(1);
});
it("is idempotent on replay", async () => {
  await postSigned(webhookFor(order, "evt_1"));
  const res = await postSigned(webhookFor(order, "evt_1"));
  expect(res.json()).toEqual({ received: true, duplicate: true });
  expect(await countPayments(order.id)).toBe(1);
});
it("rejects a forged webhook", async () => {
  const res = await postSigned(webhookFor(order, "evt_2"), { tamper: true });
  expect(res.statusCode).toBe(400);
  expect(res.json().error.code).toBe("INVALID_SIGNATURE");
  expect((await getOrderRow(order.id)).payment_status).toBe("pending");
});
it("rejects a replayed stale timestamp", async () => { /* signed 10 min ago → 400 STALE_TIMESTAMP */ });
it("blocks acceptance until paid", async () => {
  const res = await setStatus(order.id, "ACCEPTED", restaurantToken);
  expect(res.statusCode).toBe(402);
  expect(res.json().error.code).toBe("PAYMENT_REQUIRED");
});
it("blocks dispatch until paid", async () => { /* READY unpaid → dispatchOrder returns skipped */ });
it("parallel replays have a single effect", async () => {
  await Promise.all([postSigned(evt), postSigned(evt), postSigned(evt)]);
  expect(await countPayments(order.id)).toBe(1);
});
```

- [ ] **Step 2: Run to see them fail** - `npm test -- process` → FAIL.
- [ ] **Step 3: Implement** the flow from spec section 12: verify → parse → handle only `payment.succeeded` → transaction `INSERT webhook_events ... ON CONFLICT DO NOTHING`; if not inserted return duplicate; check order exists; check `amountMatches` else 400 `CONFLICT`; insert payment with `status='paid'`; set `payment_status='paid'`; after commit publish `order_paid`. Wire the 402 gate into `ACCEPTED` and the paid check into dispatch.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: idempotent signed payment webhook and payment gating"`.

---

### Task 20: Grounded AI support

**Files:**
- Create: `src/modules/support/tools.ts`, `src/modules/support/service.ts`, `src/modules/support/routes.ts`
- Modify: `src/app.ts`
- Test: `tests/support/ask.test.ts`

**Interfaces:**
- Produces: `type ToolName = "getOrderStatus" | "getRiderLocation" | "getEta" | "getDelayReason"`
- Produces: `answerSupportQuestion(deps, actor: {userId; role}, input: {question: string; order_id?: string}): Promise<{answer:string; order_id:string | null; tools_used:ToolName[]; grounded:true}>`
- Route `POST /api/support/ask` (authenticated).

- [ ] **Step 1: Write the failing tests**

```ts
it("answers where-is-my-order from the database", async () => {
  const res = await ask("where is my order?", order.id);
  expect(res.json().answer).toContain("READY");
  expect(res.json().tools_used).toContain("getOrderStatus");
});
it("answers why-is-it-late with a delay reason", async () => {
  // READY order with no rider for 10 minutes
  expect(res.json().answer.toLowerCase()).toContain("rider");
  expect(res.json().tools_used).toContain("getDelayReason");
});
it("never invents a status when there is no order", async () => {
  const res = await ask("where is my order?");     // user has no orders
  expect(res.json().order_id).toBeNull();
  expect(res.json().answer).not.toMatch(/PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED/);
  expect(res.json().answer.toLowerCase()).toContain("don't have");
});
it("refuses another customer's order", async () => { /* 403 */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- ask` → FAIL.
- [ ] **Step 3: Implement** - resolve order (given id with object-level auth, else latest active order for the customer); intent keywords; run only the tools the intent needs; template the answer from tool output (status, rider presence, last ping age, ETA, delay reason). If `LLM_API_KEY`/`LLM_PROVIDER` is set, rephrase with the tool output in the prompt, but keep the template as the fallback and never let the model change a status; tests run with no key.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: grounded ai support endpoint with tool calls"`.

---

### Task 21: Delay classification for ops

**Files:**
- Create: `src/modules/support/delayClassifier.ts`, `src/modules/admin/routes.ts`
- Modify: `src/app.ts`
- Test: `tests/support/delay.test.ts`

**Interfaces:**
- Produces: `classifyDelay(input: {order: OrderRow; events: OrderEvent[]; riderLastSeen?: Date; now: Date}): {reason: "PAYMENT_PENDING"|"NO_RIDER_AVAILABLE"|"RESTAURANT_PREP_SLOW"|"RIDER_DELAYED"|"TRAFFIC"|"UNKNOWN"; confidence: number; evidence: string[]}`
- Route `POST /api/ops/classify-delay` body `{order_id}` (admin only).

- [ ] **Step 1: Write the failing table-driven tests** - one fixture per reason: unpaid after 5 min → PAYMENT_PENDING; READY > 8 min with no accepted offer → NO_RIDER_AVAILABLE; ACCEPTED→READY > 25 min → RESTAURANT_PREP_SLOW; picked up with silent rider → RIDER_DELAYED; healthy order → UNKNOWN with confidence 0.
- [ ] **Step 2: Run to see them fail** - `npm test -- delay` → FAIL.
- [ ] **Step 3: Implement** - pure function, rules in priority order, `evidence` strings like `"READY for 9m12s with 0 accepted offers"`.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: deterministic delay reason classification for ops"`.

---

### Task 22: Rate limiting (bonus 1)

**Files:**
- Modify: `src/app.ts`, `src/modules/riders/routes.ts`, `src/modules/payments/routes.ts`
- Test: `tests/rateLimit.test.ts`

**Interfaces:**
- Global limit `config.rateLimitGlobalMax` per window per IP; location route `max: 10` per second keyed by rider id; webhook route `config: {rateLimit: false}`.
- 429 body uses the standard error format with code `RATE_LIMITED`.

- [ ] **Step 1: Write the failing tests** - app built with `rateLimitGlobalMax: 3`: 3 requests 200, the 4th is 429 with `error.code === "RATE_LIMITED"`; the webhook route is never limited even after 10 posts.
- [ ] **Step 2: Run to see it fail** - `npm test -- rateLimit` → FAIL.
- [ ] **Step 3: Implement** - register `@fastify/rate-limit` with `errorResponseBuilder` returning the standard format; per-route overrides; skip `EVAL_MODE` actor creation? No - keep it limited by IP but with a generous global default (1000/min) so the grader is unaffected. Document env knobs.
- [ ] **Step 4: Run test and commit** - PASS; `git commit -m "feat: configurable rate limiting"`.

---

### Task 23: Batched orders (bonus 2)

**Files:**
- Modify: `src/modules/dispatch/dispatchService.ts`, `src/modules/riders/acceptService.ts`, `src/modules/tracking/eta.ts`
- Test: `tests/dispatch/batching.test.ts`

**Interfaces:**
- Produces: `findBatchCandidate(deps, order, candidates): RiderId | null` - a rider with an active delivery, free capacity, and a restaurant within 1.5 km of the rider's current route stop / delivery coordinates.
- Deliveries gain `batch_group_id`; ETA adds `BATCH_STOP_PENALTY_SEC` per extra stop.

- [ ] **Step 1: Write the failing tests**

```ts
it("offers a second order to a rider already carrying one when it fits the route", async () => {
  // rider capacity 2, one active delivery near the new restaurant
  await dispatchOrder(deps, secondReadyOrder.id);
  expect((await pendingOffers(secondReadyOrder.id))[0].rider_id).toBe(busyRider.id);
  expect((await pendingOffers(secondReadyOrder.id))).toHaveLength(1);
});
it("does not batch beyond capacity", async () => { /* 2 active → next rider or no_rider */ });
it("does not batch a far-away order", async () => { /* > 2 km detour → not offered to that rider */ });
it("eta includes the batch penalty", () => { /* +180s per extra stop */ });
```

- [ ] **Step 2: Run to see them fail** - `npm test -- batching` → FAIL.
- [ ] **Step 3: Implement** - in dispatch, before the nearest-free-rider loop, try batch candidates among riders with active deliveries; set `batch_group_id = existing batch_group_id ?? new uuid` on both deliveries; keep all existing invariants (capacity check still at accept).
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: batch a second order onto an existing rider route"`.

---

### Task 24: Surge-aware assignment (bonus 3)

**Files:**
- Create: `src/modules/dispatch/surge.ts`
- Modify: `src/modules/dispatch/dispatchService.ts`, `src/modules/orders/serializer.ts`
- Test: `tests/dispatch/surge.test.ts`

**Interfaces:**
- Produces: `computeSurge(deps, cell: {lat;lng}, now: Date): Promise<number>` - ratio of orders created in the last 5 min to online riders in the geohash cell, clamped to `[1, 2.5]`, cached in Redis for 30 s.
- Produces: `rankCandidate(distanceMeters: number, surge: number): number` = `distanceMeters / surge` (lower is better).
- Order JSON gains `surge: number`.

- [ ] **Step 1: Write the failing tests** - with injected Redis counters: 10 orders / 2 riders → surge 2.5; 1 order / 5 riders → 1; candidates sorted by `distance/surge`; the same seed gives the same order (deterministic).
- [ ] **Step 2: Run to see them fail** - `npm test -- surge` → FAIL.
- [ ] **Step 3: Implement** - geohash (precision 6) cell key, `INCR` on order creation and rider ping presence, 5-minute expiry window via sorted sets, clamp, cache; use `rankCandidate` when sorting dispatch candidates; expose the current surge in order serialization.
- [ ] **Step 4: Run tests and commit** - PASS; `git commit -m "feat: surge-aware rider ranking"`.

---

### Task 25: Simulator (G2)

**Files:**
- Create: `scripts/simulate.ts`
- Test: `tests/simulate/smoke.test.ts`

**Interfaces:**
- CLI: `npx tsx scripts/simulate.ts --base-url http://localhost:3000 --orders 200 --riders 100 --duration 120`; defaults match the brief; `--orders 20 --riders 5 --duration 10` for CI.
- Asserts at the end: every order reaches an assigned rider or is still READY with an offer, **zero orders with more than one accepted delivery**, **zero riders over capacity**; prints dispatch p50/p95 and success rate. Exit code 1 on any violation.

- [ ] **Step 1: Write the failing smoke test** - starts the app on an ephemeral port with `EVAL_MODE=true`, runs the simulator with small counts, expects exit code 0 and output containing `double_assignments: 0`.
- [ ] **Step 2: Run it to see it fail** - `npm test -- smoke` → FAIL (script missing).
- [ ] **Step 3: Implement** - create actors via the eval hook; create orders; move a subset to READY; riders random-walk around `near` and post location every 5 s; poll `GET /api/riders/:id/offers` per rider and accept random offers with a small delay; tally results from the API and DB checks; print a JSON summary line.
- [ ] **Step 4: Run the smoke test, then the full 200/100 run locally** - `npm test -- smoke` → PASS; `npx tsx scripts/simulate.ts` → `double_assignments: 0`, `capacity_violations: 0`.
- [ ] **Step 5: Commit** - `git commit -m "feat: dispatch simulator for 200 orders and 100 moving riders"`.

---

### Task 26: Deployment, docs and final smoke

**Files:**
- Create: `Dockerfile`, `.dockerignore`, `README.md`, `ARCHITECTURE.md`, `scripts/smoke.ts`, `AI_USAGE.md`
- Modify: `.env.example`

**Interfaces:**
- `Dockerfile`: multi-stage `node:24-alpine` - install, build, prune dev deps, run `node dist/server.js`; expose 3000; `CMD` starts the API and worker (one process, worker started in `server.ts`).
- `scripts/smoke.ts --base-url <url>`: checks `/healthz`, `/docs/json`, eval actors, order create → pay webhook → accept → READY → offer → accept → track snapshot → support ask; prints PASS/FAIL per check and exits non-zero on failure.

- [ ] **Step 1: Write the Dockerfile and build locally** - `docker build -t tomato-live .` → success; `docker run --env-file .env -p 3000:3000 tomato-live` → `/healthz` 200.
- [ ] **Step 2: Write README.md** - setup (docker compose, migrate, seed, dev), `.env.example` table, **test logins** (the four seeded accounts), feature status table (M1-M7, G1, G2, bonuses each ✅/partial), AI usage log summary, how to run tests, API summary, SSE event catalog, Railway deploy notes (3 services, `EVAL_MODE=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`).
- [ ] **Step 3: Write ARCHITECTURE.md** - the diagram from the spec, data model, dispatch invariants I1-I5, why SSE, why Postgres + Redis, trade-offs (straight-line ETA, at-least-once queue, capacity at accept), scaling notes for location writes.
- [ ] **Step 4: Write AI_USAGE.md** - which tools were used, for what, and what was reviewed by hand (required by the brief's README checklist).
- [ ] **Step 5: Create the Railway project** - `railway init`, add Postgres and Redis, set env vars (`DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET`, `EVAL_MODE=true`, `PUBLIC_BASE_URL`), deploy with `railway up`, generate a public domain. Verify 3 services on the Free plan.
- [ ] **Step 6: Run the smoke script against the live URL** - `npx tsx scripts/smoke.ts --base-url https://<app>.railway.app` → all PASS in an incognito-equivalent client.
- [ ] **Step 7: Final repo hygiene and commit** - `git grep -iE "secret|password|token"` review, confirm `.env` untracked, then `git add -A && git commit -m "docs: readme, architecture, deployment and smoke checks"`.

---

## Self-review notes

- Every spec section maps to a task: contract (Tasks 5-19), state machine (7), location (9-10), dispatch (12-15), tracking/ETA (16-17), payments (18-19), AI support (20-21), bonuses (22-24), G1/G2 (15, 25), engineering/deployment (1-3, 26).
- Types used later are defined earlier: `Config` (1), `OrderJson` (6), `OrderStatus` (7), `ToolName` (20).
- Review Focus items are pinned to tests: race accepts (15), webhook replay (19), silent rider (10 + 12), late accept (14), SSE reconnect/cleanup (16).
