# Tomato Live — Autonomous Ops Edition: Implementation Plan (No-Shortcuts)

**Audience:** the coding agent working in `C:\Users\unusu\tomato-live`.
**Status:** replaces the conservative Phase 0–3 brief (`AGENT_IMPLEMENTATION_BRIEF.md`) with the full
"Unified Blueprint": H3 hex spatial brain, JIT dispatch, OSRM decomposed ETA, transactional outbox,
zombie-rider dead-man switch, geo-fenced proof of delivery, HITL approvals, grounded agentic AI,
a live city simulator with chaos injection, and the single-page `/ops` God-View.

**Ground rules:** the existing API contract, error envelope, money in paise, JWT roles, rate limits,
SSE event names, and invariants I1–I5 stay intact. Everything new is **additive**. Migrations are
new numbered files (`002_…` onward); `001_init.sql` is never edited. Every new env var goes in
`src/config.ts` + `.env.example` with a default that keeps existing behaviour. `npm run build` and
`npm test` must stay green after every milestone.

---

## 0. Milestones at a glance

| # | Milestone | What it delivers |
|---|---|---|
| M0 | Foundation | `h3-js` dependency, config knobs, migrations 002–007 |
| M1 | Event backbone | `order_timeline_events` + `outbox_events` + `OutboxRelay` → `ops:live-stream`; `GET /api/orders/:id/timeline` |
| M2 | H3 + Routing Brain | H3 res-8 rider/demand indexing, live hex surge, k-ring candidate expansion, almost-free rider lookahead, OSRM cached decomposed ETA, JIT delayed BullMQ hold |
| M3 | Self-Healing & Safety | Zombie-rider dead-man switch, geo-fenced `delivery_proofs`, Redis-locked HITL `approvals`, payment test hook, deterministic e2e seed |
| M4 | Grounded Agentic AI | Parallel `diagnoseOrder`, Ops/Customer agent with read tools + guardrailed policy actions + HITL escalation, `POST /api/ops/agent` |
| M5 | Showstopper | Bengaluru city simulator (150 riders), 4 chaos endpoints, `/ops` God-View (Leaflet + H3 hexes + SSE + chaos buttons) |

---

## 1. Config (`src/config.ts`, `.env.example`)

| Env var | Type | Default | Used by |
|---|---|---|---|
| `DISPATCH_INITIAL_RADIUS_KM` | float ≥ 0.1 | `2` | k-ring expansion start |
| `DISPATCH_MAX_RADIUS_KM` | float ≥ 0.1 | `10` | k-ring expansion cap |
| `DISPATCH_RADIUS_STEP_KM` | float ≥ 0.1 | `2` | radius step (maps to ring k) |
| `OSRM_URL` | string | `""` (disabled) | OSRM road ETA |
| `OSRM_TIMEOUT_MS` | int ≥ 100 | `1500` | OSRM timeout |
| `ETA_CACHE_TTL_SEC` | int ≥ 1 | `60` | OSRM cache |
| `TEST_HOOKS` | bool | `false` | payment simulate hook (refused in production) |
| `DELIVERY_GEO_RADIUS_M` | int ≥ 1 | `200` | geo-fenced proof |
| `DELIVERY_GEO_ENFORCE` | bool | `false` | reject far DELIVERED |
| `APPROVAL_TTL_SEC` | int ≥ 1 | `300` | HITL ticket TTL |
| `OUTBOX_POLL_MS` | int ≥ 50 | `500` | outbox relay poll |
| `JIT_ENABLED` | bool | `true` | JIT hold when `promised_at` set |
| `RETURNING_LOOKAHEAD_SEC` | int ≥ 0 | `120` | returning-rider lookahead |
| `RETURNING_MAX_KM` | float ≥ 0 | `1.5` | returning-rider lookahead |
| `H3_RESOLUTION` | int 5..12 | `8` | H3 cell resolution |
| `H3_SURGE_ALPHA` | float ≥ 0 | `0.5` | H3 surge formula |
| `ZOMBIE_SWEEP_MS` | int ≥ 1000 | `5000` | dead-man switch interval |
| `SIM_ENABLED` | bool | `true` | `/api/sim/*` chaos + simulator |
| `OPS_UI_ENABLED` | bool | `true` | `/ops` God-View |
| `LLM_API_KEY` / `LLM_PROVIDER` / `LLM_BASE_URL` / `LLM_MODEL` | string | `""` | optional LLM rephrase/planner |

Production guard: `NODE_ENV=production && TEST_HOOKS` → throw at startup.

---

## 2. Migrations

| File | Contents |
|---|---|
| `002_order_timeline.sql` | `order_timeline_events (id bigserial, order_id, sequence, kind, payload jsonb, created_at, UNIQUE(order_id, sequence))` + cursor index |
| `003_outbox.sql` | `outbox_events (id bigserial, event_id text UNIQUE, topic, payload jsonb, created_at, published_at, attempts, last_error)` + partial index on unpublished id |
| `004_delivery_proofs.sql` | `delivery_proofs (id, order_id, delivery_id, rider_id, lat, lng, distance_m, geo_match, radius_m, flags jsonb, captured_at)` |
| `005_approvals.sql` | `approvals (id text pk, action, order_id, proposed_by, status, before_state, after_state, reason, decision_reason, execution_message, created_at, expires_at, decided_at)` |
| `006_order_promised_at.sql` | `ALTER TABLE orders ADD COLUMN promised_at timestamptz` |
| `007_ops_incidents.sql` | `orders.at_risk bool`, `orders.jit_hold_until timestamptz`, `incidents`, `sla_credits` |

---

## 3. Milestone 1 — Event backbone

### 3.1 Timeline (`src/modules/orders/timeline.ts`)

- `appendTimelineEvent(client, orderId, kind, payload)` — inside the caller's transaction:
  `INSERT ... SELECT $1, COALESCE(MAX(sequence),0)+1, $2, $3 FROM order_timeline_events WHERE order_id=$1`
  wrapped in a `SAVEPOINT` so a `23505` can be retried (up to 3 times).
- `listTimelineEvents(db, orderId, {limit, cursor, kinds})` — keyset query
  `(created_at, sequence) < ($ts, $seq)` `ORDER BY created_at DESC, sequence DESC LIMIT $limit`;
  `next_cursor = "<rfc3339>|<sequence>"` only when the page is full.
- `encodeCursor` / `parseCursor` (invalid → `AppError("INVALID_QUERY", 400)`).
- Kinds: `order_placed, order_accepted, order_ready, order_picked_up, order_delivered, order_cancelled,
  offer_created, offer_accepted, rider_assigned, offer_expired, payment_paid,
  dispatch_ring_searched, surge_applied, jit_hold_scheduled, dispatch_retry_scheduled,
  zombie_rider_revoked, order_at_risk, incident_opened, incident_resolved,
  delivery_proof_recorded, geo_mismatch_rejected, sla_credit_issued,
  approval_created, approval_executed, approval_rejected, rider_heartbeat_lost,
  ai_tool_call, ai_policy_action`.
- Endpoint `GET /api/orders/:id/timeline?limit&cursor&kinds` — participants/admin via `getOrder`;
  response `{order_id, events:[{at, kind, ...payload}], next_cursor}`.

### 3.2 Outbox (`src/modules/outbox/outbox.ts`)

- `stageEvent(client, topic, eventId, payload)` — `INSERT ... ON CONFLICT (event_id) DO NOTHING`.
- `drainOutboxOnce({db, publish, lockName, batchSize})` — one transaction, `pg_try_advisory_xact_lock`,
  `ORDER BY id`, publish in order, stop at first failure (`attempts++`, `last_error`), mark published.
- `OutboxRelay` — `start()/stop()/kick()/drainOnce()`.
- `publishOutboxEvent(redis, topic, payload)` — maps topics to the existing Redis channels:
  - `order.status` → `order:<id>` `{type:"status", data:{order_id,status,at}}` + `ops:live-stream`
  - `offer.created` → `order:<id>`, `rider:<id>` flat `{type:"offer_created",...}` + ops
  - `offer.accepted` → `order:<id>`, `rider:<id>` flat `{type:"offer_accepted",...}` + ops
  - `rider.assigned` → `order:<id>` flat `{type:"rider_assigned",...}` + ops
  - `offer.expired` → `order:<id>`, `rider:<id>` flat `{type:"offer_expired",...}` + ops
  - `payment.paid` → `order:<id>` `{type:"order_paid", data:{order_id, payment_status:"paid"}}` + ops
  - `order.ready` → enqueue dispatch (when a queue is configured) + ops
  - `ops.event` → `ops:live-stream` only
- `notifyOutbox({db, redis, onError})` — kick the active relay when one is registered (server), else
  drain immediately with `publishOutboxEvent` (tests without a relay keep synchronous publishes).
- Wire staging into: `statusService` (order.status + order.ready), `dispatchService` (offer.created),
  `acceptService` (offer.accepted + rider.assigned), `timeoutService` (offer.expired),
  `payments/service` (payment.paid). Remove the direct post-commit publishes for those events.
- `server.ts`: create the relay with `{db, redis, dispatchQueue}`, `start()`, stop on shutdown.

---

## 4. Milestone 2 — H3 + JIT + OSRM

### 4.1 H3 module (`src/modules/dispatch/h3.ts`)

- `h3CellFor(point, res)` → `latLngToCell`; `h3Center(cell)`; `h3Ring(cell, k)` → `gridRing`;
  `h3Disk(cell, k)` → `gridDisk`; `h3Boundary(cell)` → `cellToBoundary`.
- Keys: `h3:cell:<cell>:riders` (ZSET rider→ping ms), `h3:cell:<cell>:demand` (ZSET order→created ms),
  `h3:cell:<cell>:surge` (cache EX 30), `rider:h3:<riderId>` (current cell).
- `queueH3Supply(pipeline, cell, riderId, now, ttlSec)` — ZADD + trim + expire.
- `recordH3Demand(redis, cell, orderId, now)` — ZADD + trim + expire.
- `computeH3Surge(redis, cell, now, alpha)` — ring-1 demand / ring-1 supply,
  `clamp(1 + alpha * demand / max(supply, 1), 1, 2.5)`, cached 30 s.
- `h3RingStats(redis, cell, now)` — `{cell, cells, demand, supply, surge}` for ops.
- `recordPing` (locationService): compute cell, read previous cell, pipeline: existing GEO/presence/
  last_ping/grid supply + `rider:h3:<id>` set + SREM old cell + ZADD new cell.
- `createOrder`: record H3 demand at the restaurant cell (alongside the existing grid demand).
- Dispatch ranking uses `computeH3Surge` per candidate cell (memoized per cell, concurrent).

### 4.2 k-ring candidate expansion + almost-free lookahead (`dispatchService.ts`)

- Replace the single `GEOSEARCH BYRADIUS 5km` with ring expansion: `k = 0..maxK` where
  `maxK = ceil(maxRadiusKm / ringRadiusKm)`; for each k collect riders from `h3:cell:<c>:riders`
  for cells in `gridDisk(origin, k)` (or `gridRing(origin, k)` for k>0), filter by exact haversine
  ≤ radius(k) and presence, then `pickRider`.
- Almost-free lookahead: before batch, consider riders with an active delivery whose remaining
  drop-off ETA ≤ `RETURNING_LOOKAHEAD_SEC` and whose drop-off is within `RETURNING_MAX_KM` of the
  new restaurant; rank by `remainingSec*speed + haversine(dropoff, restaurant)`.
- OSRM scoring: when `OSRM_URL` is set, score candidates by road duration (cached, deduped by
  origin→restaurant route) instead of haversine; fallback to haversine on any failure.

### 4.3 Decomposed ETA (`eta.ts` + `osrm.ts`)

- `estimateEtaBreakdown(input)` → `{o2a_seconds, fm_seconds, wt_seconds, lm_seconds, total_seconds, source}`;
  `total = max(o2a + fm, PREP_BUFFER_SEC) + lm`; `estimateEtaSeconds` becomes a wrapper.
- `osrm.ts`: `fetchOsrmDuration(profile, from, to, timeoutMs)` (lng,lat order, `overview=false`),
  `getRoadDuration(redis, profile, from, to, config)` with Redis cache + in-flight dedupe,
  `estimateEtaWithOsrm(deps, input)` → OSRM for FM/LM when configured, haversine fallback.
- SSE `snapshot` and `eta` events gain `eta_breakdown` (additive).

### 4.4 JIT hold

- `orders.promised_at` optional on `POST /api/orders` (ISO 8601, future); exposed in order JSON.
- On READY with `promised_at` and `JIT_ENABLED`: `holdMs = promised_at - now - (fm + o2a)*1000`;
  if > 0 → `enqueueDispatch(queue, orderId, holdMs)` (delayed job), else immediate.
- Reconciler skips orders whose delayed dispatch job is live (already does via `getJobs(["delayed"])`).

---

## 5. Milestone 3 — Self-healing & safety

### 5.1 Zombie rider dead-man switch (`src/modules/riders/zombieSweeper.ts`)

- Every `ZOMBIE_SWEEP_MS`: find riders with active deliveries (`assigned`/`picked_up`) whose presence
  key `riders:online:<id>` is missing (heartbeat expired > 60 s).
- `ACCEPTED` (order status ACCEPTED, delivery `assigned`): atomic transaction — revoke rider
  (`orders.rider_id = NULL`, delivery `cancelled`, offer `cancelled`), timeline `zombie_rider_revoked`,
  outbox `ops.event`, re-enqueue dispatch (excluding the dead rider via offers history).
- `PICKED_UP`: set `orders.at_risk = true`, open an `incidents` row (`zombie_rider_picked_up`),
  publish `order_at_risk` to the order channel + `ops:live-stream`, timeline `order_at_risk` +
  `incident_opened`; create a pending HITL approval ticket for force-cancel/reassign.
- `startZombieSweeper(deps, intervalMs)` — unref'd timer, non-overlapping, stop function; started in
  `server.ts`.

### 5.2 Geo-fenced proof of delivery (`src/modules/orders/proof.ts` + statusService)

- On DELIVERED by the assigned rider: read rider GEO + last ping; compute haversine to drop-off;
  `geo_match = distance <= DELIVERY_GEO_RADIUS_M`; flags `no_rider_location`, `no_destination_coords`,
  `stale_ping`, `redis_unavailable`; insert `delivery_proofs` in the same transaction.
- If `DELIVERY_GEO_ENFORCE` and not `geo_match` and no `override=true` → `409 GEO_MISMATCH` and roll back.
- `GET /api/orders/:id/proof` — participants/admin; latest proof or 404.

### 5.3 HITL approvals (`src/modules/approvals/manager.ts`)

- `createApproval`, `getApproval`, `confirmApproval`, `rejectApproval` — Redis lock
  `approval_lock:<id>` (`SET NX PX 15000`, poll 25 ms up to 3 s, Lua compare-and-delete), expiry → 410,
  replay → 409, optimistic `before_state` re-check → 409, execute via `changeStatus` admin cancel,
  audit JSONL `logs/approval_audit.jsonl` (token-free).
- Routes under `/api/ops/approvals` (admin): create, get, confirm, reject.

### 5.4 Test hooks + e2e seed

- `POST /api/eval/payments/simulate` `{order_id, outcome}` — only when `TEST_HOOKS`; `paid` reuses the
  payment transaction with synthetic event id `sim:<orderId>:paid`; `failed` marks payment failed.
- `scripts/seed-e2e.ts` — deterministic accounts/restaurant/menu/scenarios + `e2e-seed-manifest.json`.

---

## 6. Milestone 4 — Grounded agentic AI

### 6.1 Parallel diagnostics (`src/modules/ops/diagnose.ts`)

- `diagnoseOrder({db, redis}, orderId, now)` — `Promise.allSettled` over 7 timed legs:
  mandatory `order`, `rider`, `dispatch`, `payment`; optional `eta`, `restaurant_load`, `rider_ping_age`.
  Returns `findings`, deterministic `summary`, `optional_available`, `unavailable`,
  `execution_metrics {parallel_tasks, wall_ms, serial_estimate_ms, speedup_ratio, sub_timings_ms}`,
  `scope_notes`. `POST /api/ops/diagnose` (admin).

### 6.2 Agent (`src/modules/ops/agent.ts`)

- Read tools: `diagnoseOrderHealth`, `getOrderTimeline`, `getRiderTelemetry`, `getZoneSurgeStats`,
  `getOfferCascadeHistory`.
- Guardrailed action tools (deterministic code checks inside the tool):
  - `triggerStalledRiderRedispatch(orderId)` — only if ACCEPTED and rider moved < 50 m in 5 min or
    heartbeat expired; otherwise rejects the call.
  - `issueSlaDelayCredit(orderId)` — only if `now - promised_at > 15 min`; idempotent `sla_credits` row.
  - `proposeOpsHitlAction(orderId, action, reason)` — creates a pending approval ticket.
- `POST /api/ops/agent` `{question, order_id?}` (admin) → `{answer, tool_calls, citations,
  policy_actions, hitl_tickets, grounded: true}`. Deterministic intent planner; optional LLM planner
  when `LLM_API_KEY` set (never on the test path).
- Every tool call appends `ai_tool_call` to the order timeline.

---

## 7. Milestone 5 — Showstopper

### 7.1 City simulator + chaos (`src/modules/sim/*`, `SIM_ENABLED`)

- `POST /api/sim/start` `{riders?, orders?, duration_sec?}` — spawns virtual riders around Bengaluru
  waypoints pinging every 2 s, creates paid orders, drives READY, accepts offers; `POST /api/sim/stop`.
- `GET /api/sim/state` — summary (riders, orders, invariants).
- Chaos:
  - `POST /api/sim/chaos/race-accept` `{offer_id?}` — 50 concurrent accepts on one offer →
    `{winner_rider_id, ok_200, conflict_409, db_invariant_check}`.
  - `POST /api/sim/chaos/kill-rider-gps` `{rider_id?}` — freezes pings + expires presence → dead-man
    switch revokes/re-dispatches or flags at-risk.
  - `POST /api/sim/chaos/rain-surge` `{cell?|lat,lng, orders?}` — injects paid READY orders into one
    H3 cell → surge rises, batching kicks in.
  - `POST /api/sim/chaos/spoof-far-delivery` `{order_id?}` — attempts DELIVERED from > radius with
    enforce → 409 GEO_MISMATCH.
- All admin-only (or `EVAL_MODE`/`SIM_ENABLED`).

### 7.2 `/ops` God-View (`public/ops.html`, `GET /ops`, `GET /api/ops/stream`, `GET /api/ops/state`)

- Single-file vanilla JS + Leaflet CDN + h3-js UMD (served from `node_modules/h3-js/dist/h3-js.umd.js`).
- Dark Bengaluru map, H3 hexagons coloured by live surge, rider dots, restaurant pins, active routes.
- Right drawer: live order timeline, decomposed ETA bar (O2A | FM | Prep | LM), AI Ops Copilot chat,
  HITL approval buttons.
- Top bar: city sim toggle, 4 chaos buttons, invariants badge (I1–I5: 0 violations, refreshed 3 s).
- `GET /api/ops/stream` — SSE of `ops:live-stream` (admin token via `?token=`).
- `GET /api/ops/state` — snapshot: surge hexes (gridDisk around Bengaluru centre), riders, orders,
  invariants.

---

## 8. Do-not-break checklist

- [ ] Existing endpoints and response shapes unchanged (new fields optional/nullable only).
- [ ] Error envelope `{"error":{"code","message","details"}}` on every new error path.
- [ ] Money stays integer paise; `total`/`total_cents`/`currency` unchanged.
- [ ] Invariants I1–I5 still hold; no new timing-based correctness.
- [ ] SSE event names and payload fields unchanged; new fields additive.
- [ ] Rate limits, JWT auth, webhook HMAC verification untouched.
- [ ] `001_init.sql` untouched; new migrations only.
- [ ] `npm run build` and `npm test` green after every milestone.
- [ ] `scripts/smoke.ts` and `scripts/simulate.ts` still pass.

## 9. Commit sequence

1. `feat(config): add h3/jit/osrm/outbox/zombie/sim settings + migrations 002-007`
2. `feat(orders): add cursor-paginated order timeline`
3. `feat(outbox): transactional outbox relay + ops live stream`
4. `feat(dispatch): H3 hex indexing, k-ring expansion, hex surge, lookahead`
5. `feat(tracking): decomposed ETA + OSRM provider + JIT hold`
6. `feat(riders): zombie rider dead-man switch`
7. `feat(orders): geo-fenced proof of delivery`
8. `feat(ops): HITL approvals + payment test hook + e2e seed`
9. `feat(ops): parallel diagnosis + grounded agentic AI`
10. `feat(sim): city simulator + chaos endpoints + /ops God-View`
11. `docs: update README/ARCHITECTURE/DEPLOYMENT for Autonomous Ops Edition`
