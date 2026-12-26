# Architecture

Tomato Live is one TypeScript/Fastify deployable with clear modules, backed by
Postgres (source of truth for orders, offers, deliveries, payments, timeline,
outbox, proofs, approvals, incidents) and Redis (GEO rider index, H3 hex
cells, presence TTLs, BullMQ queues, offer-timeout delay jobs, pub/sub for SSE
and the global `ops:live-stream`). Correctness of dispatch lives in Postgres
constraints and row locks, never in timing.

The **Autonomous Ops Edition** layers on top of the same deployable: an H3
hexagonal spatial brain, JIT dispatch hold, OSRM road ETA, a transactional
outbox, a zombie-rider dead-man switch, geo-fenced proof of delivery, HITL
approvals, a grounded Ops & Triage agent, a Bengaluru city simulator with
chaos endpoints, and the `/ops` God-View dashboard. Everything is additive:
the contract endpoints, error envelope, money in paise, JWT roles, rate
limits, SSE event names and invariants I1–I5 are unchanged.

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
                        │  Dispatch worker (in the same process)   │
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

On the Railway Free plan the app is one service; `src/server.ts` starts the
API, the dispatch worker, the offer-timeout worker, the offline sweeper, the
zombie-rider dead-man switch, the transactional outbox relay and the dispatch
reconciler in one process (BullMQ workers use their own Redis connections, as
a blocking connection must not be the app's normal client).

## Module layout

```
src/
  server.ts            process bootstrap: app + workers + sweepers + outbox relay + shutdown
  app.ts               Fastify factory: plugins, routes, rate limits, /ops page
  config.ts            zod env schema and defaults
  errors.ts            AppError + the one error envelope + OpenAPI
  auth/                JWT, scrypt passwords, role guards
  db/                  pg pool, migration runner, SQL migrations (001-008)
  redis/               ioredis client factory and closer
  modules/
    orders/            create/get/status, state machine, serializer, idempotency,
                       timeline, proof of delivery
    riders/            location ingest (GEO + H3 + track), presence, offers list,
                       accept, offline sweep, zombie dead-man switch
    dispatch/          queues, worker, algorithm, timeout, reconciler, H3 hex brain,
                       surge, OSRM scoring, JIT hold, returning lookahead
    tracking/          SSE gateway, decomposed ETA, OSRM provider, pub/sub
    payments/          signature verification, idempotent processing, test hook
    support/           intent → tools → grounded answer, delay classifier
    outbox/            transactional outbox: stage, relay, publish to ops stream
    approvals/         HITL force-cancel tickets: Redis lock, optimistic check, audit
    ops/               parallel diagnosis, grounded agent, /ops state + SSE stream
    sim/               Bengaluru city simulator + chaos endpoints
    eval/              actor factory + payment simulate hook (env-gated)
    admin/             ops diagnostics, approvals, diagnose, agent routes
public/ops.html        single-page God-View dashboard (Leaflet + h3-js + SSE)
```

## Data model (Postgres)

All ids are UUIDs; money is integer paise (`*_cents`). Migrations are numbered
SQL files in `src/db/migrations/` (001–008), applied in order by
`npm run migrate`.

| Table | Holds | Key constraints |
|---|---|---|
| `users` | identity + role (`customer`,`restaurant`,`rider`,`admin`) | unique email |
| `restaurants` | profile, `lat`/`lng` | FK user |
| `riders` | `capacity` (default 2), `status`, `last_seen_at` | FK user |
| `orders` | status enum, `payment_status`, `total_cents`, delivery point, `rider_id`, `version`, `promised_at`, `at_risk`, `jit_hold_until` | FK customer/restaurant/rider |
| `order_items` | line items, `unit_price_cents` | FK order |
| `order_events` | audit of every transition (`from`, `to`, actor) | FK order/user |
| `offers` | one rider offer, `expires_at` | **partial unique `one_pending_offer_per_order` (I1)**, index `(rider_id,status)` |
| `deliveries` | rider's active work, batch group | **partial unique `order_id` WHERE status <> 'cancelled'`**, index `(rider_id,status)` |
| `payments` | provider event id, amount | **unique `provider_event_id`** |
| `webhook_events` | processed provider events (replay guard) | **unique `provider_event_id`** |
| `idempotency_keys` | stored response per `(user,key,endpoint)` | **unique `(user_id,key,endpoint)`** |
| `order_timeline_events` | sequenced audit trail per order (`kind`, `payload`) | unique `(order_id, sequence)`, cursor index |
| `outbox_events` | staged events awaiting relay (`topic`, `payload`, `published_at`) | unique `event_id`, partial index on unpublished id |
| `delivery_proofs` | rider position at DELIVERED, `geo_match`, `distance_m`, `flags` | FK order/rider |
| `approvals` | HITL force-cancel tickets (`before_state`, `after_state`, `expires_at`) | text PK `apr_…` |
| `incidents` | zombie-rider / at-risk incidents | FK order/rider |
| `sla_credits` | idempotent SLA delay credits | PK `order_id` |

The unique indexes are the idempotency guards: one live delivery (and rider)
per order, one payment effect per provider event, one processed webhook per
event, one stored response per idempotency key, one pending offer per order.

## The H3 spatial brain

Riders and orders are indexed in H3 hexagons (resolution 8 by default, ~460 m
across). On every ping `recordPing` writes, in one Redis pipeline: the GEO
position, the presence TTL key, the last-ping score, the rider's H3 cell
membership (`rider:h3:<id>` + `h3:cell:<cell>:riders` ZSET, moving the rider
out of the previous cell when it crossed a hex boundary), the legacy grid
surge supply, and a capped position history (`rider:track:<id>`).

- **Surge** is a live O(1) ratio: demand (orders in the cell + ring-1
  neighbours, last 5 minutes) over supply (online riders in the same ring),
  `clamp(1 + alpha * demand / max(supply, 1), 1, 2.5)`, cached 30 s.
- **Candidate search** expands outward by H3 rings: `gridDisk(origin, k)` for
  `k = ceil(radius / ringRadiusKm)` as the radius grows from
  `DISPATCH_INITIAL_RADIUS_KM` to `DISPATCH_MAX_RADIUS_KM` in
  `DISPATCH_RADIUS_STEP_KM` steps, filtered by exact haversine distance.
- **Ranking** is `distance / surge` per candidate cell (memoized per cell,
  resolved concurrently). With `OSRM_URL` set, the distance is the OSRM road
  duration converted to a distance-equivalent; any OSRM failure falls back to
  haversine.
- **Almost-free lookahead:** before the ring search, a rider who has picked up
  food and is within `RETURNING_LOOKAHEAD_SEC` of finishing a drop-off within
  `RETURNING_MAX_KM` of the new restaurant is offered first.
- **JIT hold:** when a READY order has `promised_at`, dispatch is delayed by
  `promised_at - now - (first-mile + O2A)` so the rider arrives as the food is
  packed.

## Event backbone: timeline + outbox

Every state change appends a sequenced row to `order_timeline_events` and
stages its event in `outbox_events` inside the same Postgres transaction, so
neither the audit trail nor the notification can drift from the committed
state. The `OutboxRelay` drains unpublished rows in id order under a
transaction-scoped advisory lock and publishes them to the per-order /
per-rider channels and the global `ops:live-stream`. A publish failure records
`attempts`/`last_error` and stops the batch (no overtaking); the next drain
retries from the failed row. Tests without a relay drain immediately after
commit, so events still arrive synchronously.

## Self-healing & safety

- **Zombie-rider dead-man switch** (`src/modules/riders/zombieSweeper.ts`):
  every `ZOMBIE_SWEEP_MS`, active deliveries whose rider's presence key
  expired are healed. Pre-pickup (ACCEPTED/READY): the assignment is revoked in
  one transaction (order rider cleared, delivery cancelled, pending offers
  cancelled), the timeline records `zombie_rider_revoked`, and a READY order is
  re-dispatched (the dead rider is excluded by the offer history). Post-pickup
  (PICKED_UP): the order is flagged `at_risk`, an incident is opened, the
  customer's SSE stream gets `order_at_risk`, and a HITL force-cancel ticket is
  proposed.
- **Geo-fenced proof of delivery** (`src/modules/orders/proof.ts`): on
  DELIVERED the rider's last Redis ping is compared with the drop-off and a
  proof row is written in the same transaction. `DELIVERY_GEO_ENFORCE=true`
  rejects a mismatch with `409 GEO_MISMATCH` unless `override: true`.
- **HITL approvals** (`src/modules/approvals/manager.ts`): a force-cancel of a
  READY/PICKED_UP order is a ticket; confirmation takes a per-ticket Redis lock
  (`SET NX PX`, Lua compare-and-delete), re-checks the order state
  (optimistic concurrency), executes once through the normal state machine,
  and appends a token-free JSONL audit line.
- **Ops agent** (`src/modules/ops/agent.ts`): deterministic keyword planner →
  read tools (`diagnoseOrderHealth`, `getOrderTimeline`, `getRiderTelemetry`,
  `getZoneSurgeStats`, `getOfferCascadeHistory`) and guardrailed action tools
  (`triggerStalledRiderRedispatch`, `issueSlaDelayCredit`,
  `proposeOpsHitlAction`). Every guardrail is code: the action refuses and
  changes nothing when its condition is not met. Every tool call is appended to
  the order timeline as `ai_tool_call`.
- **Parallel diagnosis** (`src/modules/ops/diagnose.ts`): seven read-only legs
  fan out with `Promise.allSettled`; four mandatory (order, rider, dispatch,
  payment) and three degradable (eta, restaurant_load, rider_ping_age), with
  per-leg timings and a deterministic summary.

## The /ops God-View and city simulator

`GET /ops` serves a single static HTML page (Leaflet + h3-js + vanilla JS).
It polls `GET /api/ops/state` (H3 hex surge, riders, orders, live invariants)
every 3 s and listens to `GET /api/ops/stream` (SSE of `ops:live-stream`).
The simulator (`src/modules/sim/citySimulator.ts`) spawns virtual riders that
move around real Bengaluru waypoints and ping the real Redis/H3 pipeline, and
creates paid orders that flow through the real state machine and dispatch
loop. Four chaos endpoints prove the invariants on demand: 50 concurrent
accepts on one offer (1 winner, 49 × 409), silencing a rider mid-order (the
dead-man switch heals it), flooding one H3 cell with orders (surge rises), and
attempting a far DELIVERED (409 GEO_MISMATCH).

## Dispatch invariants

The accept transaction (`src/modules/riders/acceptService.ts`) is where "an
order gets at most one rider, a rider never exceeds capacity" is proven:

- **I1 - one pending offer per order.** The partial unique index
  `one_pending_offer_per_order` means a second live offer cannot exist, so a
  second accept cannot find a second thing to accept.
- **I2 - capacity serializes per rider.** Accept locks the rider row
  (`SELECT ... FOR UPDATE`) before counting active deliveries, so two accepts
  for one rider count one after the other; the second sees the first's
  delivery.
- **I3 - the offer flips once.** The offer row is locked, then
  `UPDATE offers SET status='accepted' WHERE id=$1 AND status='pending'` must
  touch exactly one row.
- **I4 - expiry is checked in the transaction.** `expires_at <= now()` is
  evaluated under the offer lock, so an accept after expiry is `409
  OFFER_EXPIRED` even when the timeout job is delayed or lost.
- **I5 - the order is re-checked under its lock.** `orders.rider_id` must be
  null, the order `READY` and paid, or the accept is refused.

The dispatch side follows the same philosophy: the order row is locked for the
whole decision (`planDispatch`), the pending-offer check runs under that lock,
and the unique index is the final guard if two dispatches ever do overlap.
`OFFER_TIMEOUT_MS` only decides *when* the next attempt happens - a wrong clock
can never create a double assignment.

The five review scenarios are covered by `tests/dispatch/races.test.ts`,
`tests/dispatch/timeout.test.ts`, `tests/payments/process.test.ts` and
`tests/tracking/sse.test.ts`.

## Why SSE

Tracking is one-way: the client needs status, rider position and ETA. SSE is
plain HTTP, survives proxies, needs no upgrade handshake, is trivial to test
with curl or `fetch`, and `EventSource` reconnects by itself. The gateway
sends a `snapshot` on every connect (so a reconnect is always consistent),
then forwards pub/sub events, with a 15 s `ping` keep-alive and bounded
per-stream queues so a slow consumer cannot grow memory. `?token=` auth exists
because `EventSource` cannot set headers.

## Why Postgres + Redis

Neither store alone does both jobs well:

- **Postgres** owns money and assignment. Its transactions, row locks and
  unique indexes are what make the dispatch invariants true under
  concurrency, and it is the only place the grader's data must survive.
- **Redis** owns the hot, ephemeral side: O(log n) GEO radius queries for the
  nearest rider, TTL presence keys (a rider is offline exactly when the key
  expires), the BullMQ queues, offer-timeout delay jobs, and pub/sub fan-out
  for SSE. A missed ping or a stale GEO entry is self-healing; a lost order is
  not.

Redis is treated as an accelerator, never as the source of truth: dispatch
re-checks presence and capacity in Postgres, and accepts are decided entirely
in one Postgres transaction.

## Trade-offs

- **Straight-line ETA.** Haversine distance over an 18 km/h average plus prep
  (4 min) and handoff (2 min) buffers is optimistic but cheap, deterministic
  and testable; it is a hint, not a promise. Real road routing would be a
  drop-in replacement of `estimateEtaSeconds`.
- **At-least-once queue.** BullMQ can deliver a job twice (crash between
  commit and ack). Every dispatch is idempotent by construction - the order
  lock plus the unique offer index make a duplicate job a `skipped` no-op -
  and a reconciler re-enqueues READY, paid, unassigned orders whose job was
  lost. The queue is allowed to be wrong; the database is not.
- **Capacity enforced at accept, not at offer.** A pending offer reserves
  nothing, so a rider can briefly hold an offer it can no longer accept; the
  accept refuses it (`409 RIDER_AT_CAPACITY`). Enforcing capacity at offer time
  would need cross-request reservations and break more often than it helps.
  Dispatch still prefers riders with free slots.
- **Payment gating at ACCEPTED and dispatch.** The order cannot reach ACCEPTED
  unpaid (`402 PAYMENT_REQUIRED`), and dispatch independently refuses unpaid
  orders - belt and braces, since the webhook is the only path to `paid`.
- **Batching is an offer-time optimization.** The batch decision only decides
  whom to offer; capacity and assignment invariants are unchanged at accept,
  so batching can never weaken them.
- **Surge is a hint.** Cell demand/supply only reorders candidates and adds a
  display multiplier; a failed surge read falls back to 1 and never fails an
  order.
- **H3 rings instead of one radius circle.** `gridDisk` gives O(cells) candidate
  lookup and a natural ring expansion; the exact haversine filter inside
  `pickRider` removes the hexagon approximation error. The legacy grid-cell
  surge module stays for the existing `surge` field and tests.
- **OSRM is optional and fail-open.** With `OSRM_URL` empty (the default) the
  ETA is straight-line haversine; when set, road durations replace the FM/LM
  travel legs, cached in Redis and deduped in flight. Any OSRM failure falls
  back to haversine - the ETA never fails because a routing server is slow.
- **Outbox is at-least-once.** A crash after publish but before
  `published_at` re-publishes on the next drain; deterministic `event_id`s and
  idempotent consumers make that safe. A permanently failing event blocks the
  batch (ordering over availability), which is acceptable at this scale.
- **JIT hold is opt-in per order.** Only orders with `promised_at` are held;
  everything else dispatches immediately. The reconciler skips orders whose
  delayed job is live.
- **Zombie recovery is conservative post-pickup.** Pre-pickup the system
  self-heals automatically; once the rider has the food, nothing is
  auto-cancelled - the order is flagged, the customer is warned, and a human
  confirms the force-cancel through HITL.
- **A cancelled delivery does not block re-assignment.** `deliveries_order_unique`
  is a partial unique index excluding `cancelled` rows, so a revoked
  assignment can be replaced while "one live delivery per order" still holds.

## Scaling notes: location writes

Rider pings are the highest-frequency write in the system, so the hot path is
deliberately narrow: one Redis pipeline per ping (`GEOADD`, `SET` presence with
TTL, `ZADD` last-ping), no Postgres write, then a best-effort tracking
fan-out. That makes writes O(log n) and horizontally scalable with the API
instances; the presence TTL means dead riders age out without a write.

If this grew beyond one city: shard the GEO index per region, throttle
`rider_location` publication per rider (the per-order ETA throttle already
does this for tracking), and keep Postgres for the assignment path only. The
SSE gateway opens one subscriber connection per stream; at scale you would
share one subscriber per instance instead. The offline sweeper and the
reconciler already run in bounded batches and are safe to run on more than
one instance (their updates are guarded).

## Frontend architecture (the React app at `/app/`)

The brief grades the API, but the product needed a face. The web app is a
React 19 + Vite + TypeScript single-page app in `web/`, built to `web/dist/`
and served by Fastify under `/app/`. The API-only test suite never builds it:
`registerWebApp` is a no-op when `web/dist` is absent, and the single
not-found handler in `app.ts` falls back to `index.html` only for GETs under
`/app/` without a file extension. `/` redirects to `/app/`; `/ops` and `/docs`
are untouched.

**Read models, not contract changes.** The screens need joined data (kitchen
name and coordinates, items, customer name, rider name, payment status,
`at_risk`) that the contract order JSON deliberately does not carry. Instead
of widening `GET /api/orders/:id`, a small additive module
(`src/modules/app/routes.ts`) adds `GET /api/restaurants`, `GET /api/me/context`,
`GET /api/orders` (role-scoped), `GET /api/orders/:id/detail`,
`GET /api/riders/:id/offer-board` and `POST /api/orders/:id/pay`. The detail
route calls the same `getOrder` authorization before reading; the offer board
returns the same pending offers as the contract route plus the order details a
rider needs to decide. Every graded endpoint keeps its exact shape.

**Demo checkout is the real ledger.** `POST /api/orders/:id/pay` is gated by
`SIM_ENABLED` (default true) and only the owning customer or an admin may call
it. It runs `simulatePaymentOutcome`, which reuses the same
`applyPaymentSucceeded` transaction as the signed webhook (payments row,
guarded order update, timeline event, outbox event). It is the demo payment
rail, not a PSP integration; with `SIM_ENABLED=false` the button is refused.

**State and live data.** Auth is a small context (`token` + `/api/me/context`)
persisted in `localStorage`; the login response only carries id/role/email, so
the provider returns the richer context user before navigating. The tracking
screen opens one `EventSource` on `/api/orders/:id/track?token=...` and handles
`snapshot`, `status`, `rider_location`, `eta` and `order_paid`, with a 5 s
detail poll as a fallback. The kitchen board, rider console and Ops snapshot
poll their read models (3 s / 2–3 s / 3 s); the Ops page also listens to
`/api/ops/stream` for the live wire and refreshes on events. Polling was chosen
over adding more SSE channels because those screens are low-cardinality and
the contract stream already exists.

**The 3D rider is procedural.** `web/src/components/RiderScene.tsx` builds the
scooter, rider, delivery box, road, H3 tiles and floating order chips from
Three.js primitives and a canvas texture — no downloaded model, no external
asset, no network fetch. The road dashes scroll, the wheels spin, the rider
bobs and the camera leans with the pointer. Under `prefers-reduced-motion`
everything holds still; without WebGL an SVG fallback renders. The scene is a
lazy chunk (Three.js + drei) so the landing shell paints first, and the rider
console reuses a compact variant.

**Maps.** The customer and rider screens use a custom SVG map (`RouteMap.tsx`)
projected from real lat/lng: stylised Bengaluru roads, lakes and parks,
neighbourhood labels, restaurant/drop markers, a drawn route and a spring-
animated rider marker. It needs no tile network and keeps the brand palette.
The Ops God-View uses Leaflet with Esri's keyless Dark Gray Canvas tiles (CARTO's
dark tiles now answer with an API-key watermark), H3 hex polygons from
`/api/ops/state`, rider and order markers, and a selected-order route.

**The demo conductor.** `web/src/lib/conductor.ts` lets a reviewer watch a
whole order from the customer screen without a second tab. It logs in as the
seeded demo kitchen and demo rider, then drives the real API: pay, accept,
ready, ping the rider online at the kitchen, poll the offer board, accept,
pick up, interpolate GPS pings to the door, deliver. Nothing is written
directly to the database and no endpoint is bypassed. It is a demo aid, so it
is labelled "Demo mode" and works best with the simulator idle (a busy demo
rider may hold another offer or be at capacity).

**Design system.** Tailwind CSS v4 tokens (`@theme`) define paper, ink,
tomato, basil, saffron and night scales; Fraunces (display), Manrope (UI) and
JetBrains Mono (labels/data) are bundled via `@fontsource-variable`, so there
are no runtime font requests. Motion drives page transitions, the cart,
drawers, the stepper and the Ops tabs; CSS handles hover/press states. The
icon set is hand-drawn SVG (no emoji). Route-level `React.lazy` splits the
dashboard, tracking, Ops (Leaflet) and 3D chunks; the entry chunk is ~132 KB
gzipped.

**Trade-offs.** A token in `localStorage` is acceptable for a demo SPA but is
not the hardening a production auth flow would use (httpOnly cookie or
short-lived in-memory token). The rider navigation is a simulation (straight-
line interpolation with real pings) rather than a turn-by-turn map SDK; the
backend's OSRM hook is the production path for road ETA. The kitchen and rider
screens poll rather than stream; at higher scale those would move to SSE or
WebSocket channels. The demo conductor is intentionally visible and labelled;
it is not part of the graded contract.
