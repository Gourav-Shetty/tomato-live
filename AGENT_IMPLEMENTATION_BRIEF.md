# Tomato Live — Agent Implementation Brief

**Audience:** the coding agent working in `C:\Users\unusu\tomato-live`.
**Goal:** implement the patterns collected in `C:\Users\unusu\tomato references\` inside
Tomato Live, without breaking the existing API contract, invariants, or tests.

Read this whole file before editing. Then read the specific reference doc for each task
(links in §2). Implement **one phase at a time**, run the verification for that phase, and
only then move on.

---

## 1. Ground rules (non-negotiable)

- **Stack:** Node 24, TypeScript strict, Fastify 5, Postgres 16 (`pg`, raw SQL), Redis 7
  (`ioredis`), BullMQ, zod, vitest. No new runtime dependencies unless this brief names one.
- **Contract:** the existing endpoints, response shapes, error envelope
  `{"error":{"code","message","details"}}`, money in integer paise (`*_cents`), JWT roles,
  rate limits, and SSE event names (`snapshot`, `status`, `rider_location`, `eta`, `ping`)
  are fixed. New features are **additive**: new endpoints, new optional fields, new tables.
- **Invariants I1–I5** in `ARCHITECTURE.md` (one pending offer per order, rider capacity
  serialization, offer flips once, in-transaction expiry check, order re-check) must stay
  true. Never move correctness out of Postgres constraints/row locks into timing.
- **Migrations:** add a new numbered file in `src/db/migrations/` (next is `002_...sql`).
  The runner (`src/db/migrate.ts`) applies `*.sql` in filename order, each in its own
  transaction. Never edit `001_init.sql`.
- **Config:** every new env var goes in `src/config.ts` (`envSchema` + `Config` type +
  `loadConfig` return) and `.env.example`. Defaults must keep existing behaviour.
- **Errors:** throw `AppError(code, status, message, details)` from `src/errors.ts`.
  Use `VALIDATION_ERROR` 400, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409,
  `GONE`/specific 410, `RATE_LIMITED` 429. New codes are allowed; keep the envelope.
- **Auth:** `preHandler: [app.authenticate, requireRole(...)]`; object-level checks reuse
  `getOrder` (participants + admin) or the existing service rules.
- **Tests:** vitest, real Postgres + Redis. Each integration suite gets its own database
  suffix and uses Redis DB 1 only (see `tests/helpers/stores.ts` and
  `tests/dispatch/dispatch.test.ts`). Unit tests for pure functions. Every task below lists
  the tests to add; a task is not done until they pass.
- **No `console.log`** — use `request.log` / `app.log`.
- **Do not weaken** existing guards, rate limits, HMAC verification, or tests to make a new
  feature pass.

### Verification commands

```powershell
docker compose up -d postgres redis
npm run build
npm test
npm run migrate
npx tsx scripts/smoke.ts --base-url http://localhost:3000
```

---

## 2. Reference docs (read the relevant one before each task)

| Pattern | Reference file |
|---|---|
| Offer event timeline (cursor pagination, kinds) | `C:\Users\unusu\tomato references\spatiad\offer-event-timeline.md` |
| Expanding-radius candidate search | `C:\Users\unusu\tomato references\spatiad\expanding-radius-search.md` |
| OSRM ETA dedup + fallback | `C:\Users\unusu\tomato references\ownfleet\osrm-eta-dedup.md` |
| Geo-verified proof of delivery | `C:\Users\unusu\tomato references\ownfleet\geo-verified-proof.md` |
| Transactional outbox | `C:\Users\unusu\tomato references\delivery-plus\transactional-outbox.md` |
| Deterministic test hooks + seed manifest | `C:\Users\unusu\tomato references\delivery-plus\deterministic-test-hooks.md` |
| Parallel diagnostics (fan-out, degradation, metrics) | `C:\Users\unusu\tomato references\dinepilot-agent\parallel-diagnostics.md` |
| HITL approvals (ticket, lock, optimistic check, audit) | `C:\Users\unusu\tomato references\dinepilot-agent\hitl-approvals.md` |
| Decomposed ETA (4 legs, metrics) | `C:\Users\unusu\tomato references\swiggy-jit\decomposed-eta.md` |
| JIT assignment + returning-rider lookahead | `C:\Users\unusu\tomato references\swiggy-jit\jit-assignment.md` |

Each reference doc has a "Reality check" section: do **not** copy claims that the source
did not implement (e.g. Spatiad's H3 ring search, Ownfleet's hard 150 m reject, DinePilot's
kitchen/rider/dispatch diagnosis). This brief already translates them into what Tomato Live
should actually build.

---

## 3. Current state (what exists, where)

```
src/server.ts                 API + workers + sweeper + reconciler in one process
src/app.ts                    Fastify factory, plugins, route registration, rate limits
src/config.ts                 zod env schema
src/errors.ts                 AppError + envelope + OpenAPI
src/db/migrations/001_init.sql  users, restaurants, riders, orders, order_items,
                              order_events, offers, deliveries, payments, webhook_events,
                              idempotency_keys + unique indexes (I1 etc.)
src/modules/orders/           service.ts (create/get), statusService.ts (changeStatus),
                              stateMachine.ts, serializer.ts, routes.ts
src/modules/riders/           locationService.ts (ping → Redis GEO + presence + last_ping),
                              acceptService.ts (atomic accept), presence.ts, routes.ts
src/modules/dispatch/         dispatchService.ts (planDispatch, pickRider, findBatchCandidate),
                              queue.ts, worker.ts, timeoutService.ts, reconciler.ts, surge.ts
src/modules/tracking/         eta.ts (pure haversine ETA), sse.ts (SSE gateway), pubsub.ts
src/modules/payments/         service.ts (signed webhook, idempotent effect), routes.ts
src/modules/support/          service.ts (grounded answers), tools.ts, delayClassifier.ts
src/modules/admin/routes.ts   POST /api/ops/classify-delay (admin)
src/modules/eval/             EVAL_MODE actor factory
scripts/                      migrate.ts, seed.ts, smoke.ts, simulate.ts
tests/                        unit + integration + race suites (vitest)
```

Key facts to reuse:
- `order_events` already records every status transition (`from_status`, `to_status`,
  `actor_id`, `created_at`) inside the status transaction.
- Offer lifecycle events are published to Redis pub/sub (`offer_created`, `offer_expired`,
  `offer_accepted`, `rider_assigned`) but are **not** stored in a queryable timeline.
- Dispatch is triggered on `READY` via `setDispatchOnReady` → `enqueueDispatch`; the
  reconciler re-enqueues lost jobs; `planDispatch` holds the order row lock.
- ETA is pure haversine in `src/modules/tracking/eta.ts` (`estimateEtaSeconds`), used by
  SSE snapshot/eta events and support `getEta`.
- Redis keys: `riders:geo` (GEO), `riders:online:<id>` (TTL presence),
  `riders:last_ping` (ZSET), `order:<id>` / `rider:<id>` pub/sub channels.

---

## 4. Phase 0 — Config + migration scaffolding

**Files:** `src/config.ts`, `.env.example`, `src/db/migrations/002_*.sql` (first task).

Add to `Config` / `envSchema` / `loadConfig` (defaults keep current behaviour):

| Env var | Type | Default | Used by |
|---|---|---|---|
| `DISPATCH_INITIAL_RADIUS_KM` | float ≥ 0.1 | `2` | Task B |
| `DISPATCH_MAX_RADIUS_KM` | float ≥ 0.1 | `10` | Task B |
| `DISPATCH_RADIUS_STEP_KM` | float ≥ 0.1 | `2` | Task B |
| `OSRM_URL` | string, optional | `""` (disabled) | Task H |
| `OSRM_TIMEOUT_MS` | int ≥ 100 | `1500` | Task H |
| `ETA_CACHE_TTL_SEC` | int ≥ 1 | `60` | Task H |
| `TEST_HOOKS` | bool | `false` | Task D |
| `DELIVERY_GEO_RADIUS_M` | int ≥ 1 | `150` | Task F |
| `DELIVERY_GEO_ENFORCE` | bool | `false` | Task F |
| `APPROVAL_TTL_SEC` | int ≥ 1 | `300` | Task G |
| `OUTBOX_POLL_MS` | int ≥ 50 | `500` | Task E |
| `JIT_ENABLED` | bool | `false` | Task I |
| `RETURNING_LOOKAHEAD_SEC` | int ≥ 0 | `120` | Task I |
| `RETURNING_MAX_KM` | float ≥ 0 | `1.5` | Task I |

Add an `envFloat(def, min)` helper next to `envInt`/`envBool`. In `loadConfig`, after
parsing: if `env.NODE_ENV === "production" && value.TEST_HOOKS` throw
`Invalid configuration: TEST_HOOKS is for isolated test environments and cannot run in production`
(same style as the existing `JWT_SECRET` guard).

**Acceptance:** `npm run build` passes; `tests/config.test.ts` extended for the new
defaults and the production `TEST_HOOKS` refusal.

---

## 5. Phase 1 — P0 (highest value, lowest risk)

### Task A — Order/offer event timeline (Spatiad)

**Why:** every state transition and offer lifecycle step becomes a queryable, cursor-paginated
audit trail instead of only pub/sub + `order_events`.

**Migration `002_order_timeline.sql`:**

```sql
CREATE TABLE order_timeline_events (
  id         bigserial PRIMARY KEY,
  order_id   uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  sequence   bigint NOT NULL,
  kind       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (order_id, sequence)
);
CREATE INDEX order_timeline_cursor
  ON order_timeline_events (order_id, created_at DESC, sequence DESC);
```

**New file `src/modules/orders/timeline.ts`:**
- `appendTimelineEvent(client: PoolClient, orderId, kind, payload)` — inside the caller's
  transaction:
  `INSERT INTO order_timeline_events (order_id, sequence, kind, payload) SELECT $1, COALESCE(MAX(sequence),0)+1, $2, $3 FROM order_timeline_events WHERE order_id=$1`.
  Retry up to 3 times on unique violation `23505` (only the timeout path can race; the
  other writers already hold the order row lock).
- `listTimelineEvents(db, orderId, { limit, cursor, kinds })` — keyset query:
  `WHERE order_id=$1 [AND kind = ANY($kinds)] [AND (created_at, sequence) < ($ts, $seq)] ORDER BY created_at DESC, sequence DESC LIMIT $limit`.
  `limit` default 50, clamp 1..200. `next_cursor` = `"<rfc3339>|<sequence>"` of the last row
  **only when `rows.length === limit`**, else `null`.
- `encodeCursor(row)` / `parseCursor(raw)` — `rsplit("|")`; invalid → `AppError("INVALID_QUERY", 400, ...)`.

**Kinds to emit (wire into the existing transactions):**
| Kind | Where | Payload |
|---|---|---|
| `order_placed` | `orders/service.ts` create transaction | `{status:"PLACED"}` |
| `order_accepted` / `order_ready` / `order_picked_up` / `order_delivered` / `order_cancelled` | `statusService.applyStatusChange` after `order_events` insert | `{from, to, actor_id}` |
| `offer_created` | `dispatchService.planDispatch` after offer insert | `{offer_id, rider_id, expires_at}` |
| `offer_accepted` | `acceptService.acceptInTransaction` after delivery insert | `{offer_id, rider_id, delivery_id}` |
| `rider_assigned` | same place | `{rider_id, delivery_id}` |
| `offer_expired` | `timeoutService.handleOfferTimeout` — wrap the guarded UPDATE + append in one transaction | `{offer_id, rider_id}` |
| `payment_paid` | `payments/service.ts` after the order is marked paid | `{provider_event_id, amount_cents}` |

**Endpoint (add to `src/modules/orders/routes.ts`):**
`GET /api/orders/:id/timeline?limit=50&cursor=<rfc3339>|<sequence>&kinds=offer_created,order_ready`
- `preHandler: [app.authenticate]`; authorize with `getOrder({db}, id, actor)` (403/404 as
  `GET /api/orders/:id`).
- Response: `{ order_id, events: [{ at, kind, ...payload }], next_cursor }`.
- Unknown kind → 400 `INVALID_QUERY`; bad cursor → 400 `INVALID_QUERY`.
- Add Fastify schema for params/querystring (tags `orders`).

**Tests (`tests/orders/timeline.test.ts`):**
- create → accept → ready → offer → accept-offer → picked_up → delivered produces the
  expected kinds in order.
- pagination: `limit=2` walks all pages with `next_cursor`; last page has `next_cursor:null`.
- two events with the same `created_at` are still stably ordered by `sequence`.
- `kinds` filter returns only those kinds; unknown kind → 400.
- invalid cursor → 400; stranger → 403; unknown order → 404.

**Acceptance:** existing `order_events` behaviour unchanged; timeline rows commit/rollback
with the state change (test a rolled-back transition leaves no row).

---

### Task B — Expanding-radius dispatch search (Spatiad)

**Why:** today `planDispatch` does one `GEOSEARCH` at a fixed 5 km. Widen in steps until a
candidate is found or `max` is reached.

**Files:** `src/modules/dispatch/dispatchService.ts`, `src/server.ts`, `src/config.ts`.

- Add to `DispatchDeps`: `initialRadiusKm?`, `maxRadiusKm?`, `radiusStepKm?`.
  Defaults: `2`, `10`, `2` (keep `DEFAULT_RADIUS_KM = 5` only as a fallback if you prefer;
  the new defaults are the spec).
- In `planDispatch`, after the batch path returns `null`, replace the single search with:

```ts
const initial = deps.initialRadiusKm ?? 2;
const max = Math.max(deps.maxRadiusKm ?? 10, initial);
const step = Math.max(0.1, deps.radiusStepKm ?? 2);
for (let radius = initial; ; radius = Math.min(radius + step, max)) {
  const raw = await deps.redis.geosearch(RIDERS_GEO_KEY, "FROMLONLAT", lng, lat,
    "BYRADIUS", radius, "km", "ASC", "COUNT", GEO_CANDIDATE_COUNT);
  riderId = await pickRider(client, deps.redis, orderId, ids, restaurant);
  if (riderId !== null || radius >= max) break;
}
```

- Keep `already_tried` exclusion and the one-pending-offer invariant untouched.
- `server.ts` passes the three config values into `createDispatchWorker` deps.

**Tests (`tests/dispatch/dispatch.test.ts` or new `radius.test.ts`):**
- rider at ~6 km is found when initial=2, max=10 (spy on `redis.geosearch` shows radii
  2, 4, 6).
- no rider within max → `"no_rider"` and a retry is scheduled.
- rider inside the first ring → only one `geosearch` call.
- existing dispatch/race/timeout tests still pass with defaults.

---

### Task C — Parallel ops diagnosis (DinePilot)

**Why:** the pitch's "why is this order stuck across kitchen, rider GPS, dispatch queues"
does not exist yet. Build it as a controlled fan-out with partial degradation and metrics.

**New file `src/modules/ops/diagnose.ts`** (or `src/modules/admin/diagnose.ts`):
- `diagnoseOrder(deps: {db, redis}, orderId, now = new Date())`.
- Wrap each leg in `timed(fn)` → `{result, elapsed_ms}`; run with
  `Promise.allSettled([...])`.
- **Mandatory legs** (any failure re-throws the first error):
  1. `order` — order row + `order_events` (reuse `getOrderStatus` from support tools).
  2. `rider` — assigned rider location/presence/last ping (reuse `getRiderLocation`).
  3. `dispatch` — pending offer (id, rider_id, expires_at, expired?), active delivery
     (status, assigned_at, picked_up_at), count of offers tried for this order.
  4. `payment` — latest payment row (`status`, `amount_cents`, `received_at`).
- **Optional legs** (failure → `optional_available:false`, listed in `unavailable`):
  5. `eta` — `getEta` (may fail if Redis is down).
  6. `restaurant_load` — count of `ACCEPTED`/`READY` orders at the same restaurant.
  7. `rider_ping_age` — age of `riders:last_ping` score.
- **Output:**
```json
{
  "order_id": "...",
  "generated_at": "...",
  "findings": [{ "leg": "dispatch", "status": "ok|degraded|failed", "evidence": {...} }],
  "summary": "Order is READY, paid, no pending offer, no rider assigned; last offer expired 12s ago.",
  "optional_available": true,
  "unavailable": [],
  "execution_metrics": {
    "parallel_tasks": 7, "wall_ms": 0, "serial_estimate_ms": 0,
    "speedup_ratio": 0, "sub_timings_ms": { "order": 0, "rider": 0, ... }
  },
  "scope_notes": [
    "No kitchen prep-time telemetry; restaurant_load is a proxy, not a prep prediction.",
    "No historical traffic data; ETA is straight-line unless OSRM is configured."
  ]
}
```
- `summary` is deterministic from the evidence (no LLM). Keep it factual: status, payment,
  offer state, rider presence, last ping age.
- **Endpoint:** `POST /api/ops/diagnose` body `{order_id}` — admin only
  (`preHandler: [app.authenticate, requireRole("admin")]`), registered in
  `src/modules/admin/routes.ts` (prefix `/api/ops`). 404 unknown order.

**Tests (`tests/ops/diagnose.test.ts`):**
- all legs succeed → `optional_available:true`, `parallel_tasks:7`, `wall_ms` < sum of
  injected per-leg delays (inject fake deps or `vi.useFakeTimers`/delayed mocks).
- optional leg throws → `optional_available:false`, `unavailable` contains it, mandatory
  data still returned.
- mandatory leg throws → endpoint returns the mapped error (e.g. 404/500), not a partial 200.
- non-admin → 403; unknown order → 404.

---

### Task D — Deterministic test hooks + seed manifest (Delivery Plus)

**Why:** make failure/outcome injection explicit and impossible to enable in production;
make E2E data deterministic with an ID manifest.

**Config:** `TEST_HOOKS` (Phase 0). Production refuses to boot with it.

**Payment simulation hook** — add to `src/modules/payments/service.ts`:
- `simulatePaymentOutcome(deps, orderId, outcome: "paid" | "failed", nowSec?)`:
  - if `!config.testHooks` → `AppError("TEST_HOOK_DISABLED", 400, "simulatePaymentOutcome is a test hook and is disabled")`
    (check before touching any row).
  - `paid`: reuse the same transaction logic as `applyPaymentSucceeded` with a synthetic
    event id `sim:${orderId}:paid` (deterministic → idempotent) and the order's
    `total_cents`; `failed`: mark the order `payment_status='failed'` (or leave pending and
    record a failed payment row) — choose the smallest change that lets tests exercise the
    `402 PAYMENT_REQUIRED` path.
- Route in `src/modules/eval/routes.ts` (registered when `config.evalMode || config.testHooks`):
  `POST /api/eval/payments/simulate` body `{order_id, outcome}` — admin or `EVAL_MODE`
  actor; returns `{order_id, payment_status}`.
- **Tests (`tests/eval/testHooks.test.ts`):** hooks off → 400 and no row touched; hooks on →
  paid order becomes `paid`; replay is idempotent; `loadConfig` throws in production with
  `TEST_HOOKS=true`.

**Deterministic seed + manifest** — new `scripts/seed-e2e.ts` + `npm run seed:e2e`:
- Fixed accounts (reuse the four demo logins from `scripts/seed.ts`), fixed restaurant
  `Tomato Test Kitchen` at fixed coordinates, fixed menu items/prices, fixed scenarios:
  S1 paid+READY order, S2 unpaid order, S3 delivered order (drive the real API).
- Idempotent: reuse existing rows by email/name; never duplicate.
- Refuse non-`localhost`/`127.0.0.1` `API_URL` unless `E2E_ALLOW_REMOTE=1`.
- Write `e2e-seed-manifest.json` (add to `.gitignore`) with
  `{apiUrl, accounts:{...}, restaurantId, menuItemIds, orders:{paid, unpaid, delivered}}`.
- **Tests:** unit-test the target guard and manifest shape (no network).

---

## 6. Phase 2 — P1 (reliability & correctness)

### Task E — Transactional outbox (Delivery Plus)

**Why:** today status/offer/payment events are published to Redis **after** commit; a Redis
blip loses the SSE notification (snapshot on reconnect hides it, but the event is gone).
Stage events in Postgres in the same transaction and let a relay publish them.

**Migration `003_outbox.sql`:**

```sql
CREATE TABLE outbox_events (
  id           bigserial PRIMARY KEY,
  event_id     text NOT NULL UNIQUE,
  topic        text NOT NULL,
  payload      jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  attempts     integer NOT NULL DEFAULT 0,
  last_error   text
);
CREATE INDEX outbox_unpublished ON outbox_events (id) WHERE published_at IS NULL;
```

**New `src/modules/outbox/outbox.ts`:**
- `stageEvent(client, topic, event)` →
  `INSERT INTO outbox_events (event_id, topic, payload) VALUES ($1,$2,$3) ON CONFLICT (event_id) DO NOTHING`.
- `OutboxRelay` class (constructor: `db: Pool`, `publish: (topic, event) => Promise<void>`,
  `{lockName = "tomato-live-outbox", intervalMs = config.outboxPollMs, batchSize = 100}`):
  - `drainOnce()`: one transaction; `SELECT pg_try_advisory_xact_lock(hashtext($1))`; if not
    locked return 0; `SELECT id, topic, payload FROM outbox_events WHERE published_at IS NULL ORDER BY id LIMIT $1`;
    publish each in order; on first failure `UPDATE attempts=attempts+1, last_error=$2` and
    `break`; after loop `UPDATE ... SET published_at=now() WHERE id = ANY($1::bigint[])`;
    return count.
  - `start()`, `stop()`, `kick()` (wake the sleep loop; full batch loops immediately).
- **Deterministic `event_id`:** `${orderId}:${eventType}` (e.g. `o1:order.ready`,
  `o1:offer.created:<offerId>`, `o1:payment.paid`). Text, no uuid-v5 dependency.
- **Publish mapping** (reuse `publishEvent`/`publishOrderEvent` from `tracking/pubsub.ts`):
  - `order.status` → channel `order:<orderId>`, payload `{type:"status", data:{order_id, status, at}}`
  - `offer.created` → channels `order:<id>`, `rider:<riderId>`, payload `{type:"offer_created", ...}`
  - `offer.accepted` → `order:<id>`, `rider:<id>`, `{type:"offer_accepted", ...}`
  - `rider.assigned` → `order:<id>`, `{type:"rider_assigned", ...}`
  - `offer.expired` → `order:<id>`, `rider:<id>`, `{type:"offer_expired", ...}`
  - `payment.paid` → `order:<id>`, `{type:"order_paid", ...}`
- **Wire staging into the existing transactions** and **remove the post-commit direct
  publishes** for those events (otherwise SSE gets duplicates):
  - `statusService.applyStatusChange` — stage `order.status` before COMMIT.
  - `dispatchService.planDispatch` — stage `offer.created` after the offer insert.
  - `acceptService.acceptInTransaction` — stage `offer.accepted` + `rider.assigned`.
  - `timeoutService.handleOfferTimeout` — wrap the guarded UPDATE + stage in one transaction.
  - `payments/service.ts` — stage `payment.paid` in the payment transaction.
- **`kick()`** after each commit (statusService, dispatchOrder, acceptOffer, timeout,
  payment). Start the relay in `server.ts` (stop it in `shutdown`). Tests can call
  `drainOnce()` directly.
- **Tests (`tests/outbox/outbox.test.ts`):**
  - rollback → no outbox row; commit → row exists.
  - relay publishes in `id` order and marks `published_at`.
  - first publish failure → `attempts=1`, `last_error`, later rows untouched; next
    `drainOnce` publishes from the failed row (no overtaking).
  - advisory lock held elsewhere → `drainOnce` returns 0, nothing published.
  - duplicate `event_id` → one row.
  - existing SSE tests still pass (events still arrive on the same channels).

---

### Task F — Geo-verified proof of delivery (Ownfleet)

**Why:** record where the rider was when the order was marked DELIVERED; optionally reject
if the last Redis ping is farther than `DELIVERY_GEO_RADIUS_M` from the drop-off.

**Migration `004_delivery_proofs.sql`:**

```sql
CREATE TABLE delivery_proofs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  delivery_id uuid REFERENCES deliveries(id) ON DELETE SET NULL,
  rider_id    uuid NOT NULL REFERENCES riders(id) ON DELETE RESTRICT,
  lat         double precision,
  lng         double precision,
  distance_m  double precision,
  geo_match   boolean NOT NULL,
  radius_m    integer NOT NULL,
  flags       jsonb NOT NULL DEFAULT '{}'::jsonb,
  captured_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX delivery_proofs_order_idx ON delivery_proofs(order_id);
```

**In `statusService.applyStatusChange`**, when `to === "DELIVERED"` and the actor is the
assigned rider:
- Read the rider's last position from Redis (`GEOPOS riders:geo <riderId>`) and last ping
  (`ZSCORE riders:last_ping <riderId>`), inside the same transaction (Redis read is
  best-effort; a Redis error → `flags.redis_unavailable = true`, `geo_match=false`).
- `distance_m = haversineMeters(riderPos, {lat: order.delivery_lat, lng: order.delivery_lng})`.
- `geo_match = distance_m <= config.deliveryGeoRadiusM`.
- Flags: `no_rider_location`, `no_destination_coords`, `stale_ping` (age > presence TTL),
  `redis_unavailable`.
- Insert the proof row in the same transaction as the status change.
- If `config.deliveryGeoEnforce && !geo_match` → throw
  `AppError("GEO_MISMATCH", 409, "Rider is too far from the drop-off", {distance_m, radius_m})`
  and roll back (no status change, no proof row). Default `false` = audit-only, delivery
  completes (matches Ownfleet's actual behaviour).
- **Endpoint:** `GET /api/orders/:id/proof` — participants/admin via `getOrder`; returns the
  latest proof or 404 `NOT_FOUND`. Add to `orders/routes.ts`.
- **Tests (`tests/orders/proof.test.ts`):** within radius → `geo_match:true`; outside →
  `geo_match:false` but DELIVERED succeeds by default; `DELIVERY_GEO_ENFORCE=true` → 409 and
  order stays PICKED_UP; no ping → `no_rider_location` flag; proof row is never deleted.

---

### Task G — HITL approvals for risky ops actions (DinePilot)

**Why:** an admin action that cancels a READY/PICKED_UP order should be proposed as a
ticket and executed only after a second explicit confirmation, with a Redis lock, an
optimistic state check and an audit log.

**Migration `005_approvals.sql`:**

```sql
CREATE TABLE approvals (
  id                text PRIMARY KEY,              -- 'apr_' || token
  action            text NOT NULL,                 -- 'force_cancel_order'
  order_id          uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  proposed_by       uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status            text NOT NULL DEFAULT 'pending', -- pending|executing|executed|rejected|expired|failed
  before_state      jsonb NOT NULL,                -- {status, rider_id}
  after_state       jsonb NOT NULL,                -- {status: "CANCELLED"}
  reason            text,
  decision_reason   text,
  execution_message text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  decided_at        timestamptz
);
CREATE INDEX approvals_order_idx ON approvals(order_id);
```

**New `src/modules/approvals/manager.ts`:**
- `createApproval(db, {action, orderId, proposedBy, reason, ttlSec})` — reads the order
  (`status`, `rider_id`) as `before_state`; only for `READY`/`PICKED_UP` orders (else 409
  `CONFLICT`); id `apr_${randomBytes(18).toString("base64url")}`; `expires_at = now() + ttl`.
- `getApproval(db, id)`.
- `confirmApproval(deps, id, actor, reason)`:
  1. Acquire Redis lock `approval_lock:<id>`: `SET key token NX PX 15000`, poll 25 ms up to
     3 s; not acquired → 409 `CONFLICT`. Release with Lua compare-and-delete
     (`if redis.call("get",KEYS[1])==ARGV[1] then return redis.call("del",KEYS[1]) else return 0 end`).
     If Redis is unavailable → fail closed with 409 (do not silently fall back).
  2. Load ticket; not found → 404.
  3. Expire if `pending && now >= expires_at` → 410 `GONE`.
  4. Status must be `pending` → else 409 (replay-safe).
  5. Set `executing`; re-read the order; if `status`/`rider_id` differ from `before_state`
     → ticket `failed`, audit `state_conflict`, 409.
  6. Execute: call `changeStatus` with an admin actor (`{userId: actor.userId, role: "admin"}`)
     to `CANCELLED` (this reuses the state machine + delivery cancellation).
  7. Success → `executed`, `execution_message`, `decided_at`; audit `executed`.
     Any other error → `failed`, audit `execution_failed`, rethrow (route maps to 502).
- `rejectApproval` — same lock/expiry/status checks; `pending → rejected`; audit.
- **Audit:** append-only JSONL `logs/approval_audit.jsonl` (add `logs/` to `.gitignore`):
  `{timestamp, trace_id?, event, approval_id, order_id, actor_id, action, outcome, reason, elapsed_ms}`.
  Never write tokens. Best-effort write (failure does not fail the action).
- **Routes** in `src/modules/admin/routes.ts` (prefix `/api/ops`, admin only):
  - `POST /api/ops/approvals` body `{order_id, reason?}` → 201 ticket.
  - `GET /api/ops/approvals/:id` → ticket or 404.
  - `POST /api/ops/approvals/:id/confirm` body `{reason?}` → 200 executed; 404; 409
    (locked/replay/stale); 410 expired; 502 backend failure.
  - `POST /api/ops/approvals/:id/reject` body `{reason?}` → 200 rejected; 404; 409; 410.
  - Path pattern `^apr_[A-Za-z0-9_-]+$`, length 8–64.
- **Tests (`tests/ops/approvals.test.ts`):** propose → order unchanged; confirm → order
  CANCELLED once, delivery cancelled; replay confirm/reject → 409; external status change
  before confirm → 409 and no write; expiry → 410; reject → 200 and order unchanged;
  non-admin → 403; audit lines `approval_created`, `approval_confirm` with outcome
  `executed` and no token.

---

## 7. Phase 3 — P2 (ETA & JIT)

### Task H — Decomposed ETA + optional OSRM (Swiggy + Ownfleet)

**Files:** `src/modules/tracking/eta.ts`, new `src/modules/tracking/osrm.ts`,
`src/modules/tracking/sse.ts`, `src/modules/riders/locationService.ts`,
`src/modules/support/tools.ts`.

**1. Breakdown (pure, `eta.ts`):**
- Add `estimateEtaBreakdown(input)` returning
  `{ o2a_seconds, fm_seconds, wt_seconds, lm_seconds, total_seconds, source }`.
  - `o2a_seconds`: `0` if a rider is assigned, else `O2A_BASE_SEC` (constant, e.g. 90).
  - `fm_seconds`: if rider assigned and not picked up: `haversine(rider, restaurant)/speed`, else 0.
  - `wt_seconds`: if not picked up: `max(0, PREP_BUFFER_SEC - (o2a + fm))`, else 0.
  - `lm_seconds`: `haversine(restaurant, customer)/speed + HANDOFF_BUFFER_SEC + batchStops*BATCH_STOP_PENALTY_SEC`
    (when picked up, use `haversine(rider, customer)` instead of restaurant→customer).
  - `total_seconds = max(o2a + fm, PREP_BUFFER_SEC) + lm` (the derived JIT stitcher; equals
    `o2a + fm + wt + lm`).
  - Keep `estimateEtaSeconds` as a wrapper returning `total_seconds` (or `null` for
    CANCELLED / no rider, `0` for DELIVERED) so existing tests and callers keep working.
- Add `eta_breakdown` to the SSE `snapshot` and `eta` event payloads (additive; existing
  fields unchanged).

**2. OSRM provider (`osrm.ts`):**
- `fetchOsrmDuration(profile, from, to, timeoutMs)`:
  `GET {OSRM_URL}/route/v1/{profile}/{from.lng},{from.lat};{to.lng},{to.lat}?overview=false`
  with `AbortSignal.timeout(timeoutMs)`; return `routes[0].duration` or `null` on non-2xx,
  `code !== "Ok"`, empty routes, timeout, or any throw.
- `getRoadDuration(redis, profile, from, to, config)`:
  - if `OSRM_URL` empty → `null` (caller falls back to haversine).
  - Redis cache key `eta:osrm:{profile}:{fromLat.toFixed(4)},{fromLng.toFixed(4)}:{toLat.toFixed(4)},{toLng.toFixed(4)}`
    with `SET EX ETA_CACHE_TTL_SEC`; cache hit → return.
  - In-flight `Map` keyed by the same string so concurrent callers share one fetch.
- `estimateEtaWithOsrm(deps, input)` — async: use OSRM for the LM leg (restaurant→customer
  or rider→customer) and for FM when a rider is assigned; on `null` fall back to the
  haversine leg; set `source: "osrm" | "haversine"`.
- Wire into `publishLiveTracking` (eta event) and `buildSnapshot` (snapshot) — both are
  already async. Keep `estimateEtaSeconds` pure for unit tests.
- **Dedup note:** the route is per order (restaurant→customer), not per rider, so compute
  it once per order and reuse for every rider/SSE frame; the cache handles cross-request
  reuse. Do **not** add transport modes — Tomato Live riders have no mode.

**Tests (`tests/tracking/eta.test.ts` + new `osrm.test.ts`):**
- breakdown math for PLACED/ACCEPTED/READY/PICKED_UP/DELIVERED/CANCELLED.
- `max(o2a + fm, prep) + lm` equals `o2a + fm + wt + lm`.
- OSRM URL uses `lng,lat` order and `overview=false`; timeout/non-Ok → fallback to haversine.
- cache hit → fetch called once; concurrent calls → one fetch.
- existing ETA tests still pass.

---

### Task I — JIT deferral + returning-rider lookahead (Swiggy, derived)

**Only if `JIT_ENABLED=true`; default `false` keeps current behaviour.**

**1. Optional promised time:**
- Migration `006_order_promised_at.sql`: `ALTER TABLE orders ADD COLUMN promised_at timestamptz;`
- `POST /api/orders` accepts optional `promised_at` (ISO 8601, must be in the future);
  include it in `OrderRow`/`OrderJson` (additive, nullable).
- `enqueueDispatch(queue, orderId, delayMs?)` — pass `delay` to BullMQ when > 0.

**2. External JIT hold:**
- In `statusService.changeStatus`, when `to === "READY"` and `config.jitEnabled` and
  `order.promised_at` is set:
  - `fm = haversine(restaurant, customer)/speed` (or OSRM if configured),
    `o2a = O2A_BASE_SEC`.
  - `holdMs = promised_at - now - (fm + o2a) * 1000`.
  - If `holdMs > 0` → `enqueueDispatch(queue, orderId, holdMs)`; else dispatch now.
- Keep the reconciler: it must not immediately re-enqueue a JIT-held order. Add a check:
  skip orders whose `promised_at` is in the future and whose hold has not elapsed (or rely
  on the delayed job id — verify the reconciler's `liveDispatchOrderIds` includes
  `delayed` jobs, which it does).

**3. Returning-rider lookahead:**
- In `dispatchService.findBatchCandidate` (or a sibling `findReturningCandidate` called
  before it), for riders with active deliveries:
  - `remainingSec = haversine(riderPos, dropoff)/speed` (dropoff = active order's
    `delivery_lat/lng`).
  - If `remainingSec <= config.returningLookaheadSec` and
    `haversine(dropoff, newRestaurant) <= config.returningMaxKm`:
    candidate with `effectiveKm = remainingSec*speed/1000 + haversine(dropoff, newRestaurant)/1000`.
  - Prefer the lowest `effectiveKm`; keep the existing batch-fit gate for riders not near
    finishing.
- **Tests (`tests/dispatch/jit.test.ts`):** hold computed correctly (promised_at 15 min,
  fm 3 min, o2a 2 min → 10 min delay); hold ≤ 0 → immediate; JIT disabled → immediate;
  returning rider finishing in 90 s near the new restaurant is offered; finishing in 5 min
  is not; idle rider path unchanged.

---

## 8. New endpoints summary (all additive)

| Method | Path | Who | Task |
|---|---|---|---|
| `GET` | `/api/orders/:id/timeline` | order participants, admin | A |
| `POST` | `/api/ops/diagnose` | admin | C |
| `POST` | `/api/eval/payments/simulate` | eval/test hooks only | D |
| `GET` | `/api/orders/:id/proof` | order participants, admin | F |
| `POST` | `/api/ops/approvals` | admin | G |
| `GET` | `/api/ops/approvals/:id` | admin | G |
| `POST` | `/api/ops/approvals/:id/confirm` | admin | G |
| `POST` | `/api/ops/approvals/:id/reject` | admin | G |

## 9. Migrations summary

| File | Task | Contents |
|---|---|---|
| `002_order_timeline.sql` | A | `order_timeline_events` + cursor index |
| `003_outbox.sql` | E | `outbox_events` + partial index |
| `004_delivery_proofs.sql` | F | `delivery_proofs` |
| `005_approvals.sql` | G | `approvals` |
| `006_order_promised_at.sql` | I | `orders.promised_at` |

## 10. Do-not-break checklist

- [ ] Existing endpoints and response shapes unchanged (new fields optional/nullable only).
- [ ] Error envelope `{"error":{"code","message","details"}}` on every new error path.
- [ ] Money stays integer paise; `total`/`total_cents`/`currency` unchanged.
- [ ] Invariants I1–I5 still hold; no new timing-based correctness.
- [ ] SSE event names and payload fields unchanged; new fields additive.
- [ ] Rate limits, JWT auth, webhook HMAC verification untouched.
- [ ] `001_init.sql` untouched; new migrations only.
- [ ] `npm run build` and `npm test` green after every task.
- [ ] `scripts/smoke.ts` and `scripts/simulate.ts` still pass.

## 11. Suggested commit sequence

1. `feat(config): add dispatch/eta/outbox/approval/jit settings`
2. `feat(orders): add cursor-paginated order timeline`
3. `feat(dispatch): expand search radius in steps`
4. `feat(ops): add parallel order diagnosis`
5. `feat(eval): add guarded payment test hook and e2e seed manifest`
6. `feat(outbox): stage and relay order events transactionally`
7. `feat(orders): record geo-verified delivery proof`
8. `feat(ops): add HITL approval flow for force-cancel`
9. `feat(tracking): decompose ETA and add optional OSRM provider`
10. `feat(dispatch): add JIT hold and returning-rider lookahead`

Each commit: build + relevant tests green. If a task turns out to conflict with an existing
test, stop and report the conflict instead of weakening the test.
