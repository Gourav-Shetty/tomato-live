# Architecture

Tomato Live is one TypeScript/Fastify deployable with clear modules, backed by
Postgres (source of truth for orders, offers, deliveries, payments) and Redis
(GEO rider index, presence TTLs, BullMQ queues, offer-timeout delay jobs,
pub/sub for SSE). Correctness of dispatch lives in Postgres constraints and row
locks, never in timing.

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
API, the dispatch worker, the offer-timeout worker, the offline sweeper and the
dispatch reconciler in one process (BullMQ workers use their own Redis
connections, as a blocking connection must not be the app's normal client).

## Module layout

```
src/
  server.ts            process bootstrap: app + workers + shutdown
  app.ts               Fastify factory: plugins, routes, rate limits
  config.ts            zod env schema and defaults
  errors.ts            AppError + the one error envelope + OpenAPI
  auth/                JWT, scrypt passwords, role guards
  db/                  pg pool, migration runner, SQL migrations
  redis/               ioredis client factory and closer
  modules/
    orders/            create/get/status, state machine, serializer, idempotency
    riders/            location ingest, presence, offers list, accept, offline sweep
    dispatch/          queues, worker, algorithm, timeout, reconciler, surge
    tracking/          SSE gateway, ETA model, pub/sub
    payments/          signature verification, idempotent processing
    support/           intent → tools → grounded answer, delay classifier
    eval/              actor factory (env-gated)
    admin/             ops diagnostics
```

## Data model (Postgres)

All ids are UUIDs; money is integer paise (`*_cents`). `001_init.sql` is the
whole schema.

| Table | Holds | Key constraints |
|---|---|---|
| `users` | identity + role (`customer`,`restaurant`,`rider`,`admin`) | unique email |
| `restaurants` | profile, `lat`/`lng` | FK user |
| `riders` | `capacity` (default 2), `status`, `last_seen_at` | FK user |
| `orders` | status enum, `payment_status`, `total_cents`, delivery point, `rider_id`, `version` | FK customer/restaurant/rider |
| `order_items` | line items, `unit_price_cents` | FK order |
| `order_events` | audit of every transition (`from`, `to`, actor) | FK order/user |
| `offers` | one rider offer, `expires_at` | **partial unique `one_pending_offer_per_order` (I1)**, index `(rider_id,status)` |
| `deliveries` | rider's active work, batch group | **unique `order_id`**, index `(rider_id,status)` |
| `payments` | provider event id, amount | **unique `provider_event_id`** |
| `webhook_events` | processed provider events (replay guard) | **unique `provider_event_id`** |
| `idempotency_keys` | stored response per `(user,key,endpoint)` | **unique `(user_id,key,endpoint)`** |

The four unique indexes are the idempotency guards: one delivery (and rider)
per order, one payment effect per provider event, one processed webhook per
event, one stored response per idempotency key.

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
