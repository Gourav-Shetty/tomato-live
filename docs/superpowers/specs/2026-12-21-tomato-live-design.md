# Tomato Live - Design Document

- **Date:** 2026-12-21
- **Status:** Draft for approval (living document, updated as decisions land)
- **Project:** India AI Open - Round 2 - Software Engineer (Backend) - "Tomato Live: order dispatch and live tracking backend"
- **Rules context:** Solo, 5 days, submit by 2026-12-27 23:59 IST, public repo created after 2026-12-21, live link up until 2026-01-31, 50% project + 50% AI walkthrough.
- **Working directory:** `C:\Users\unusu\tomato-live`

---

## 1. What we are building

A backend for a food delivery marketplace that:

- accepts orders over an HTTP API,
- moves them through a strict lifecycle,
- ingests rider GPS pings every ~5 seconds,
- dispatches READY orders to the nearest available rider through an async queue worker (never inside the HTTP request),
- pushes rider location, status and ETA to the customer in real time over SSE,
- verifies signed payment webhooks idempotently,
- answers customer support questions from real order data through tool calls.

The API is what the grader tests. A frontend is optional and not part of this design.

## 2. Goals, non-goals, anti-goals

**Goals**

- Every mandatory requirement (M1-M7) works on the live link.
- The exact contract from the brief is implemented byte-for-byte where shapes are specified.
- Dispatch is provably safe under concurrency: zero double assignment, no rider over capacity.
- Good-to-haves G1 (race tests) and G2 (simulator) are delivered.
- All three bonus features: rate limiting, batched orders, surge-aware assignment.
- Every line is explainable in a 20-minute walkthrough.

**Non-goals**

- A polished customer/rider UI (a tiny optional tracking page may come later).
- Real payment provider integration; the webhook is a mock provider.
- Real road routing for ETA; straight-line distance with a speed model is enough.
- Multi-city / multi-region scaling; one city, one deployable, horizontally scalable by design.

**Anti-goals** (would count as failure even if the app runs)

- A double assignment under parallel dispatch.
- A rider carrying more than capacity.
- A forged or replayed webhook being accepted.
- An AI answer that states a status not present in the database.
- Tests that only pass when run one at a time.
- Repo containing secrets or code that cannot be explained.

## 3. Constraints

- **Fixed contract** (do not rename): endpoints, eval hooks, `GET /api/riders/:id/offers` shape, webhook signature format, `id`, `status`, `total` in order JSON.
- **Deployment:** Railway Free plan - exactly 3 services (app, Postgres, Redis). 1 vCPU / 0.5 GB per service. Services sleep after 5-10 min without outbound traffic; the always-running dispatch worker keeps the app awake.
- **Runtime facts on this machine:** Node v24.21.0, Python 3.11.9, Docker 29.10.2, git 2.54.0. No local `redis-cli` or `psql`; both run via Docker.
- **Webhook secret:** `whsec_aiopen_r2_test` set on the deployment so the grader can sign events.
- **Eval mode:** `POST /api/eval/actors` only enabled with an env flag (`EVAL_MODE=true`) on the deployment.
- **No secrets** in the repo or its history. `.env.example` only.
- **Repo** public, created after 21 Dec, commits across the 5 days.

## 4. Approaches considered and chosen

| Decision | Options | Chosen | Why |
|---|---|---|---|
| Language / framework | TypeScript + Fastify, Python + FastAPI, Go + chi | **TypeScript + Fastify** | One language for API, worker, SSE and simulator; native async I/O; strong JSON schema validation; OpenAPI plugin; the owner can defend it line by line. |
| Hosting | Railway, Vercel, VPS | **Railway Free** | Vercel functions are short-lived: streamed SSE counts against max duration and there is no always-on worker. Railway runs a container 24/7, with Postgres and Redis beside it, for $0 on the Free plan. |
| Realtime | SSE, WebSocket | **SSE** | Simpler contract option, proxy-safe, testable with curl, one-way events are all the customer needs. |
| State | Postgres + Redis, Postgres only (PostGIS), Redis primary | **Postgres + Redis** | Postgres is the source of truth for orders/offers/payments; Redis gives O(log n) GEO nearest-rider, presence TTLs, the BullMQ queue and offer-timeout keys. |
| Dispatch safety | DB constraints + row locks, Redis Lua, per-order queue | **DB constraints + row locks** | The invariant is enforced where the data lives (partial unique index + `SELECT ... FOR UPDATE`), which is easy to defend: a second accept cannot commit. Redis is only a contention optimization. |
| Late accept | Reject 409, accept until timeout job, accept and cancel next | **Reject 409 OFFER_EXPIRED** | Deterministic, no two-accept window, matches the 30 s rule exactly. |
| Payment gating | At ACCEPTED + dispatch, dispatch only, record only | **ACCEPTED + dispatch** | Matches "only accept the order after payment succeeds". |
| AI support | Deterministic tools (+ optional LLM), LLM tools, rules only | **Deterministic tools, optional LLM phrasing** | Always grounded in tool output, never depends on an external API key in tests, still reads naturally. |
| Bonus | all three, batching only, one only | **All three**: rate limiting, batching, surge | 8+ hours/day leaves room; each is demoable live. |

## 5. Architecture

```
                        ┌──────────────────────────────────────────┐
   customer / rider /   │                Fastify API               │
   restaurant / admin   │  auth · orders · riders · payments ·     │
        HTTP / SSE  ───▶│  support · eval · OpenAPI /docs          │
                        └───────┬───────────────┬──────────────────┘
                                │               │
                     enqueue on READY      read/write state
                                │               │
                        ┌───────▼──────┐  ┌─────▼──────────────────┐
                        │  BullMQ      │  │  PostgreSQL            │
                        │  (Redis)     │  │  users, orders, offers,│
                        │  dispatch    │  │  deliveries, payments, │
                        │  offer-timeout│ │  idempotency keys      │
                        └───────┬──────┘  └────────────────────────┘
                                │
                        ┌───────▼──────────────────────────────────┐
                        │  Dispatch worker (separate process)      │
                        │  nearest rider → offer 30 s → next       │
                        └───────┬──────────────────────────────────┘
                                │
                        ┌───────▼──────────────┐   ┌─────────────────┐
                        │  Redis GEO + presence│   │  Redis Pub/Sub  │
                        │  riders:geo, TTL 60s │   │  order events   │
                        └──────────────────────┘   └────────┬────────┘
                                                            │
                                                   SSE /track subscribers
```

One deployable image, multiple processes (`api`, `worker`) - on Railway Free the worker runs inside the same service process or as a second service if service slots allow. Modules are clearly separated regardless.

### Module layout

```
src/
  server.ts            Fastify bootstrap, plugins, error handler
  config.ts            env parsing (zod), defaults
  db/                  pg pool, migrations, repositories
  redis/               ioredis clients, geo helpers, pubsub
  auth/                jwt, password hashing, role guards
  modules/
    orders/            routes, service, state machine
    riders/            location ingestion, offers, presence
    dispatch/          queue, worker, assignment algorithm
    tracking/          SSE gateway, ETA
    payments/          webhook verification, processing
    support/           intent → tools → grounded answer, delay classifier
    eval/              actor factory (env-gated)
    admin/             ops endpoints
  errors.ts            AppError + consistent error format
  openapi.ts           schema registration for /docs
tests/                 unit, integration, race tests
scripts/simulate.ts    G2 simulator
docker-compose.yml     local Postgres + Redis
Dockerfile
```

## 6. Data model (PostgreSQL)

All ids are UUIDs. Money is stored in integer paise (`*_cents`), exposed as a decimal `total`.

**users** - `id`, `email` unique, `password_hash`, `role` enum(`customer`,`restaurant`,`rider`,`admin`), `name`, `created_at`

**restaurants** - `id`, `user_id` FK, `name`, `lat`, `lng`

**riders** - `id`, `user_id` FK, `capacity` int default 2, `status` enum(`offline`,`available`,`busy`), `last_seen_at`

**orders** - `id`, `customer_id`, `restaurant_id`, `status` enum(`PLACED`,`ACCEPTED`,`READY`,`PICKED_UP`,`DELIVERED`,`CANCELLED`), `payment_status` enum(`pending`,`paid`,`failed`,`refunded`), `total_cents`, `delivery_lat`, `delivery_lng`, `rider_id` nullable, `cancelled_reason`, `created_at`, `updated_at`, `version` int (optimistic check)

**order_items** - `id`, `order_id`, `name`, `qty`, `unit_price_cents`

**order_events** - `id`, `order_id`, `from_status`, `to_status`, `actor_id`, `created_at` (audit + legal-transition evidence)

**offers** - `id`, `order_id`, `rider_id`, `status` enum(`pending`,`accepted`,`expired`,`declined`,`cancelled`), `expires_at`, `created_at`

- `UNIQUE INDEX one_pending_offer_per_order ON offers(order_id) WHERE status = 'pending'` ← invariant I1
- index on `(rider_id, status)`

**deliveries** - `id`, `order_id` unique, `rider_id`, `status` enum(`assigned`,`picked_up`,`delivered`,`cancelled`), `assigned_at`, `picked_up_at`, `delivered_at`, `batch_group_id` nullable

- index on `(rider_id, status)` for the capacity count

**payments** - `id`, `order_id`, `provider_event_id` unique, `amount_cents`, `status`, `received_at`, `raw_payload` jsonb

**webhook_events** - `id`, `provider_event_id` unique, `signature_t`, `payload_hash`, `processed_at` (replay + idempotency)

**idempotency_keys** - `key`, `user_id`, `endpoint`, `request_hash`, `response_status`, `response_body` jsonb, `created_at`, unique(`user_id`, `key`, `endpoint`)

## 7. API contract

### Required by the brief (exact)

| Method | Path | Notes |
|---|---|---|
| POST | `/api/orders` | `Idempotency-Key` header. Returns order JSON (`id`, `status`, `total`, ...). |
| POST | `/api/orders/:id/status` | Body `{ "status": "..." }`. Enforces the state machine and role rules. |
| POST | `/api/riders/:id/location` | Body `{ "lat", "lng" }`. High frequency. |
| POST | `/api/riders/:id/offers/:offerId/accept` | Atomic accept. |
| GET | `/api/orders/:id` | Order JSON. |
| GET | `/api/orders/:id/track` | SSE stream. |
| GET | `/api/riders/:id/offers` | `{ "offers": [ { "offer_id", "order_id" } ] }` exactly. |
| POST | `/api/payments/webhook` | Signed, idempotent. |
| POST | `/api/eval/actors` | Env-gated; exact response shape. |
| GET | `/docs` | OpenAPI UI. |

### Added for completeness

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/login` | `{email,password}` → `{token, user:{id,role}}` |
| POST | `/api/auth/register` | Customer self-registration only |
| GET | `/api/auth/me` | Current user from JWT |
| GET | `/healthz` | Liveness for Railway |
| POST | `/api/support/ask` | `{question, order_id?}` → grounded answer |
| POST | `/api/ops/classify-delay` | Admin: delay reason classification |
| GET | `/api/admin/orders` | Admin ops list (optional) |

### Auth

- JWT HS256, `Authorization: Bearer <token>`, claims `sub`, `role`, `exp` (7 days).
- SSE also accepts `?token=` because `EventSource` cannot set headers.
- Eval actors are created with tokens directly, bypassing login.
- Test logins documented in README (seeded admin, customer, restaurant, rider).

### Consistent error format

```json
{ "error": { "code": "ILLEGAL_TRANSITION", "message": "READY cannot go to PLACED", "details": {} } }
```

Codes: `VALIDATION_ERROR`, `UNAUTHORIZED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `ILLEGAL_TRANSITION`, `OFFER_EXPIRED`, `OFFER_ALREADY_HANDLED`, `RIDER_AT_CAPACITY`, `PAYMENT_REQUIRED`, `INVALID_SIGNATURE`, `STALE_TIMESTAMP`, `DUPLICATE_EVENT`, `RATE_LIMITED`, `INTERNAL`.

A single Fastify `setErrorHandler` produces this for thrown `AppError`s, schema validation failures and unknown errors (500 without leaking internals).

### Validation

Fastify JSON schemas (Ajv) per route. Bodies are strict on required fields, lenient on aliases the grader may use (`lat`/`latitude`, `lng`/`longitude`) where the brief does not fix the shape. Unknown fields are ignored, not rejected, to survive grader payload variations.

## 8. Order state machine

Legal transitions:

```
PLACED    → ACCEPTED     (restaurant owner; requires payment_status = paid)
PLACED    → CANCELLED    (customer, restaurant, admin)
ACCEPTED  → READY        (restaurant owner)
ACCEPTED  → CANCELLED    (customer before READY, restaurant, admin)
READY     → PICKED_UP    (the assigned rider only)
READY     → CANCELLED    (admin only; or customer via admin policy - documented)
PICKED_UP → DELIVERED    (the assigned rider only)
```

- Any transition not in this table → `409 ILLEGAL_TRANSITION`.
- Setting the current status again → `200` no-op (idempotent), no event written.
- Every legal change writes `order_events` and publishes a tracking event.
- Cancellation after `PICKED_UP` is rejected for everyone except admin (documented).

**Order creation idempotency:** if the `Idempotency-Key` was seen for this user and endpoint with the same request hash, return the stored response verbatim (same status code and body). Same key, different body → `409 CONFLICT`. If the header is missing, the request is processed normally (documented tolerance so grader calls without it do not fail).

## 9. Rider location ingestion (M3)

`POST /api/riders/:id/location` (rider token for that rider, or admin):

```
GEOADD riders:geo <lng> <lat> <riderId>
SET riders:online:<riderId> 1 EX 60
ZADD riders:last_ping <unixMs> <riderId>
```

- One Redis pipeline per ping: O(log n) write, no Postgres write on the hot path.
- Presence key TTL 60 s is the source of truth for "online".
- A sweeper every 15 s removes ids from the GEO index whose presence key expired and updates `riders.status = offline` in Postgres (batched).
- Dispatch checks `EXISTS riders:online:<id>` for candidates, so a stale GEO entry can never be offered an order.
- Rate limit: ~2 pings/second per rider (bonus).

## 10. Dispatch (M4) - the core

Trigger: order becomes `READY` **and** paid. The HTTP handler only enqueues:

```
queue.add('dispatch', { orderId }, { jobId: `dispatch:${orderId}` })
```

The unique `jobId` makes duplicate enqueues a no-op.

### Worker algorithm

```
on dispatch(orderId):
  order = SELECT ... FOR UPDATE
  if order.status != READY or order.rider_id is set or order.payment_status != paid:
      return                       # stale job
  if EXISTS pending offer for order: return

  candidates = GEOSEARCH riders:geo FROMLONLAT order.restaurant
               BYRADIUS <RADIUS_KM> ASC COUNT 50
  for rider in candidates:
      skip if not EXISTS riders:online:<rider>
      skip if rider has a pending offer          # avoid offer spam
      skip if active deliveries(rider) >= capacity
      skip if already tried for this order       # offers history
      offer = INSERT offers(order, rider, expires_at = now + 30s)
      if unique violation (another offer won): return
      notify rider (pub/sub → SSE/WS channel)
      queue.add('offer-timeout', {offerId}, {delay: 30s, jobId: `offer-timeout:${offerId}`})
      return
  # nobody found: retry with backoff, order stays READY
  queue.add('dispatch', {orderId}, {delay: 5s, jobId: `dispatch-retry:${orderId}:<n>`})
```

### Accept transaction (the invariant)

```
BEGIN
  offer = SELECT * FROM offers WHERE id = $offerId FOR UPDATE
  if offer is null or offer.rider_id != $riderId: 404
  if offer.status != 'pending':                   409 OFFER_ALREADY_HANDLED
  if offer.expires_at <= now():                   409 OFFER_EXPIRED  (mark expired)
  rider = SELECT * FROM riders WHERE id = $riderId FOR UPDATE      -- serializes accepts per rider
  active = SELECT count(*) FROM deliveries
           WHERE rider_id = $riderId AND status IN ('assigned','picked_up')
  if active >= rider.capacity:                   409 RIDER_AT_CAPACITY (mark offer expired)
  order = SELECT * FROM orders WHERE id = offer.order_id FOR UPDATE
  if order.rider_id is set:                      409 CONFLICT (mark offer cancelled)
  if order.status != 'READY' or not paid:        409 CONFLICT
  UPDATE offers SET status = 'accepted' WHERE id = $offerId AND status = 'pending'  -- guard
  INSERT INTO deliveries(order_id, rider_id, status='assigned')
  UPDATE orders SET rider_id = $riderId
COMMIT
remove offer-timeout job; publish tracking event
```

**Why this can never double-assign**

- I1: the partial unique index allows at most one pending offer per order.
- I2: accept locks the rider row, so two accepts for the same rider count capacity sequentially; the second sees the first's delivery.
- I3: the guarded `UPDATE ... WHERE status='pending'` plus `FOR UPDATE` on the offer means only one transaction can flip it.
- I4: `expires_at` is checked in the same transaction, so a late accept loses even if the timeout job has not fired.
- I5: `order.rider_id` is re-checked under lock.

The Redis lock is optional and only reduces retries; correctness never depends on it.

### Timeout

```
on offer-timeout(offerId):
  UPDATE offers SET status='expired' WHERE id=$1 AND status='pending'
  if rowCount == 1:
     publish offer_expired
     if order still READY and unassigned: enqueue dispatch again
```

A rider who accepts after expiry gets `409 OFFER_EXPIRED` from the `expires_at` check even if this job is delayed; the next offer is unaffected.

### Capacity

`capacity` comes from the eval actor factory (`rider_capacity`, default 2). Active deliveries count `assigned` + `picked_up`. A pending offer does not reserve capacity; capacity is enforced at accept, which is the only place it must be true. Dispatch still prefers riders with free slots.

## 11. Live tracking and ETA (M5)

`GET /api/orders/:id/track` (SSE, `text/event-stream`), authorized for the order's customer, its rider, its restaurant, or admin.

Events:

```
event: snapshot        data: {"order_id","status","rider":{...}|null,"eta_seconds"}
event: status          data: {"order_id","status","at"}
event: rider_location  data: {"rider_id","lat","lng","at"}
event: eta             data: {"order_id","eta_seconds","at"}
event: ping            data: {}                    (keep-alive every 15 s)
```

Implementation: per-order channel on Redis Pub/Sub (works across instances), one in-process fan-out to connected clients. On rider ping, find that rider's active orders through the deliveries index and publish a throttled `rider_location` + recomputed `eta`.

**ETA model**

```
if order not picked up:  eta = haversine(rider, restaurant) / AVG_SPEED + PREP_BUFFER
else:                    eta = haversine(rider, customer)  / AVG_SPEED + HANDOFF_BUFFER
AVG_SPEED = 18 km/h, PREP_BUFFER = 4 min, HANDOFF_BUFFER = 2 min
batched orders:         add 3 min per extra stop
```

Recomputed on every ping and every status change, so it visibly updates. Straight-line distance is optimistic; the buffers compensate.

## 12. Payments (M6)

`POST /api/payments/webhook`

```
rawBody = exact bytes received (Fastify raw body parser - not re-serialized JSON)
header  = "t=<unix>,v1=<hex>"
expected = HMAC_SHA256(WEBHOOK_SECRET, `${t}.${rawBody}`)
reject 400 INVALID_SIGNATURE unless timingSafeEqual(expected, v1)
reject 400 STALE_TIMESTAMP unless |now - t| <= 300 s     # replay window
if type != "payment.succeeded": 200 {ignored:true}
if order missing: 404
if amount != order.total_cents: 400 CONFLICT
BEGIN
  INSERT INTO webhook_events(provider_event_id) ON CONFLICT DO NOTHING
  if not inserted: COMMIT; 200 {duplicate:true}          # idempotent replay
  INSERT INTO payments(order_id, provider_event_id, amount_cents, status='succeeded')
  UPDATE orders SET payment_status='paid' WHERE id=... AND payment_status != 'paid'
COMMIT
publish order_paid
```

- Forged signature → rejected. Replay of a valid event → `200 duplicate`, no double effect. Replay with a stale timestamp → rejected.
- The raw body matters: signing must use the bytes as sent.
- `payment.succeeded` for an order that is already paid is a no-op.
- Gating: `PLACED → ACCEPTED` returns `402 PAYMENT_REQUIRED` if unpaid; dispatch additionally refuses unpaid orders.
- Secret from `WEBHOOK_SECRET`, defaulting to `whsec_aiopen_r2_test` in the deployed environment.

## 13. AI support (M7)

`POST /api/support/ask` body `{ "question": string, "order_id"?: string }` (customer token; admin can pass any order).

Pipeline:

1. Resolve the order: given `order_id` (authorized) or the user's latest active order.
2. Classify intent deterministically (keywords): `WHERE_IS_MY_ORDER`, `WHY_LATE`, `ETA`, `STATUS`, `GENERAL`.
3. Call real tools only:
   - `getOrderStatus(orderId)` → status, timestamps
   - `getRiderLocation(orderId)` → last ping from Redis + presence
   - `getEta(orderId)` → same ETA function as tracking
   - `getDelayReason(orderId)` → rule-based classifier
4. Build the answer from a template over tool output. If a tool has no data, say so ("I don't have a rider location yet") - never invent a status.
5. Optional `LLM_PROVIDER` env: if set, the LLM only rephrases the already-gathered facts; it cannot add facts, and the tool output is included in the prompt. If unset, templates are used. Tests never need a key.

Response: `{ "answer": "...", "order_id": "...", "tools_used": ["getOrderStatus", ...], "grounded": true }`

**Delay classification for ops** (`POST /api/ops/classify-delay`, admin, `{order_id}`):

Rules over timestamps and state:

- `PAYMENT_PENDING` - unpaid after N minutes
- `NO_RIDER_AVAILABLE` - READY with no offer accepted after N minutes
- `RESTAURANT_PREP_SLOW` - ACCEPTED → READY longer than expected
- `RIDER_DELAYED` - picked up but ETA growing / rider silent
- `TRAFFIC` / `UNKNOWN` - residual, with evidence listed

Returns `{reason, confidence, evidence}`. Pure function, unit-tested.

## 14. Bonus features

In build order:

1. **Rate limiting** - `@fastify/rate-limit`: global 100 req/min per IP, location pings 2/s per rider, webhook exempt (must not drop provider events), offers 10/min.
2. **Batching** - when a rider has an active delivery and a nearby READY order fits the route (restaurant within ~1.5 km of their current stop, detour under ~2 km) and capacity remains, dispatch the second order to that rider as a batch (`batch_group_id`). ETA adds a stop penalty. Both orders stay individually trackable.
3. **Surge-aware assignment** - demand/supply ratio per geohash cell over a 5-minute window; riders in high-surge cells get priority weighting (and the order can carry a surge fee in the JSON). Deterministic and demoable.

## 15. Testing strategy

- **Unit** (vitest): state machine, ETA, delay classifier, signature verification, idempotency hashing.
- **API integration** (vitest + `fastify.inject`): auth, validation, error format, order lifecycle, eval hook shape.
- **Integration with real stores**: Docker Compose Postgres + Redis (Docker 29 available on this machine).
- **Race tests (G1)**, each asserting exactly one winner:
  - two parallel accepts on the same offer → one 200, one 409
  - parallel dispatch for one order → exactly one pending offer (unique index)
  - rider capacity 1, two orders accepted at once → one succeeds, one `409`
  - accept at `expires_at + 1 ms` → `409 OFFER_EXPIRED`
  - parallel webhook replays → one processed, others duplicate
- **Simulator (G2)**: `scripts/simulate.ts` - 100 riders pinging every 5 s and 200 orders (300 in the stress run) over 2 minutes; asserts dispatch completion, zero double assignments, zero capacity violations, reports p50/p95 dispatch latency.

## 16. Deployment (Railway Free)

Three services in one project: `app` (Dockerfile, Node 24), `Postgres`, `Redis`. The API and the BullMQ worker run in the app service (two processes or an in-process worker with concurrency; documented). Env: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, `EVAL_MODE=true`, `PUBLIC_BASE_URL`. Healthcheck `/healthz`. Docker image also runs locally with `docker-compose` for Postgres/Redis.

Free-plan sleep: the worker's continuous Redis polling counts as outbound traffic and keeps the service awake; an external uptime ping is a fallback.

## 17. Security

- Passwords hashed (argon2 or bcrypt).
- JWT secret from env, never committed; short-ish expiry (7 days).
- Role guards per route and per state transition; object-level checks (a customer sees only their order).
- Webhook HMAC with timing-safe compare + timestamp window.
- `EVAL_MODE` off by default; eval endpoint returns 404 when disabled.
- Rate limiting on auth and location endpoints.
- No secrets in repo or history; `.env.example` documents names only.
- Input validation everywhere; no raw SQL string interpolation.

## 18. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Grader payload shapes differ from ours | Lenient aliases, ignore unknown fields, exact required response keys, curl-based contract tests |
| Payment gating interpretation | Documented; admin override endpoint; webhook-only paid state |
| Railway Free sleep / cold start | Always-running worker; optional keep-alive; `/healthz` |
| 0.5 GB per service | Small pools (pg max 5), no heavy in-memory state |
| SSE through Railway proxy | `Cache-Control: no-cache`, `X-Accel-Buffering: no`, no compression, 15 s keep-alive |
| Dispatch races | DB invariants + race tests in CI |
| Time (5 days) | Milestones below, mandatory first, bonus last |
| Walkthrough | Every module has comments and ARCHITECTURE.md explains trade-offs; owner reviews each PR |

## 19. Decision log

| # | Decision | Value | Source |
|---|---|---|---|
| D1 | Stack | TypeScript + Fastify | Owner, Round 1 |
| D2 | Scope | Full: M1-M7 + G1 + G2 + bonus | Owner, Round 1 |
| D3 | Hosting | Railway Free plan | Owner, Round 2 |
| D4 | Start | Fresh repo at `C:\Users\unusu\tomato-live` | Owner, Round 1 |
| D5 | Realtime | SSE on `GET /track` | Owner, Round 1 |
| D6 | Time | 8+ focused hours/day | Owner, Round 1 |
| D7 | State | Postgres + Redis hybrid | Owner, Round 2 |
| D8 | Double assignment | DB constraints + row locks | Owner, Round 2 |
| D9 | Late accept | 409 OFFER_EXPIRED | Owner, Round 2 |
| D10 | Payment gate | ACCEPTED + dispatch | Owner, Round 2 |
| D11 | AI support | Deterministic tools, optional LLM | Owner, Round 2 |
| D12 | Bonus | Rate limiting → batching → surge | Owner, Round 2 |
| D13 | Auth | JWT HS256 access token, role claim | Agent call |
| D14 | Docs | OpenAPI at /docs via Fastify swagger | Agent call |
| D15 | ETA | Haversine + speed model + buffers | Agent call |
| D16 | Error format | `{error:{code,message,details}}` | Agent call |

## 20. Open items

- Exact `POST /api/orders` request schema is not specified by the brief; we accept a documented superset and default missing optional fields.
- Whether the grader calls `POST /api/orders/:id/status` as the restaurant or the rider is not specified; role rules are documented per transition and the eval actors provide both tokens.
- Rider location body aliases (`lat`/`latitude`) - accepted both.
- Optional tiny tracking page (Vercel) is out of scope until the backend is done.

## 21. Milestones (5 days + buffer)

| Day | Date | Deliverable |
|---|---|---|
| 1 | 21 Dec | Scaffold, config, Docker Compose, auth, users, order create/get, state machine, idempotency, error format, OpenAPI |
| 2 | 22 Dec | Location ingestion, presence/offline, eval actors, rider offers list, accept transaction |
| 3 | 23 Dec | Dispatch worker + timeout + retries, capacity invariants, race tests |
| 4 | 24 Dec | SSE tracking + ETA, payment webhook (signature, replay, idempotency) |
| 5 | 25 Dec | AI support + delay classifier, simulator G2, batching |
| 6 | 26 Dec | Surge, rate limiting, README/ARCHITECTURE, deploy, end-to-end run |
| 7 | 27 Dec | Buffer, submission checklist, submit before 23:59 IST |

## 22. Submission checklist

- [ ] Public GitHub repo created after 21 Dec, commits across days
- [ ] No secrets in repo or history
- [ ] `README.md`: setup, `.env.example`, test logins, feature status, AI usage log
- [ ] `ARCHITECTURE.md`: diagram, data model, trade-offs
- [ ] Live link works in incognito, up until 31 Jan
- [ ] Required endpoint names and tool names exactly as specified
- [ ] 3-line project description (< 600 chars) for the walkthrough seed

---

## 23. Review round 1 - resolutions (2026-12-21)

An independent reviewer read this document without seeing the conversation. Its questions and how each is settled:

| # | Reviewer question | Resolution |
|---|---|---|
| 1 | Where is the brief / any eval harness or sample payloads? | The brief is the only provided spec; its fixed contract is reproduced in Appendix A. No harness, grader script or sample payloads were provided. |
| 2 | Exact eval actor shapes and which rider id is exposed? | Shape is fixed in Appendix A. `riders[].id` is `riders.id` and is the id used by every `/api/riders/:id/...` route; `token` is a JWT whose `sub` is that rider's user id. Only this eval hook is required. An optional `/api/eval/reset` may exist behind the same flag, but the grader is never assumed to call it. |
| 3 | JSON representation of `total`; what does order creation accept? | `total` is a number of rupees (2 dp); responses also carry `total_cents` and `currency: "INR"`. Creation accepts a documented superset: `restaurant_id`, `items[{name,qty,unit_price}]`, delivery coordinates as `delivery:{lat,lng}` or `delivery_lat`/`delivery_lng`, optional `total`. Total is computed from items when present, otherwise taken from `total`. Unknown fields are ignored; missing optional fields default. |
| 4 | Exact webhook body schema? | Fixed by the brief: `{id, type: "payment.succeeded", data: {order_id, amount}}`, signed over the raw body. `amount` is matched leniently against `total_cents` (paise), `total * 100`, or the rupee value, and documented; an amount matching none of these is rejected. |
| 5 | Are status and role strings exactly the brief's vocabulary? | Statuses exactly `PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, plus `CANCELLED` for cancellation. Roles exactly `customer`, `restaurant`, `rider`, `admin`. |
| 6 | Are the 30 s timeout and capacity 2 the grader's values? | 30 s is from the brief. Capacity comes from the eval hook payload; default `2` when omitted, matching the brief's example. |
| 7 | How does payment happen during grading; is there an admin override? | The brief requires payment before acceptance, so gating stays strict and no admin override endpoint is added. `scripts/pay-order.ts` signs and posts a demo webhook for local demos. |
| 8 | Does the brief fix SSE event names? | No - it only requires SSE on `/track` (or a documented WebSocket). The event catalog in section 11 is ours and will be documented in the README. 15 s keep-alives; the stream is exempt from aggressive rate limits. |
| 9 | Will rate limiting break mandatory tests? | Limits are env-tunable with generous graded defaults (global 1000/min, location 10/s per rider, webhook exempt). The bonus demonstrates configuration and never 429s mandatory calls. |
| 10 | Live API only, or is the repo also inspected? | Both count: the live API is tested, then the code is walked through. `npm test` is one command; docker-compose brings up Postgres + Redis; the README documents both. |

The risks in section 18 remain risks (grader payload variation, payment interpretation), not blockers: the tolerant-parsing decisions above are the mitigation.

## Appendix A - the brief's fixed contract (verbatim)

**Required contract**

```
POST /api/orders (with an Idempotency-Key header)
POST /api/orders/:id/status
POST /api/riders/:id/location
POST /api/riders/:id/offers/:offerId/accept
GET  /api/orders/:id
GET  /api/orders/:id/track (SSE) or a WebSocket channel documented in the README
OpenAPI docs at /docs
```

**Test hooks (keep exactly)**

```
POST /api/eval/actors
  body: {"riders": n, "restaurants": n, "customers": n, "near": {"lat", "lng"}, "rider_capacity": 2}
  returns: {"riders": [{"id", "token", "capacity"}],
            "restaurants": [{"id", "token"}],
            "customers": [{"id", "token"}]}
  enabled by an env flag on the deployment.

GET /api/riders/:id/offers
  returns: {"offers": [{"offer_id", "order_id"}]}

POST /api/payments/webhook
  body: {"id", "type": "payment.succeeded", "data": {"order_id", "amount"}}
  header: X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
  secret: whsec_aiopen_r2_test

Order JSON includes id, status and total.
```

**Core requirements**

- **M1** Auth and roles: customer, restaurant, rider, admin (JWT), input validation, one consistent error format.
- **M2** Order state machine: only legal transitions (PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED, with cancellation rules). Idempotent order creation.
- **M3** Rider locations: high-frequency pings stored efficiently (Redis GEO, PostGIS or similar). Riders silent for 60 seconds go offline.
- **M4** Dispatch: when an order is READY, offer it to the nearest available rider in a radius. Accept within 30 seconds or it moves to the next rider. Safe under parallel dispatch: never two riders for one order, never more than capacity for one rider.
- **M5** Live tracking: customers subscribe to their order and get rider location and status in real time, with an ETA that updates.
- **M6** Payments: mock provider sends a signed webhook. Verify the signature, process idempotently, and only accept the order after payment succeeds.
- **M7** AI support: `POST /api/support/ask` answers "where is my order?" and "why is it late?" from real order data through tool calls, never inventing a status. Also classify delay reasons for ops.
- **G1** Integration tests for dispatch races.
- **G2** A simulator script that creates 200 orders and 100 moving riders.
- **Bonus** Batching 2 orders on one route to one rider, surge-aware assignment, rate limiting.
