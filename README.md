# 🍅 Tomato Live

**Dinner, dispatched.** The software behind a food-delivery app: a customer orders,
a kitchen cooks, the nearest free rider is offered the job in seconds, and the
customer watches the rider come up the street on a live map with a live ETA.

Built for the **India AI Open · Round 2 · Software Engineer (Backend)** brief.

**Live app:** https://app-production-0d24c6a1.up.railway.app/app/
&nbsp;·&nbsp; **API docs:** https://app-production-0d24c6a1.up.railway.app/docs
&nbsp;·&nbsp; **Repo:** https://github.com/Gourav-Shetty/tomato-live

![Tomato Live landing page](docs/screenshots/landing.jpg)

## What is it, in plain English?

Tomato Live is a small Swiggy/Zomato for one city (Bengaluru). Four kinds of
people use it:

| You are… | You can… |
|---|---|
| **A customer** | browse kitchens and menus, order dinner, pay, and follow your rider on a live map with an ETA that keeps updating |
| **A kitchen** | see paid orders land on a board, accept them, and mark them ready for pickup |
| **A rider** | go on shift, get an offer with a 30-second countdown, accept it, follow the route, pick up and deliver |
| **An operator** | watch the whole city in an Ops God-View: riders, orders, busy surge zones, an AI Copilot, approvals, and stress-test buttons |

The promise underneath is simple: **when food is ready, the nearest free rider
gets an offer within seconds. No order is ever given to two riders, and no
rider is ever given more than they can carry.**

## Try it in 60 seconds

Open **[the live app](https://app-production-0d24c6a1.up.railway.app/app/)**, click
**Order dinner**, and pick the **Customer** demo seat. No signup, no card.
`/app/login` has one-click seats for all four roles:

| Role | Email | Password |
|---|---|---|
| Customer | `customer@tomato.test` | `Customer123!` |
| Restaurant | `restaurant@tomato.test` | `Restaurant123!` |
| Rider | `rider@tomato.test` | `Rider123!` |
| Ops (admin) | `admin@tomato.test` | `Admin123!` |

1. **Customer seat** → pick a kitchen, add a dish to your bag, place the order.
2. On the order page, press **Run the full night** in the Demo conductor card.
   It drives the real kitchen and rider steps through the real API, so one tab
   takes the order from *placed* to *delivered* while the map, ETA, timeline
   and proof of delivery update live.
3. Or do it yourself across seats: place an order as the customer, accept and
   mark it ready on the kitchen board, then start your shift, accept the offer
   and deliver it in the rider console.

## Take the tour

### Pick a seat
One-click demo seats, plus normal sign-in and customer registration.

![Login page](docs/screenshots/login.jpg)

### Order dinner
Kitchens, menus, category tabs, a bag, your delivery spot and an optional
"arrive by" time. Placing an order twice never creates two orders.

![Customer menu and bag](docs/screenshots/customer.jpg)

### Watch it arrive
A custom map of Bengaluru with the kitchen, the drop-off, the route and the
moving rider; a five-step progress bar; a live ETA that updates on every rider
ping; the audit timeline; the payment receipt; proof of delivery; the grounded
concierge; and the **Demo conductor** that can run the whole evening for you.

![Live order tracking after delivery](docs/screenshots/tracking.jpg)

### Run the kitchen
Paid orders arrive in the **New** column; accept them, then mark them **Ready**.
Today's delivered count and revenue are right above the board.

![Kitchen pass board](docs/screenshots/kitchen.jpg)

### Ride the city
Go on shift (the console pings GPS for you), get offers with a countdown and
distances to the kitchen and the door, accept, navigate, pick up and deliver.

![Rider console with a live offer](docs/screenshots/rider.jpg)

### See the whole city (Ops God-View)
Riders, orders and H3 surge hexagons on a live map; KPIs and the invariant
badge; a live wire of events; click any order for its timeline and diagnosis;
an AI Copilot; human-in-the-loop approvals; a city simulator and chaos drills
(50-rider race accept, kill a rider's GPS, rain surge, spoofed far delivery).
The original single-page version of this dashboard still lives at `/ops`.

![Ops God-View](docs/screenshots/ops.jpg)

## Does it meet the brief?

| Brief | Status | Where it lives |
|---|---|---|
| **M1** Auth & roles (customer, restaurant, rider, admin) | ✅ JWT, validated input, one error format | `src/auth/`, `src/modules/auth/` |
| **M2** Order state machine + idempotent creation | ✅ legal moves only, role rules, paid gate, `Idempotency-Key` | `src/modules/orders/` |
| **M3** Rider locations, offline after 60 s | ✅ Redis GEO + presence TTL + offline sweeper | `src/modules/riders/` |
| **M4** Dispatch, safe under concurrency | ✅ queue worker, nearest-first, 30 s offers, no double assignment, capacity respected | `src/modules/dispatch/`, `src/modules/riders/acceptService.ts` |
| **M5** Live tracking with updating ETA | ✅ SSE stream, decomposed ETA, 15 s keep-alive | `src/modules/tracking/` |
| **M6** Signed payment webhook, idempotent | ✅ HMAC check, replay window, payment gate | `src/modules/payments/` |
| **M7** Grounded AI support + delay reasons | ✅ answers only from real order data via tools | `src/modules/support/` |
| **G1** Dispatch race tests | ✅ parallel accepts, parallel dispatch, capacity, late accept, webhook replay | `tests/dispatch/races.test.ts` |
| **G2** Simulator: 200 orders, 100 moving riders | ✅ plus invariant checks | `scripts/simulate.ts` |
| **Bonus** Batching, surge-aware assignment, rate limiting | ✅ 2 orders on one route, H3 demand/supply ranking, tiered limits | `src/modules/dispatch/`, `src/app.ts` |
| **Extras** Ops God-View, self-healing, chaos drills, React app | ✅ timeline + outbox, dead-man switch, geo proof, HITL approvals, simulator, 3D landing, customer/kitchen/rider/ops screens | `src/modules/`, `web/` |

## How it works (in plain English)

1. **Order in.** A customer posts an order; it is stored in Postgres. An
   `Idempotency-Key` makes a double-tap return the same order.
2. **Money in.** The payment provider calls a webhook signed with HMAC. It is
   verified, replayed events are ignored, and the order becomes paid.
3. **Kitchen says ready.** The API does not dispatch inside the request — it
   drops a job on a BullMQ queue (Redis) and answers right away.
4. **Dispatch worker picks a rider.** It locks the order, searches outward in
   H3 hexagon rings from the kitchen, ranks online riders with free capacity
   by distance and local surge, and offers the job to one rider for 30 seconds.
   If nobody accepts, the offer expires and the next rider gets it.
5. **Accept is one transaction.** The offer row, rider row and order row are
   checked under locks; a partial unique index allows only one live offer per
   order. That is why a race of 50 accepts has exactly one winner.
6. **Riders ping every 5 seconds.** Each ping is one small Redis pipeline
   (GEO position + 60 s presence TTL + heartbeat). No database write on the
   hot path. No ping for 60 s → the rider is offline.
7. **Tracking is a live stream.** The customer's browser holds an SSE
   connection and receives rider position, status changes and a recomputed
   ETA (road times from OSRM when configured, straight-line otherwise).
8. **It heals itself.** A rider who goes silent while carrying an order is
   replaced before pickup, or flagged at-risk after pickup for an operator to
   approve a cancel. Delivery records a geo-checked proof.
9. **AI that does not make things up.** Support answers are assembled from
   real tools (order state, rider position, ETA) and the optional LLM may only
   rephrase, never change a status or a number. The Ops Copilot uses the same
   grounded tools, with risky actions turned into approval tickets.

```
 Customer · Kitchen · Rider · Ops  (React app at /app/)
                 │  REST + SSE
                 ▼
          Fastify API  ──────────────►  PostgreSQL (orders, offers, payments, timeline, outbox)
                 │                           ▲
                 ▼                           │
          Redis (GEO positions, presence, queue, pub/sub) ──►  Dispatch worker (BullMQ · H3 rings · 30 s offers)
```

## Tech stack

**Backend:** Node 24, TypeScript, Fastify 5, PostgreSQL 16, Redis 7, BullMQ,
H3 (`h3-js`), Zod, JWT, OpenAPI (Swagger at `/docs`), Vitest.
**Frontend:** React 19, Vite, Tailwind CSS v4, Motion, Three.js
(`@react-three/fiber`, `@react-three/drei` — the 3D rider is built from code,
not a downloaded model), Leaflet for the Ops map, bundled Fraunces / Manrope /
JetBrains Mono fonts.
One container is the whole product: `src/server.ts` starts the API, dispatch
workers and sweepers in one process and also serves the built web app.

## Run it on your computer

You need **Node 24+** and **Docker** (for Postgres and Redis).

```powershell
docker compose up -d postgres redis
npm install
Copy-Item .env.example .env        # bash: cp .env.example .env
npm run migrate                    # create tables
npm run seed                       # demo logins + demo kitchen + menu
npm run seed:demo                  # optional: 3 more kitchens
npm --prefix web install
npm run build:web                  # build the React app into web/dist
npm run build; npm start           # API + workers + web app on :3000
```

Open <http://localhost:3000/app/> (the same four demo seats), API docs at
<http://localhost:3000/docs>, classic Ops dashboard at
<http://localhost:3000/ops>. Check it is alive with
`curl.exe http://localhost:3000/healthz`.

For frontend hot reload, run `npm run dev` and `npm run dev:web` in two
terminals and open <http://localhost:5173/app/>.

## Configuration

Everything has a sensible default in development; see
[`.env.example`](.env.example) for the full annotated list. The ones that
matter most:

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | HTTP port (Railway injects its own). |
| `DATABASE_URL` | local Postgres | The source of truth for orders, offers, payments, timeline. |
| `REDIS_URL` | local Redis | Rider positions, presence, queue, timeouts, live channels. |
| `JWT_SECRET` | `dev-secret` | Signing key. **Production refuses to start with the default.** |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC secret for the payment webhook (the brief's test secret). |
| `EVAL_MODE` | `false` | Turns on `POST /api/eval/actors` for automated grading. **Set `true` on the graded deployment.** |
| `OFFER_TIMEOUT_MS` | `30000` | How long a rider has to accept an offer. |
| `PRESENCE_TTL_SEC` | `60` | A rider silent for this long goes offline. |
| `SIM_ENABLED` | `true` | City simulator, chaos endpoints and the web app's demo checkout. |
| `TEST_HOOKS` | `false` | Test-only payment simulation; refused in production. |

## API (especially for the automated tests)

All errors have one shape: `{"error":{"code","message","details"}}`. Money is
stored as integer paise and shown as `total` (rupees), `total_cents` and
`currency: "INR"`. Interactive docs are at `/docs`, the OpenAPI JSON at
`/docs/json`.

| Method | Path | Who | What |
|---|---|---|---|
| `POST` | `/api/auth/register` | anyone | Customer registration. |
| `POST` | `/api/auth/login` | anyone | `{email,password}` → `{token,user}`. |
| `GET` | `/api/auth/me` | any role | Current user. |
| `POST` | `/api/orders` | customer | Place an order (optional `Idempotency-Key`, optional `promised_at`). |
| `GET` | `/api/orders/:id` | order participants, admin | Order JSON (`id`, `status`, `total`, …). |
| `POST` | `/api/orders/:id/status` | whoever the transition allows | `{status, override?}` — state machine and role rules decide. |
| `GET` | `/api/orders/:id/track` | order participants, admin | SSE stream (header or `?token=`). |
| `POST` | `/api/riders/:id/location` | that rider, admin | `{lat,lng}` ping (`latitude`/`longitude` also accepted). |
| `GET` | `/api/riders/:id/offers` | that rider, admin | Exactly `{"offers":[{"offer_id","order_id"}]}`. |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | that rider, admin | Atomic accept. |
| `POST` | `/api/payments/webhook` | signed provider | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. |
| `POST` | `/api/support/ask` | any role (per-order access check) | `{question, order_id?}` → grounded answer. |
| `POST` | `/api/eval/actors` | anyone, `EVAL_MODE=true` only | `{riders, restaurants, customers, near, rider_capacity}` → actors with tokens. |
| `GET` | `/healthz` · `/docs` | anyone | Liveness · Swagger UI. |

**Notes for test harnesses**

- Eval riders get a profile but no position yet — send one
  `POST /api/riders/:id/location` per rider (as `scripts/simulate.ts` does)
  before expecting dispatch to offer them an order.
- Order lifecycle: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, with
  cancellation rules in `src/modules/orders/stateMachine.ts`.
  `PLACED → ACCEPTED` needs a successful payment (`402 PAYMENT_REQUIRED`
  otherwise); re-posting the current status is a 200 no-op.
- `GET /api/orders/:id/track` sends named SSE frames: `snapshot` (first
  frame: `{order_id,status,rider,eta_seconds,eta_breakdown}`), `status`,
  `rider_location`, `eta`, `order_at_risk`, and a `ping` keep-alive every 15 s.
- `GET /api/orders/:id/timeline`, `/api/ops/*`, `/api/sim/*` and the web
  app's read models (`/api/restaurants`, `/api/me/context`, `/api/orders`,
  `/api/orders/:id/detail`, `/api/orders/:id/pay`,
  `/api/riders/:id/offer-board`) are additive extras documented in `/docs`.
  None of the contract routes above changed shape.

## Verification

- **Tests:** 392 tests in 40 files pass (`npm test`) — unit, integration,
  dispatch races, payment replay/forgery, SSE, AI support, ops and chaos.
- **Contract smoke:** `scripts/smoke.ts` → **12/12 PASS** against the live URL.
- **Load simulation (live URL):** 100 riders, 300 orders, 120 s →
  300/300 orders dispatched, p50 dispatch **845 ms**, p95 **1.6 s**,
  **0 double assignments** (checked in the API and in Postgres),
  **0 capacity violations**, 0 ping/status/delivery failures.
- **Browser pass:** 1440×900 and 390×844 — landing, seats, ordering, live
  tracking, demo conductor to delivered with proof, kitchen, rider, Ops.
- **Docker:** `docker build -t tomato-live .` builds one image that serves
  `/healthz`, `/app/`, `/ops` and `/docs`.

## Scripts

| Command | Does |
|---|---|
| `npm run dev` / `npm run dev:web` | API with reload / Vite dev server for the UI. |
| `npm run build` / `npm start` | Compile the API / run it. |
| `npm run build:web` / `npm run build:all` | Build the UI / build both. |
| `npm run migrate` / `npm run seed` / `npm run seed:demo` | Tables / demo logins + menu / three more kitchens. |
| `npm test` | Full test suite (needs local Postgres + Redis). |
| `npx tsx scripts/smoke.ts --base-url <url>` | End-to-end contract checks against a running server. |
| `npx tsx scripts/simulate.ts --base-url <url> --orders 300 --riders 100 --duration 120` | City load test; prints `SIMULATION_SUMMARY`, exits 1 if an invariant breaks. |

## AI usage log

| Tool | What it did | How it was checked |
|---|---|---|
| AI coding agent (implementer) | Wrote the backend, tests, scripts and React app task by task from a written plan. | Each task ran `tsc` and the vitest suite; results were recorded in the task report. |
| AI coding agent (independent reviewer) | Read every diff cold in a fresh context and raised findings; the implementer fixed the Important ones before commit. | Owner-approved decisions D1–D16 in the design spec, not agent improvisation. |
| Optional LLM rephrase (runtime) | Can reword an **already-built** support answer if `LLM_PROVIDER` and `LLM_API_KEY` are set. Off by default. | A deterministic guard rejects any rephrase that changes a status word or a number; the template is the fallback. |

Nothing in dispatch, payments, tracking or the factual part of support answers is
AI-generated at runtime — the support answer is assembled from real tool output
(`getOrderStatus`, `getRiderLocation`, `getEta`, `getDelayReason`). Secrets, the
GitHub repo, Railway and the final submission were the owner's, done by hand.
The full log — including the Autonomous Ops pass and the web app pass — is in
[`AI_USAGE.md`](AI_USAGE.md).

## Project layout

```
src/
  server.ts          starts the API, dispatch workers and sweepers
  app.ts             Fastify app (plugins, routes, rate limits)
  modules/
    auth/ orders/ riders/ dispatch/ tracking/ payments/ support/ eval/
    outbox/ approvals/ ops/ sim/ app/ web/
  db/migrations/     SQL migrations 001–009
public/ops.html      classic single-page Ops dashboard
web/                 React + Vite + Tailwind + Motion + Three.js app
  src/pages/         Landing, Login, CustomerOrder, CustomerOrders, TrackOrder,
                     RestaurantBoard, RiderConsole, OpsPage
docs/screenshots/    the pictures in this README
scripts/             migrate, seed, seed-demo, simulator, smoke
tests/               unit, integration, race and chaos suites
```

## More docs

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — diagram, data model, dispatch
  invariants, scaling notes, trade-offs.
- [`DEPLOYMENT.md`](DEPLOYMENT.md) — how the live Railway deployment is set up.
- [`AI_USAGE.md`](AI_USAGE.md) — the AI usage log.
- [`HANDOFF.md`](HANDOFF.md) — what was built and how it was verified.
