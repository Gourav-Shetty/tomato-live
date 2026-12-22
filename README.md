# Tomato Live

Order-dispatch and live-tracking backend for a food-delivery marketplace: a
Fastify API plus an async dispatch worker, Redis GEO rider tracking, SSE live
tracking with ETA, signed payment webhooks and grounded AI support, backed by
Postgres and Redis.

This is the India AI Open - Round 2 - Software Engineer (Backend) submission.
The design document is [`docs/superpowers/specs/2026-12-21-tomato-live-design.md`](docs/superpowers/specs/2026-12-21-tomato-live-design.md)
and the reasoning behind the big choices is in [`ARCHITECTURE.md`](ARCHITECTURE.md).
Deployment (Railway) is in [`DEPLOYMENT.md`](DEPLOYMENT.md), and the AI usage
log the brief asks for is in [`AI_USAGE.md`](AI_USAGE.md).

## Stack

Node 24, TypeScript (strict), Fastify 5, Postgres 16, Redis 7, BullMQ,
`@fastify/jwt`, `@fastify/swagger` (OpenAPI at `/docs`), `@fastify/rate-limit`,
`pg`, `ioredis`, `zod`, `vitest`.

One deployable: `src/server.ts` starts the API and the dispatch/timeout workers
in the same process, so a single container is the whole application.

## Quick start (local)

Prerequisites: Node 24+ and Docker (for Postgres and Redis).

```powershell
# 1. Postgres + Redis
docker compose up -d postgres redis

# 2. Dependencies and configuration
npm install
Copy-Item .env.example .env      # bash: cp .env.example .env

# 3. Schema and demo data
npm run migrate
npm run seed

# 4. Run it
npm run dev                      # tsx watch, http://localhost:3000
# or a production build:
npm run build; npm start
```

Check it is up:

```powershell
curl.exe http://localhost:3000/healthz     # {"status":"ok"}
```

Interactive API docs: <http://localhost:3000/docs> (OpenAPI JSON at
`/docs/json`).

## Configuration

Every value is optional in development; the defaults match
[`.env.example`](.env.example). `src/config.ts` validates them with zod at
startup.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port. |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/tomato` | Postgres (source of truth for orders, offers, deliveries, payments). |
| `TEST_DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/tomato_test` | Base URL for test databases (tests only; each suite gets its own database). |
| `REDIS_URL` | `redis://localhost:6379` | Redis (GEO index, presence, BullMQ, offer timeouts, SSE pub/sub). |
| `JWT_SECRET` | `dev-secret` | HS256 signing secret. **Set a real one in production:** with `NODE_ENV=production` the server refuses to start while the default is still in use. |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Payment webhook HMAC secret. The test secret is the brief's. |
| `EVAL_MODE` | `false` | Enables `POST /api/eval/actors`. Set `true` on graded deployments. |
| `OFFER_TIMEOUT_MS` | `30000` | How long a rider has to accept an offer. |
| `PRESENCE_TTL_SEC` | `60` | A rider with no ping for this long is offline. |
| `RATE_LIMIT_GLOBAL_MAX` | `1000` | Requests per window for the global limiter (see below). |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window for the global limiter. |

### Rate limiting

Three layers, all returning the contract error envelope with
`429 RATE_LIMITED`:

- **Global:** `RATE_LIMIT_GLOBAL_MAX` per `RATE_LIMIT_WINDOW_MS`, per route,
  keyed by the **authenticated user** (the JWT subject) when a token is
  present, and by client IP otherwise. The limiter runs at `preHandler` after
  authentication, so a fleet of riders behind one NAT - or the 100-rider
  simulator from one machine - does not share one bucket. Raise the two
  variables for heavier load; the defaults leave normal traffic untouched.
- **Rider location:** 10 per second per **authenticated rider** (the JWT
  subject, `POST /api/riders/:id/location`), independent of the global budget.
  Keying by the caller - not the `:id` in the path - means one rider cannot
  exhaust another rider's bucket.
- **Auth credentials:** 30 per minute per IP on `/api/auth/login` and
  `/api/auth/register`.

`POST /api/payments/webhook` is exempt on purpose: provider events are signed
and idempotent, and dropping one is worse than any abuse it could carry.

## Test logins

`npm run seed` creates four demo accounts (idempotent; safe to re-run):

| Role | Email | Password |
|---|---|---|
| admin | `admin@tomato.test` | `Admin123!` |
| customer | `customer@tomato.test` | `Customer123!` |
| restaurant | `restaurant@tomato.test` | `Restaurant123!` |
| rider | `rider@tomato.test` | `Rider123!` |

For scripted grading there is also `POST /api/eval/actors` (only with
`EVAL_MODE=true`), which returns ready-made riders, restaurants and customers
with tokens. Riders are created with a profile row but no Redis GEO entry or
presence key, so a grader must `POST /api/riders/:id/location` for each rider
(as the simulator does) before dispatch can offer that rider an order.

## API summary

All errors use `{"error":{"code","message","details"}}`. Money is integer
paise in the database and exposed as `total` (rupees, 2 dp), `total_cents` and
`currency: "INR"`.

| Method | Path | Who | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/register` | anyone | Customer self-registration. |
| `POST` | `/api/auth/login` | anyone | `{email,password}` → `{token,user}`. |
| `GET` | `/api/auth/me` | any role | Current user from the JWT. |
| `POST` | `/api/orders` | customer | Place an order (optional `Idempotency-Key`). |
| `GET` | `/api/orders/:id` | order participants, admin | Order JSON. |
| `POST` | `/api/orders/:id/status` | per transition | `{status}` - the state machine and role rules decide. |
| `GET` | `/api/orders/:id/track` | order participants, admin | SSE stream (also accepts `?token=`). |
| `POST` | `/api/riders/:id/location` | that rider, admin | `{lat,lng}` ping (aliases `latitude`/`longitude`). |
| `GET` | `/api/riders/:id/offers` | that rider, admin | Exactly `{"offers":[{"offer_id","order_id"}]}`. |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | that rider, admin | Atomic accept. |
| `POST` | `/api/payments/webhook` | signed provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. |
| `POST` | `/api/support/ask` | any role (per-order authz) | `{question, order_id?}` → grounded answer. |
| `POST` | `/api/ops/classify-delay` | admin | Delay reason classification with evidence. |
| `POST` | `/api/eval/actors` | anyone (EVAL_MODE only) | Create actors with tokens. |
| `GET` | `/healthz` | anyone | Liveness for the platform healthcheck. |
| `GET` | `/docs` | anyone | Swagger UI; `/docs/json` is the OpenAPI document. |

### Order lifecycle

```
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
   |          |          |
   +----------+----------+--> CANCELLED (per the rules in src/modules/orders/stateMachine.ts)
```

`PLACED -> ACCEPTED` requires a successful payment (`402 PAYMENT_REQUIRED`
otherwise). Re-posting the current status is a 200 no-op.

## Live tracking (SSE)

`GET /api/orders/:id/track` opens a `text/event-stream` (auth header or
`?token=`, since `EventSource` cannot set headers) and sends one frame per
event:

| Event | Data |
|---|---|
| `snapshot` | `{order_id, status, rider, eta_seconds}` - first frame on connect; `rider` is `{id,name,online,lat,lng,at}` or `null`. |
| `status` | `{order_id, status, at}` on every committed transition. |
| `rider_location` | `{rider_id, lat, lng, at}` when the assigned rider pings. |
| `eta` | `{order_id, eta_seconds, at}` recomputed on pings and status changes. |
| `ping` | `{}` keep-alive every 15 s. |

Dispatch/payment events (`offer_created`, `offer_accepted`, `rider_assigned`,
`order_paid`) travel on the same per-order channel and are forwarded too.
Slow consumers are bounded: each stream keeps at most 16 queued frames,
coalescing repeated `status`/`eta`/`rider_location` frames instead of growing
memory.

## Dispatch in one paragraph

When an order is paid and `READY`, the HTTP handler only enqueues a BullMQ job.
The worker locks the order row, picks the nearest online rider with free
capacity (Redis GEO, presence TTL, surge-aware ranking, batching onto a
rider's existing route when it fits), inserts one pending offer with a 30 s
expiry, and schedules the timeout job. Accept is one Postgres transaction whose
invariants (I1-I5) make double assignment impossible: the partial unique index
`one_pending_offer_per_order`, rider row locks, the guarded offer update, the
in-transaction `expires_at` check and the re-check of `orders.rider_id`.
`ARCHITECTURE.md` has the details.

## Feature status

| Requirement | Status | Where |
|---|---|---|
| M1 Auth and roles | ✅ JWT HS256, 4 roles, scrypt passwords, error envelope, schema validation | `src/auth/`, `src/modules/auth/` |
| M2 Order state machine | ✅ legal transitions only, role rules, paid gate, idempotent creation | `src/modules/orders/` |
| M3 Rider locations | ✅ Redis GEO + 60 s presence TTL + offline sweeper | `src/modules/riders/` |
| M4 Dispatch | ✅ BullMQ worker, nearest rider, 30 s offers, timeout, retry, DB invariants | `src/modules/dispatch/` |
| M5 Live tracking | ✅ SSE snapshot/status/location/ETA, 15 s keep-alive, bounded queues | `src/modules/tracking/` |
| M6 Payments | ✅ signed webhook, 5 min replay window, idempotent effect | `src/modules/payments/` |
| M7 AI support | ✅ grounded deterministic tools, optional LLM rephrase, ops delay classifier | `src/modules/support/` |
| G1 Race tests | ✅ parallel accepts, parallel dispatch, capacity, late accept, webhook replay | `tests/dispatch/races.test.ts`, `tests/payments/` |
| G2 Simulator | ✅ 200 orders / 100 moving riders with invariant checks | `scripts/simulate.ts` |
| Bonus: rate limiting | ✅ global + per-rider + auth limits, webhook exempt | `src/app.ts`, `src/modules/riders/routes.ts` |
| Bonus: batching | ✅ second order onto an existing rider route, ETA stop penalty | `src/modules/dispatch/`, `src/modules/tracking/` |
| Bonus: surge-aware assignment | ✅ demand/supply per geohash cell ranks candidates | `src/modules/dispatch/surge.ts` |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API + workers with reload. |
| `npm run build` / `npm start` | Compile to `dist/` / run `dist/server.js`. |
| `npm run migrate` | Apply pending SQL migrations. |
| `npm run seed` | Upsert the four demo logins. |
| `npm test` | Full vitest suite (needs Postgres + Redis). |
| `npx tsx scripts/simulate.ts --base-url http://localhost:3000 --orders 200 --riders 100 --duration 120` | G2: drives a running server, prints `SIMULATION_SUMMARY` JSON, exits 1 on a violated invariant. |
| `npx tsx scripts/smoke.ts --base-url http://localhost:3000` | End-to-end contract smoke check; PASS/FAIL per check, exits 1 on failure. |

### Running the tests

Postgres and Redis must be reachable at `localhost:5432` / `localhost:6379`
(docker compose). The suites create their own databases from
`TEST_DATABASE_URL` and use Redis database 1 only, so they never touch the
development data. Files run one at a time because the integration suites share
that Redis database.

```powershell
docker compose up -d postgres redis
npm test
```

## Docker

```powershell
docker build -t tomato-live .
# The containers reach Postgres/Redis on the compose network; the API is on 3000.
docker run --rm --network tomato-live_default -p 3000:3000 `
  -e DATABASE_URL=postgres://postgres:postgres@postgres:5432/tomato `
  -e REDIS_URL=redis://redis:6379 `
  -e JWT_SECRET=local-docker-secret `
  -e EVAL_MODE=true tomato-live
```

Or, for just the liveness check the brief describes,
`docker run --env-file .env -e JWT_SECRET=local-docker-secret -p 3000:3000 tomato-live`
(the app answers `/healthz` even while Postgres/Redis are unreachable). The
image runs with `NODE_ENV=production`, so it refuses to start with the
`dev-secret` default: pass a real `JWT_SECRET`.

The image is a multi-stage `node:24-alpine` build: compile with dev
dependencies, then a runtime image with production dependencies only and
`node dist/server.js` as the command. Migrations are a separate step (run
`npm run migrate` against the database), not something the container does at
startup.

## Deployment

Railway Free plan: three services (app, Postgres, Redis), `EVAL_MODE=true`,
`WEBHOOK_SECRET=whsec_aiopen_r2_test`, healthcheck `/healthz`. The exact steps,
including the ones still to run, are in [`DEPLOYMENT.md`](DEPLOYMENT.md).

## AI usage

A summary is in the README checklist spirit here; the full log is
[`AI_USAGE.md`](AI_USAGE.md). The runtime "AI support" answers are grounded in
deterministic tool output - an optional LLM may only rephrase, guarded against
changed facts and numbers - so the product never depends on an external model.

## Project layout

```
src/
  server.ts            bootstraps the API and the workers
  app.ts               Fastify app factory (plugins, routes, rate limits)
  config.ts            env parsing (zod)
  db/                  pg pool + SQL migrations
  redis/               ioredis client
  auth/                JWT helpers, password hashing, role guards
  modules/
    auth/ orders/ riders/ dispatch/ tracking/ payments/ support/ eval/ admin/
scripts/               migrate, seed, simulator, smoke
tests/                 unit + integration + race suites
```
