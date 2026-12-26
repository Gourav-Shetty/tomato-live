# Project Handoff: Tomato Live Backend

## 1. Where the code lives

| Item | Path / value |
|------|--------------|
| **Working directory** | `C:\Users\unusu\tomato-live` |
| **Git branch** | `main` (feature branch merged and deleted) |
| **Last commit** | `ece9547 fix: close final whole-branch review findings` |
| **Remote** | None configured yet — no GitHub repo exists yet |
| **Test result** | **327 / 327 passing** (verified on the merged tree with Docker Desktop running) |
| **Docker Desktop** | Required for tests; containers `tomato-live-postgres-1` and `tomato-live-redis-1` started via `docker compose up -d` |

---

## 2. What was built (all mandatory + bonus work)

**Tomato Live** — the backend for Round 2 of the India AI Open "Software Engineer (Backend)" track. Solo, 5-day build with a live link due by Sun 27 Dec 23:59 IST.

### Stack (final, approved)
- Node 24 + TypeScript (strict) + Fastify
- Postgres 16 (source of truth), Redis 7 (GEO index, presence TTLs, BullMQ queue, pub/sub)
- BullMQ for the async dispatch worker; `@fastify/jwt` (HS256); `@fastify/swagger` for `/docs`; `@fastify/rate-limit`
- Docker Compose for local infra; multi-stage `Dockerfile` running `dist/server.js`
- vitest for tests

### Fixed contract (matches the brief exactly)
```
POST /api/orders              (Idempotency-Key header → order JSON: id, status, total, total_cents, currency)
POST /api/orders/:id/status   (PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED + cancellation rules)
POST /api/riders/:id/location (Redis GEO + 60s presence TTL)
POST /api/riders/:id/offers/:offerId/accept
GET  /api/orders/:id
GET  /api/orders/:id/track    (SSE)
GET  /api/riders/:id/offers   (exactly {"offers":[{"offer_id","order_id"}]})
POST /api/payments/webhook    (HMAC-SHA256 over "t.rawBody", secret whsec_aiopen_r2_test)
POST /api/eval/actors         (env-gated; exact response shape)
GET  /docs                    (OpenAPI UI)
```

### Mandatory features (M1–M7) — all implemented and tested
- **M1 Auth/roles:** JWT HS256 access tokens with `role` claim (`customer`, `restaurant`, `rider`, `admin`), object-level authorization, consistent `{"error":{"code","message","details"}}` envelope.
- **M2 State machine:** Only legal transitions accepted; idempotent order creation via `Idempotency-Key` hash + unique index; PLACED→ACCEPTED gated on payment.
- **M3 Rider locations:** One Redis pipeline per ping (GEOADD + SET EX 60 + ZADD); offline sweeper marks riders offline after 60s silent; presence TTL is the source of truth for dispatch.
- **M4 Dispatch:** BullMQ queue worker (never inside the HTTP request), nearest-rider GEO search, 30s offer timeout, re-dispatch, acceptance transaction with row locks enforcing I1–I5 (one pending offer per order via partial unique index, rider never exceeds capacity, one accept per offer, expiry checked in-transaction, order re-checked under lock). Proven safe under concurrency via barrier race tests (same-offer ×10, dispatch ×3, capacity-1 parallel accepts).
- **M5 Live tracking:** SSE `/track` with `snapshot`/`status`/`rider_location`/`eta`/`ping` events, bounded coalescing write queue, backpressure, 15s heartbeat, cleanup on close. ETA recomputed on every ping (haversine + speed model + buffers; batch penalty for batched orders).
- **M6 Payments:** Raw-body webhook parser scoped to the webhook route only; length-guarded constant-time HMAC compare; 300s replay window; idempotent event processing (`ON CONFLICT DO NOTHING`); payment gate blocks ACCEPTED and dispatch until paid.
- **M7 AI support:** `POST /api/support/ask` with deterministic intent parsing → real tools (`getOrderStatus`, `getRiderLocation`, `getEta`, `getDelayReason`) → template answer, never inventing a status; optional LLM rephrase only rewords facts (strict number/status/fact guard, off by default in tests); `/api/ops/classify-delay` for ops.

### Bonus features (all three)
- **Rate limiting:** global 1000/min per IP keyed by authenticated principal (JWT `sub`), rider location 10/s keyed by rider id, webhook exempt, auth modestly limited.
- **Order batching:** dispatch offers a second nearby order to a rider with an active delivery (route fit ≤1.5km, detour ≤2km); `batch_group_id` assigned at accept; capacity enforced at accept; ETA includes 180s per extra stop in both live events and the SSE snapshot.
- **Surge-aware assignment:** `computeSurge` = last-5-min orders / online riders per deterministic grid cell, clamped [1, 2.5], cached 30s; `rankCandidate = distance / surge`; `surge` field exposed in order JSON.

### Good-to-haves
- **G1 Race tests:** `tests/dispatch/races.test.ts` — barrier at connection acquisition; proves no double assignment and no capacity violation.
- **G2 Simulator:** `scripts/simulate.ts` — 200 orders / 100 riders, pays every order via signed webhook, moves riders, polls offers, asserts `double_assignments: 0` and `capacity_violations: 0` (verified on a full run).

### Supporting files
- `README.md` — setup, env vars, test logins, feature status table, AI usage log
- `ARCHITECTURE.md` — diagram, data model, trade-offs
- `DEPLOYMENT.md` — exact Railway Free steps (3 services: app + Postgres + Redis; env vars to set)
- `AI_USAGE.md` — AI tool usage disclosure
- `.env.example` — placeholder env vars (no secrets committed)
- `docker-compose.yml` — Postgres 16 + Redis 7 locally

---

## 3. Progress / status

**The build is complete.** Every planned task (26 planned + 2 inserted follow-ups: Task 23b delivery lifecycle, Task 26b final fix wave) is implemented, reviewed via subagent-driven-development, and merged to `main`.

- Whole-branch review: *"Ready to merge" with fixes* — all fixes applied and verified (327 tests green).
- Full suite runs green on the merged tree with Docker Desktop up.
- 12/12 live smoke checks pass (`scripts/smoke.ts --base-url http://localhost:3000`).

The only remaining work before submission is the owner-side deployment:

| Step | Status |
|------|--------|
| Code written, tested, merged | ✅ Done |
| Public GitHub repo created | ⏳ Owner-only |
| Push code | ⏳ Owner-only |
| Railway Free project + Postgres + Redis | ⏳ Owner-only |
| Deploy live link | ⏳ Owner-only |
| Set env vars (see below) | ⏳ Owner-only |
| Verify live link in incognito | ⏳ Owner-only |
| Submit links by Sun 27 Dec 23:59 IST | ⏳ Owner-only |

---

## 4. Next steps for the new agent

### If the owner wants you to deploy now:

1. **Create the GitHub repo** (must be public, created after 21 Dec per the rules).
2. **Push this code** from `C:\Users\unusu\tomato-live`.
3. **Railway Free plan:** create project, add Postgres and Redis (3 services total — exactly the Free plan limit), deploy via `railway up` or dashboard.
4. **Set env vars** on the deployment:
   - `DATABASE_URL` (Railway provides)
   - `REDIS_URL` (Railway provides)
   - `JWT_SECRET` (a strong random secret — **do not reuse `dev-secret`**; production guard now throws if `NODE_ENV=production` with the default)
   - `WEBHOOK_SECRET=whsec_aiopen_r2_test` (required for the grader's signed webhooks)
   - `EVAL_MODE=true` (enables `/api/eval/actors`)
   - `PUBLIC_BASE_URL=<your railway.app domain>`
5. **Run `npm run migrate`** against the deployed Postgres, then `npm run seed` for demo logins.
6. **Verify** `scripts/smoke.ts --base-url https://<your-app>.railway.app` — 12/12 checks should PASS.
7. **Submit** the GitHub repo link and live URL before Sun 27 Dec 23:59 IST.

### Demo logins (seeded by `scripts/seed.ts`)
| Role | Email | Password |
|------|-------|----------|
| Admin | `admin@tomato.test` | `Admin123!` |
| Customer | `customer@tomato.test` | `Customer123!` |
| Restaurant | `restaurant@tomato.test` | `Restaurant123!` |
| Rider | `rider@tomato.test` | `Rider123!` |

### Local development commands
```bash
cd C:\Users\unusu\tomato-live
docker compose up -d          # start Postgres + Redis
npm run migrate               # apply schema
npm run seed                  # create demo users/riders/restaurants
npm test                      # 327 tests
npm run dev                   # start Fastify on :3000
npm test -- actors            # eval hook
npm test -- races             # dispatch concurrency tests
npx tsx scripts/simulate.ts   # 200 orders / 100 riders simulator
```

---

## 5. Key decisions and rulings (the "why")

These were all made during the build and recorded in `docs/superpowers/specs/2026-12-21-tomato-live-design.md` and `docs/superpowers/plans/2026-12-22-tomato-live-backend.md`:

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Stack | TypeScript + Fastify | One language, native async, BullMQ queue with delayed jobs |
| Hosting | Railway Free (3 services) | Always-on container; Vercel functions can't sustain SSE + worker |
| Realtime | SSE (not WebSocket) | Simpler contract, proxy-safe, curl-testable |
| Data store | Postgres + Redis hybrid | Postgres is source of truth; Redis gives O(log n) nearest-rider + TTLs |
| Double assignment | DB constraints + row locks (never Redis-only) | Easy to defend in the walkthrough |
| Late accept | 409 OFFER_EXPIRED (checked in-transaction) | Deterministic, no two-accept window |
| Payment gate | ACCEPTED + dispatch (both blocked until paid) | Matches "only accept after payment succeeds" |
| AI support | Deterministic tools; optional LLM rephrase | Grounded; never depends on an API key in tests |
| Offer timeout | 30s (from brief) | Default capacity 2 (from eval hook payload) |
| Auth | JWT HS256, 7-day expiry | Stateless; explainable in walkthrough |
| `total` | Rupee number + `total_cents` + `currency:"INR"` | Lenient webhook amount matching |

---

## 6. File structure (top level)

```
tomato-live/
├── .env.example
├── .gitignore
├── .dockerignore
├── AI_USAGE.md
├── ARCHITECTURE.md
├── DEPLOYMENT.md
├── Dockerfile
├── README.md
├── HANDOFF.md
├── docker-compose.yml
├── package.json
├── package-lock.json
├── tsconfig.json
├── vitest.config.ts
├── scripts/
│   ├── migrate.ts
│   ├── seed.ts
│   ├── simulate.ts      (G2 simulator)
│   └── smoke.ts         (live-link smoke checks)
├── src/
│   ├── app.ts
│   ├── config.ts
│   ├── server.ts
│   ├── errors.ts
│   ├── auth/            (password.ts, guards.ts)
│   ├── db/              (pool.ts, migrate.ts, migrations/001_init.sql)
│   ├── redis/client.ts
│   ├── modules/
│   │   ├── admin/routes.ts
│   │   ├── auth/
│   │   ├── dispatch/    (queue.ts, dispatchService.ts, reconciler.ts, surge.ts, timeoutService.ts, worker.ts)
│   │   ├── eval/
│   │   ├── orders/      (routes.ts, serializer.ts, service.ts, stateMachine.ts, statusService.ts)
│   │   ├── payments/    (routes.ts, service.ts, signature.ts)
│   │   ├── riders/      (routes.ts, acceptService.ts, locationService.ts, offersService.ts, offlineSweeper.ts, presence.ts)
│   │   ├── support/     (delayClassifier.ts, routes.ts, service.ts, tools.ts)
│   │   └── tracking/    (eta.ts, pubsub.ts, sse.ts)
│   └── ...
└── tests/               (28 test files, 327 tests)
```

---

## 7. If the new agent needs to ask the owner anything

These are the only things that genuinely require owner input — everything else is decided and built:

1. **GitHub repo creation and push** — owner's GitHub account.
2. **Railway deploy and domain** — owner's Railway account/Free plan.
3. **Live link uptime until 31 Jan** — owner must keep the Railway app running.
4. **Submission links** — owner must submit via the AccioJob portal before 27 Dec 23:59 IST.

Everything else — code, architecture, tests, docs, the rate-limit fix so the grader's 100-rider simulator isn't throttled, the delivery lifecycle so rider capacity releases — is finished and green on `main`.

---

## 8. Autonomous Ops Edition (second build pass)

On 26 Dec the owner asked for the "No-Shortcuts" upgrade on top of the finished
backend. It is implemented, tested and committed on `main`. The plan is
[`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md).

### What was added

| Milestone | What | Where |
|---|---|---|
| M0 | `h3-js` dependency, config knobs, migrations 002–008 | `src/config.ts`, `src/db/migrations/` |
| M1 | Order timeline (`GET /api/orders/:id/timeline`) + transactional outbox relay → `ops:live-stream` | `src/modules/orders/timeline.ts`, `src/modules/outbox/outbox.ts` |
| M2 | H3 res-8 rider/demand indexing, live hex surge, k-ring candidate expansion, returning-rider lookahead, OSRM decomposed ETA, JIT hold (`promised_at`) | `src/modules/dispatch/h3.ts`, `dispatchService.ts`, `src/modules/tracking/osrm.ts`, `eta.ts` |
| M3 | Zombie-rider dead-man switch, geo-fenced `delivery_proofs` (`GET /api/orders/:id/proof`), HITL `approvals` (`/api/ops/approvals*`), payment test hook (`/api/eval/payments/simulate`), `scripts/seed-e2e.ts` | `src/modules/riders/zombieSweeper.ts`, `src/modules/orders/proof.ts`, `src/modules/approvals/manager.ts` |
| M4 | Parallel 7-leg diagnosis (`POST /api/ops/diagnose`) + grounded Ops agent (`POST /api/ops/agent`) with guardrailed actions | `src/modules/ops/diagnose.ts`, `agent.ts` |
| M5 | Bengaluru city simulator + 4 chaos endpoints (`/api/sim/*`), `/ops` God-View page, `/api/ops/state`, `/api/ops/stream` | `src/modules/sim/citySimulator.ts`, `public/ops.html`, `src/modules/ops/opsView.ts` |

### How to demo it

1. `npm run migrate` (applies 002–008) and `npm run seed`.
2. `npm run dev` (or `npm run build; npm start`).
3. Open `http://localhost:3000/ops`, sign in as `admin@tomato.test` / `Admin123!`.
4. Click **Start City Sim** (20 riders, 40 orders), then the chaos buttons:
   50-Rider Race, Kill Rider GPS, Rain Surge, Spoof Far Delivery.
5. The AI Copilot tab asks `/api/ops/agent`; HITL tab lists pending approvals.

### Verification at handover

- `npm test`: 38 files, 381 tests passing.
- `scripts/smoke.ts`: 12/12 PASS against a local server.
- `scripts/simulate.ts --orders 20 --riders 10 --duration 15`: `ok: true`,
  20/20 assigned, 0 rejected accepts, 0 double assignments, 0 capacity violations.
- `/ops` page served (27 KB), `/api/ops/state` returns 19 H3 hexes and
  invariants `{double_assignments: 0, capacity_violations: 0, ok: true}`.
- Chaos verified live: race-accept 1×200 / 49×409 / PASS; rain surge 1.5x →
  2.5x; kill-rider-gps revoked; spoof-far-delivery 409 GEO_MISMATCH at 1223 m.

### Note for deployment

The new env vars all have safe defaults (see `.env.example`). On Railway set
`EVAL_MODE=true`, `WEBHOOK_SECRET=whsec_aiopen_r2_test`, a real `JWT_SECRET`;
`SIM_ENABLED` and `OPS_UI_ENABLED` default to `true` so `/ops` and the chaos
endpoints work out of the box. `TEST_HOOKS` must stay off in production (the
config refuses it).

---

## 9. Web app (third build pass)

On 26 Dec the owner asked for a full, working, modern frontend. It is built,
verified in a real browser and committed on `main`.

### What was added

| Area | What | Where |
|---|---|---|
| Serving | Fastify serves the built React app at `/app/`; `/` redirects; SPA fallback; Docker builds `web/dist` | `src/modules/web/routes.ts`, `Dockerfile` |
| Read models | Kitchens + menus, `/api/me/context`, role-scoped `/api/orders`, `/api/orders/:id/detail`, `/api/riders/:id/offer-board`, demo checkout `/api/orders/:id/pay` | `src/modules/app/routes.ts` |
| Menu data | `menu_items` migration, demo kitchen menu in `seed`, optional 3 more kitchens in `seed:demo` | `src/db/migrations/009_menu_items.sql`, `scripts/demoMenu.ts`, `scripts/seed-demo.ts` |
| Landing + auth | Editorial landing, procedural Three.js delivery rider, role cards, one-click demo seats, sign in / register | `web/src/pages/Landing.tsx`, `Login.tsx`, `web/src/components/RiderScene.tsx` |
| Customer | Menu + cart, idempotent order, live SSE tracking map, ETA bar, timeline, payment, proof, concierge, demo conductor | `web/src/pages/CustomerOrder.tsx`, `TrackOrder.tsx`, `web/src/lib/conductor.ts` |
| Kitchen | Live pass board, accept / mark ready, revenue stats, kitchen switcher | `web/src/pages/RestaurantBoard.tsx` |
| Rider | Shift presence + heartbeat, offers with countdown, accept, GPS navigation simulation, pickup / deliver | `web/src/pages/RiderConsole.tsx` |
| Ops | React God-View: Leaflet + H3, KPIs, live wire, timeline + diagnosis, Copilot, approvals, simulator + chaos | `web/src/pages/OpsPage.tsx` |

### How to demo it

1. `npm run migrate`, `npm run seed`, `npm run seed:demo` (optional).
2. `npm --prefix web install`, `npm run build:web`, `npm run build`, `npm start`.
3. Open `http://localhost:3000/app/`. Click **Order dinner** (demo customer).
4. Add dishes, place the order, then click **Run the full night** in the Demo
   conductor card. The order pays, is accepted, packed, offered, accepted,
   picked up, tracked to the door and delivered with geo proof — all through
   the real API.
5. Open `/app/login` for the other demo seats: Kitchen, Rider, Ops. The Ops
   seat has the simulator, chaos drills, Copilot and approvals.

### Verification at handover

- `npm --prefix web run build`: clean (entry ~132 KB gzipped; Three.js and
  Leaflet split into lazy chunks).
- Browser pass at 1440x900 and 390x844: landing, login, customer order, live
  tracking, demo conductor to DELIVERED, kitchen accept/ready, rider
  shift/offer/accept/navigate/pickup/deliver, Ops simulator + Copilot +
  approvals, mobile drawer and mobile Ops; no console errors on the final pass.
- Backend: `npm run build` clean; full vitest suite re-run after the additive
  routes: **39 files, 385 tests passing**, plus `tests/app/appRoutes.test.ts`
  (6 tests) for the new read models — **40 files, 391 tests** in total.
- Contract smoke: `scripts/smoke.ts` against the local server with
  `EVAL_MODE=true`: **12/12 PASS**.
- Docker: `docker build -t tomato-live:web-test .` succeeds (331 MB image);
  the container answers `/healthz`, `/app/`, `/app/ops` (SPA fallback) and
  `/docs/json`.
- Note: the demo conductor works best with the simulator idle. A busy demo
  rider may hold another offer or be at capacity; the Rider console can finish
  that delivery first.
