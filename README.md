# Tomato Live — Autonomous Ops Edition

Order-dispatch and live-tracking platform for a food-delivery marketplace: a
Fastify API plus an async dispatch worker, an H3 hexagonal spatial brain,
Redis GEO rider tracking, SSE live tracking with a decomposed ETA, signed
payment webhooks, grounded AI support, a grounded Ops & Triage agent, a
self-healing state machine (zombie-rider dead-man switch, geo-fenced proof of
delivery, HITL approvals), a Bengaluru city simulator with chaos endpoints,
and a full React web app at `/app/` (landing, customer ordering + live
tracking, kitchen board, rider console, and the Ops God-View) — backed by
Postgres and Redis. The original single-page `/ops` dashboard is still served
for the classic view.

This is the India AI Open - Round 2 - Software Engineer (Backend) submission.

- **Live app:** https://app-production-0d24c6a1.up.railway.app/app/ (root redirects there; `/app/login` has one-click demo seats)
- **API docs:** https://app-production-0d24c6a1.up.railway.app/docs
- **Repo:** https://github.com/Gourav-Shetty/tomato-live

The design document is [`docs/superpowers/specs/2026-12-21-tomato-live-design.md`](docs/superpowers/specs/2026-12-21-tomato-live-design.md),
the Autonomous Ops Edition plan is [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md),
and the reasoning behind the big choices is in [`ARCHITECTURE.md`](ARCHITECTURE.md).
Deployment (Railway) is in [`DEPLOYMENT.md`](DEPLOYMENT.md), and the AI usage
log the brief asks for is in [`AI_USAGE.md`](AI_USAGE.md).

## Stack

Node 24, TypeScript (strict), Fastify 5, Postgres 16, Redis 7, BullMQ,
`h3-js` (H3 hexagonal grid), `@fastify/jwt`, `@fastify/swagger` (OpenAPI at
`/docs`), `@fastify/static`, `@fastify/rate-limit`, `pg`, `ioredis`, `zod`,
`vitest`.

Frontend (`web/`): React 19, Vite 8, TypeScript, Tailwind CSS v4, Motion
(Framer Motion), Three.js with `@react-three/fiber` + `@react-three/drei` (the
hand-built low-poly delivery rider), Leaflet (Ops map), bundled Fraunces /
Manrope / JetBrains Mono variable fonts. The built app is served by Fastify
under `/app/`; `/` redirects there.

One deployable: `src/server.ts` starts the API, the dispatch/timeout workers,
the offline sweeper, the zombie-rider dead-man switch, the outbox relay and
the dispatch reconciler in the same process, so a single container is the
whole application (API + workers + built web app).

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
npm run seed:demo                # optional: 3 more kitchens + menus

# 4. Build the web app and run it
npm --prefix web install
npm run build:web                # emits web/dist, served by Fastify at /app/
npm run build; npm start         # or: npm run dev (API only, use dev:web for HMR)

# 5. Open the app
#    http://localhost:3000/app/   (landing + demo seats)
#    http://localhost:3000/docs   (Swagger UI)
#    http://localhost:3000/ops    (classic God-View)
```

For frontend hot reload, run the API (`npm run dev`) and `npm run dev:web` in
two terminals; Vite serves <http://localhost:5173/app/> and proxies `/api` to
port 3000.

Check it is up:

```powershell
curl.exe http://localhost:3000/healthz     # {"status":"ok"}
```

Interactive API docs: <http://localhost:3000/docs> (OpenAPI JSON at
`/docs/json`). Web app: <http://localhost:3000/app/> (one-click demo seats on
`/app/login`). Classic Ops God-View: <http://localhost:3000/ops>.

## Configuration

Every value is optional in development; the defaults match
[`.env.example`](.env.example). `src/config.ts` validates them with zod at
startup.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port. |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/tomato` | Postgres (source of truth for orders, offers, deliveries, payments, timeline, outbox, proofs, approvals, incidents). |
| `TEST_DATABASE_URL` | `postgres://postgres:postgres@localhost:5432/tomato_test` | Base URL for test databases (tests only; each suite gets its own database). |
| `REDIS_URL` | `redis://localhost:6379` | Redis (GEO index, H3 cells, presence, BullMQ, offer timeouts, SSE pub/sub, outbox stream). |
| `JWT_SECRET` | `dev-secret` | HS256 signing secret. **Set a real one in production:** with `NODE_ENV=production` the server refuses to start while the default is still in use. |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | Payment webhook HMAC secret. The test secret is the brief's. |
| `EVAL_MODE` | `false` | Enables `POST /api/eval/actors`. Set `true` on graded deployments. |
| `OFFER_TIMEOUT_MS` | `30000` | How long a rider has to accept an offer. |
| `PRESENCE_TTL_SEC` | `60` | A rider with no ping for this long is offline. |
| `RATE_LIMIT_GLOBAL_MAX` | `1000` | Requests per window for the global limiter (see below). |
| `RATE_LIMIT_WINDOW_MS` | `60000` | Window for the global limiter. |
| `H3_RESOLUTION` | `8` | H3 cell resolution for the spatial index (~460 m hexagons). |
| `H3_SURGE_ALPHA` | `0.5` | Alpha in the H3 surge formula `1 + alpha * demand / max(supply, 1)`. |
| `DISPATCH_INITIAL_RADIUS_KM` / `DISPATCH_MAX_RADIUS_KM` / `DISPATCH_RADIUS_STEP_KM` | `2` / `10` / `2` | Expanding H3 k-ring dispatch search. |
| `OSRM_URL` | `""` (disabled) | OSRM road-network ETA; empty = straight-line haversine fallback. |
| `OSRM_TIMEOUT_MS` / `ETA_CACHE_TTL_SEC` | `1500` / `60` | OSRM timeout and Redis cache TTL. |
| `JIT_ENABLED` | `true` | JIT hold: a READY order with `promised_at` delays dispatch until the rider should leave. |
| `RETURNING_LOOKAHEAD_SEC` / `RETURNING_MAX_KM` | `120` / `1.5` | Almost-free returning-rider lookahead. |
| `ZOMBIE_SWEEP_MS` | `5000` | Zombie-rider dead-man switch sweep interval. |
| `DELIVERY_GEO_RADIUS_M` / `DELIVERY_GEO_ENFORCE` | `200` / `false` | Geo-fenced proof of delivery; enforce=false records the proof only. |
| `APPROVAL_TTL_SEC` | `300` | HITL approval ticket TTL. |
| `OUTBOX_POLL_MS` | `500` | Transactional outbox relay poll interval. |
| `TEST_HOOKS` | `false` | Enables `POST /api/eval/payments/simulate`. **Refused when `NODE_ENV=production`.** |
| `SIM_ENABLED` | `true` | Enables `/api/sim/*` city simulator + chaos endpoints, and the demo checkout `POST /api/orders/:id/pay` used by the web app. |
| `OPS_UI_ENABLED` | `true` | Serves the `/ops` God-View page and its h3 bundle. |
| `LLM_API_KEY` / `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_MODEL` | `""` | Optional LLM rephrase for support answers (deterministic templates are the default). |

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

`npm run seed` also gives the demo restaurant its menu (Tomato Demo Kitchen).
`npm run seed:demo` (optional, idempotent) adds three more kitchens owned by
the same demo restaurant account — Dosa District, Biryani Bureau and Filter &
Fork — each with a menu, so the customer has a real choice and the kitchen
board has a location switcher. The web app's `/app/login` page has one-click
demo seats for all four accounts.

For scripted grading there is also `POST /api/eval/actors` (only with
`EVAL_MODE=true`), which returns ready-made riders, restaurants and customers
with tokens. Riders are created with a profile row but no Redis GEO entry or
presence key, so a grader must `POST /api/riders/:id/location` for each rider
(as the simulator does) before dispatch can offer that rider an order.

## API summary

All errors use `{"error":{"code","message","details"}}`. Money is integer
paise in the database and exposed as `total` (rupees, 2 dp), `total_cents` and
`currency: "INR"`.

### Contract endpoints (the brief)

| Method | Path | Who | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/register` | anyone | Customer self-registration. |
| `POST` | `/api/auth/login` | anyone | `{email,password}` → `{token,user}`. |
| `GET` | `/api/auth/me` | any role | Current user from the JWT. |
| `POST` | `/api/orders` | customer | Place an order (optional `Idempotency-Key`, optional `promised_at`). |
| `GET` | `/api/orders/:id` | order participants, admin | Order JSON. |
| `POST` | `/api/orders/:id/status` | per transition | `{status, override?}` - the state machine and role rules decide. |
| `GET` | `/api/orders/:id/track` | order participants, admin | SSE stream (also accepts `?token=`). |
| `POST` | `/api/riders/:id/location` | that rider, admin | `{lat,lng}` ping (aliases `latitude`/`longitude`). |
| `GET` | `/api/riders/:id/offers` | that rider, admin | Exactly `{"offers":[{"offer_id","order_id"}]}`. |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | that rider, admin | Atomic accept. |
| `POST` | `/api/payments/webhook` | signed provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. |
| `POST` | `/api/support/ask` | any role (per-order authz) | `{question, order_id?}` → grounded answer. |
| `POST` | `/api/eval/actors` | anyone (EVAL_MODE only) | Create actors with tokens. |
| `GET` | `/healthz` | anyone | Liveness for the platform healthcheck. |
| `GET` | `/docs` | anyone | Swagger UI; `/docs/json` is the OpenAPI document. |

### Autonomous Ops Edition endpoints (additive)

| Method | Path | Who | Purpose |
|---|---|---|---|
| `GET` | `/api/orders/:id/timeline` | order participants, admin | Cursor-paginated audit timeline (`limit`, `cursor`, `kinds`). |
| `GET` | `/api/orders/:id/proof` | order participants, admin | Latest geo-verified proof of delivery. |
| `POST` | `/api/ops/diagnose` | admin | Parallel 7-leg order diagnosis with metrics. |
| `POST` | `/api/ops/agent` | admin | Grounded Ops & Triage agent (read tools + guardrailed actions). |
| `POST` | `/api/ops/classify-delay` | admin | Delay reason classification with evidence. |
| `POST` | `/api/ops/approvals` | admin | Propose a HITL force-cancel ticket (READY/PICKED_UP only). |
| `GET` | `/api/ops/approvals` | admin | List tickets (`?status=pending`). |
| `GET` | `/api/ops/approvals/:id` | admin | Get a ticket. |
| `POST` | `/api/ops/approvals/:id/confirm` | admin | Confirm and execute the cancel once (Redis lock + optimistic check). |
| `POST` | `/api/ops/approvals/:id/reject` | admin | Reject a pending ticket. |
| `GET` | `/api/ops/state` | admin | God-View snapshot: H3 hex surge, riders, orders, invariants. |
| `GET` | `/api/ops/stream` | admin | SSE of the global `ops:live-stream` channel. |
| `POST` | `/api/eval/payments/simulate` | admin / eval actor | `{order_id, outcome: "paid"|"failed"}` - only with `TEST_HOOKS=true`. |
| `POST` | `/api/sim/start` / `stop` / `GET /api/sim/state` | admin | Bengaluru city simulator (virtual riders + paid orders). |
| `POST` | `/api/sim/chaos/race-accept` | admin | 50 concurrent accepts on one offer → 1 winner, 49 × 409. |
| `POST` | `/api/sim/chaos/kill-rider-gps` | admin | Silence a rider mid-order → dead-man switch heals it. |
| `POST` | `/api/sim/chaos/rain-surge` | admin | Flood one H3 cell with orders → surge rises. |
| `POST` | `/api/sim/chaos/spoof-far-delivery` | admin | Attempt a far DELIVERED → 409 GEO_MISMATCH. |
| `GET` | `/ops` | anyone (page) | Classic single-page God-View dashboard (Leaflet + H3 + SSE + chaos buttons). |

### App read models (additive, for the web app)

These routes exist so the React screens load in one round trip. None of the
graded contract endpoints changed shape.

| Method | Path | Who | Purpose |
|---|---|---|---|
| `GET` | `/api/restaurants` | any role | Kitchens with menus (kitchens without a menu are hidden unless they are yours). |
| `GET` | `/api/me/context` | any role | `{user, rider, restaurants}` — display name plus the rider profile (with live presence) or owned kitchens. |
| `GET` | `/api/orders` | any role | Role-scoped order list with items, kitchen, customer, rider, delivery point, payment status and `at_risk` (`?limit=`, `?active=true`). |
| `GET` | `/api/orders/:id/detail` | order participants, admin | The same enriched order for one id; access rules identical to `GET /api/orders/:id`. |
| `POST` | `/api/orders/:id/pay` | owning customer, admin | Demo checkout: settles the order through the real payment transaction (`SIM_ENABLED=true` only). |
| `GET` | `/api/riders/:id/offer-board` | that rider, admin | Pending offers with kitchen, items, drop-off, expiry and pickup/drop distances. The contract `GET /api/riders/:id/offers` still returns exactly `{"offers":[{"offer_id","order_id"}]}`. |

### Order lifecycle

```
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
   |          |          |
   +----------+----------+--> CANCELLED (per the rules in src/modules/orders/stateMachine.ts)
```

`PLACED -> ACCEPTED` requires a successful payment (`402 PAYMENT_REQUIRED`
otherwise). Re-posting the current status is a 200 no-op. `DELIVERED` records
a geo-verified proof of delivery; with `DELIVERY_GEO_ENFORCE=true` a rider
more than `DELIVERY_GEO_RADIUS_M` from the drop-off gets `409 GEO_MISMATCH`
unless the request passes `override: true`.

## Live tracking (SSE)

`GET /api/orders/:id/track` opens a `text/event-stream` (auth header or
`?token=`, since `EventSource` cannot set headers) and sends one frame per
event:

| Event | Data |
|---|---|
| `snapshot` | `{order_id, status, rider, eta_seconds, eta_breakdown}` - first frame on connect; `rider` is `{id,name,online,lat,lng,at}` or `null`. |
| `status` | `{order_id, status, at}` on every committed transition. |
| `rider_location` | `{rider_id, lat, lng, at}` when the assigned rider pings. |
| `eta` | `{order_id, eta_seconds, eta_breakdown, at}` recomputed on pings. |
| `order_at_risk` | `{order_id, rider_id, incident_id, at_risk: true}` when a picked-up rider goes silent. |
| `ping` | `{}` keep-alive every 15 s. |

`eta_breakdown` is `{o2a_seconds, fm_seconds, wt_seconds, lm_seconds, total_seconds, source}`:
the decomposed ETA stitched as `max(O2A + FM, PREP) + LM` (OSRM road durations
when `OSRM_URL` is set, haversine otherwise).

Dispatch/payment events (`offer_created`, `offer_accepted`, `rider_assigned`,
`order_paid`, `zombie_rider_revoked`) travel on the same per-order channel and
are forwarded too. Slow consumers are bounded: each stream keeps at most 16
queued frames, coalescing repeated `status`/`eta`/`rider_location` frames
instead of growing memory.

## Dispatch in one paragraph

When an order is paid and `READY`, the HTTP handler only enqueues a BullMQ job
(with a JIT hold delay when `promised_at` is set). The worker locks the order
row, expands H3 rings outward from the restaurant, ranks online riders with
free capacity by `distance / surge` (surge = live H3 hex demand/supply ratio;
distance = OSRM road duration when configured), considers batch fits and
almost-free returning riders first, inserts one pending offer with a 30 s
expiry, and schedules the timeout job. Accept is one Postgres transaction whose
invariants (I1-I5) make double assignment impossible: the partial unique index
`one_pending_offer_per_order`, rider row locks, the guarded offer update, the
in-transaction `expires_at` check and the re-check of `orders.rider_id`.
`ARCHITECTURE.md` has the details.

## Self-healing & safety

- **Transactional outbox:** every state change stages its event in
  `outbox_events` inside the same transaction; a relay drains it in id order
  to the order/rider channels and the global `ops:live-stream` (a Redis blip
  delays an event instead of losing it).
- **Zombie-rider dead-man switch:** a rider whose 60 s heartbeat expired while
  carrying an order is revoked pre-pickup (delivery cancelled, order
  re-dispatched) or flagged `at_risk` post-pickup (incident + SSE warning +
  HITL force-cancel ticket).
- **Geo-fenced proof of delivery:** the rider's last Redis ping is compared
  with the drop-off when the order is marked DELIVERED; the proof row is
  written in the same transaction.
- **HITL approvals:** risky force-cancels are tickets; confirmation takes a
  per-ticket Redis lock, re-checks the order state, executes once and appends
  a token-free audit line to `logs/approval_audit.jsonl`.
- **Ops agent:** `POST /api/ops/agent` calls real read tools (diagnose,
  timeline, rider telemetry, H3 zone surge, offer cascade) and guardrailed
  action tools (`triggerStalledRiderRedispatch`, `issueSlaDelayCredit`,
  `proposeOpsHitlAction`) whose policy checks run in code before anything
  changes.

## Feature status

| Requirement | Status | Where |
|---|---|---|
| M1 Auth and roles | ✅ JWT HS256, 4 roles, scrypt passwords, error envelope, schema validation | `src/auth/`, `src/modules/auth/` |
| M2 Order state machine | ✅ legal transitions only, role rules, paid gate, idempotent creation | `src/modules/orders/` |
| M3 Rider locations | ✅ Redis GEO + H3 cell index + 60 s presence TTL + offline sweeper | `src/modules/riders/`, `src/modules/dispatch/h3.ts` |
| M4 Dispatch | ✅ BullMQ worker, H3 k-ring expansion, 30 s offers, timeout, retry, DB invariants | `src/modules/dispatch/` |
| M5 Live tracking | ✅ SSE snapshot/status/location/ETA, decomposed ETA, 15 s keep-alive, bounded queues | `src/modules/tracking/` |
| M6 Payments | ✅ signed webhook, 5 min replay window, idempotent effect, payment gate | `src/modules/payments/` |
| M7 AI support | ✅ grounded deterministic tools, optional LLM rephrase, ops delay classifier | `src/modules/support/` |
| G1 Race tests | ✅ parallel accepts, parallel dispatch, capacity, late accept, webhook replay | `tests/dispatch/races.test.ts`, `tests/payments/` |
| G2 Simulator | ✅ 200 orders / 100 moving riders with invariant checks | `scripts/simulate.ts` |
| Bonus: rate limiting | ✅ global + per-rider + auth limits, webhook exempt | `src/app.ts`, `src/modules/riders/routes.ts` |
| Bonus: batching | ✅ second order onto an existing rider route, ETA stop penalty | `src/modules/dispatch/`, `src/modules/tracking/` |
| Bonus: surge-aware assignment | ✅ H3 hex demand/supply ratio ranks candidates | `src/modules/dispatch/h3.ts` |
| Ops: event backbone | ✅ order timeline + transactional outbox + `ops:live-stream` | `src/modules/orders/timeline.ts`, `src/modules/outbox/` |
| Ops: H3 + JIT + OSRM | ✅ H3 hex indexing, k-ring expansion, returning lookahead, OSRM ETA, JIT hold | `src/modules/dispatch/`, `src/modules/tracking/osrm.ts` |
| Ops: self-healing | ✅ zombie-rider dead-man switch, geo-fenced proof, HITL approvals | `src/modules/riders/zombieSweeper.ts`, `src/modules/orders/proof.ts`, `src/modules/approvals/` |
| Ops: agentic AI | ✅ parallel diagnosis + grounded agent with guardrailed actions | `src/modules/ops/` |
| Ops: showstopper | ✅ city simulator, 4 chaos endpoints, `/ops` God-View | `src/modules/sim/`, `public/ops.html` |
| Web app: landing + auth | ✅ editorial landing, 3D delivery rider (Three.js), one-click demo seats, sign in / register | `web/src/pages/Landing.tsx`, `Login.tsx`, `web/src/components/RiderScene.tsx` |
| Web app: customer | ✅ menu + cart, idempotent order placement, demo checkout, live SSE tracking map, decomposed ETA, timeline, proof, concierge, demo conductor | `web/src/pages/CustomerOrder.tsx`, `TrackOrder.tsx`, `web/src/lib/conductor.ts` |
| Web app: kitchen | ✅ live pass board (New → Preparing → Ready → On the road), accept / mark ready, revenue stats, kitchen switcher | `web/src/pages/RestaurantBoard.tsx` |
| Web app: rider | ✅ shift presence + heartbeat, offer cards with countdown, accept, GPS navigation simulation, pickup / deliver with proof | `web/src/pages/RiderConsole.tsx` |
| Web app: Ops God-View | ✅ React port: Leaflet + H3 surge, KPIs, live wire, order timeline + diagnosis, Copilot, HITL approvals, simulator + chaos | `web/src/pages/OpsPage.tsx` |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | API + workers with reload. |
| `npm run dev:web` | Vite dev server for the React app at `http://localhost:5173/app/` (proxies `/api` to 3000). |
| `npm run build` / `npm start` | Compile the API to `dist/` / run `dist/server.js`. |
| `npm run build:web` / `npm run build:all` | Build the React app into `web/dist/` / build API + web. |
| `npm run migrate` | Apply pending SQL migrations. |
| `npm run seed` | Upsert the four demo logins, the demo kitchen and its menu. |
| `npm run seed:demo` | Optional: add three more demo kitchens + menus (idempotent). |
| `npm run seed:e2e` | Deterministic E2E seed + `e2e-seed-manifest.json` (local targets only). |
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

## The web app (`/app/`)

Open <http://localhost:3000/app/>. The landing page has one-click demo seats
(no signup) for the four roles, plus a real sign-in / customer-registration
page at `/app/login`.

| Screen | Path | What it does |
|---|---|---|
| Landing | `/app/` | Editorial hero with a hand-built Three.js delivery rider on a scooter (procedural model, no downloaded assets; the rider leans with your cursor, the road scrolls, the wheels spin; holds still under reduced motion). Four role cards enter the demo seats. |
| Customer order | `/app/customer` | Kitchens and menus from the API, category tabs, cart with quantities, delivery spot, optional promised time (JIT hold), idempotent `POST /api/orders`. |
| Customer orders | `/app/customer/orders` | Role-scoped order history with status, payment and at-risk badges. |
| Live tracking | `/app/customer/orders/:id` | Custom vector Bengaluru map with the restaurant, drop-off, animated route and moving rider; five-step progress; SSE stream (`snapshot`, `status`, `rider_location`, `eta`, `order_paid`); decomposed ETA bar; audit timeline; demo checkout; cancel; geo-proof card; grounded concierge drawer; and a **Demo conductor** that drives the real API as the demo kitchen and rider so one order can go from PLACED to DELIVERED from this screen alone. |
| Kitchen board | `/app/restaurant` | Live pass in four columns (New, Preparing, Ready, On the road), Accept / Mark ready actions, payment gate messaging, today's revenue, recently finished list, kitchen switcher. |
| Rider console | `/app/rider` | Start / end shift (presence heartbeat), offer cards with countdown and distances, one-tap accept, active delivery with route map, GPS navigation simulation that posts real pings, pickup and delivery controls, proof distance toast. |
| Ops God-View | `/app/ops` | React port of the God-View: Leaflet dark map with H3 surge hexagons, riders and orders; KPI strip; live wire from `/api/ops/stream`; order list with timeline and parallel diagnosis; grounded Copilot; HITL approvals; city simulator and the four chaos drills. |

Design notes: warm paper + tomato + ink palette, Fraunces / Manrope /
JetBrains Mono bundled locally, custom SVG icon set (no emoji), Motion for
page/card/drawer transitions, route-level code splitting (Three.js and Leaflet
load only where needed), keyboard-visible focus rings, labelled controls,
reduced-motion support, and responsive layouts down to 390 px. The classic
vanilla-JS God-View remains at `/ops`.

## The classic `/ops` God-View

Open <http://localhost:3000/ops> and sign in with `admin@tomato.test` /
`Admin123!`. The page shows a dark Bengaluru map with live H3 surge hexagons,
moving riders, active orders and routes, a live invariants badge (I1–I5),
the order timeline + decomposed ETA bar, the AI Ops Copilot, HITL approval
buttons, and one-click chaos buttons (50-rider race, kill rider GPS, rain
surge, spoof far delivery). It polls `/api/ops/state` every 3 s and listens to
`/api/ops/stream` (SSE) for live events.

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

The image is a multi-stage `node:24-alpine` build: one stage compiles the API,
a second stage builds the React app (`web/dist`), and the runtime image keeps
production dependencies, `dist/` and `web/dist/` with `node dist/server.js` as
the command. Migrations are a separate step (run `npm run migrate` against the
database), not something the container does at startup.

## Deployment

Railway Free plan: three services (app, Postgres, Redis), `EVAL_MODE=true`,
`WEBHOOK_SECRET=whsec_aiopen_r2_test`, healthcheck `/healthz`. The exact steps,
including the ones still to run, are in [`DEPLOYMENT.md`](DEPLOYMENT.md).

## AI usage

A summary is in the README checklist spirit here; the full log is
[`AI_USAGE.md`](AI_USAGE.md). The runtime "AI support" answers are grounded in
deterministic tool output - an optional LLM may only rephrase, guarded against
changed facts and numbers - so the product never depends on an external model.
The Ops agent is likewise deterministic: a keyword planner picks real read
tools and guardrailed action tools; nothing is invented.

## Project layout

```
src/
  server.ts            bootstraps the API, workers, sweepers, outbox relay, reconciler
  app.ts               Fastify app factory (plugins, routes, rate limits)
  config.ts            env parsing (zod)
  db/                  pg pool + SQL migrations (001-009, incl. menu_items)
  redis/               ioredis client
  auth/                JWT helpers, password hashing, role guards
  modules/
    auth/ orders/ riders/ dispatch/ tracking/ payments/ support/ eval/ admin/
    outbox/ approvals/ ops/ sim/ app/ web/
public/ops.html        classic single-page God-View dashboard
web/                   React 19 + Vite + Tailwind + Motion + Three.js app
  src/pages/           Landing, Login, CustomerOrder, CustomerOrders, TrackOrder,
                       RestaurantBoard, RiderConsole, OpsPage
  src/components/      RiderScene (Three.js), RouteMap (SVG), AppShell, EtaBar,
                       Timeline, SupportDrawer, ui primitives, icons
  src/lib/             api client, types, formatting, geo, hooks, demo conductor
  src/state/           auth + toast providers
scripts/               migrate, seed, seed-demo, seed-e2e, simulator, smoke
tests/                 unit + integration + race + chaos suites
```
