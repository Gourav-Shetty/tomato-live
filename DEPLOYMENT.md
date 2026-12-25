# Deployment (Railway)

The code is deployable as-is: the [`Dockerfile`](Dockerfile) builds a
`node:24-alpine` image that runs `node dist/server.js`, and the server listens on
`0.0.0.0:$PORT` (default 3000) with `/healthz` for the platform healthcheck.

**Status:** everything that can be done locally is done and verified
(`docker build`, the full stack, migrations, seed, the smoke script and the test
suite). The steps below need the owner's Railway and GitHub accounts and have
not been run yet.

## Target shape (Railway Free plan)

Three services in one project - the app, Postgres and Redis - each 1 vCPU /
0.5 GB. The API, dispatch worker, offer-timeout worker, offline sweeper and
reconciler all run inside the one app service (`src/server.ts`).

## Steps

### 1. Public GitHub repository (owner)

```powershell
# create an empty public repo named tomato-live on github.com, then
git remote add origin https://github.com/<owner>/tomato-live.git
git push -u origin main
git push origin feat/tomato-live-backend   # or merge the branch first
```

The repo must be public and contain no secrets (only `.env.example`).

### 2. Railway project

```powershell
npm i -g @railway/cli     # if the railway CLI is missing
railway login
railway init             # create a project, e.g. "tomato-live"
```

### 3. Postgres and Redis

```powershell
railway add               # pick "Postgres", then run it again and pick "Redis"
```

(or add both from the Railway dashboard). They become two more services; the
project now has exactly three.

### 4. Environment variables (app service)

Set these on the **app** service (dashboard → Variables, or
`railway variables --set`). `DATABASE_URL` and `REDIS_URL` are references to
the other services, which are easiest to type in the dashboard:

| Variable | Value |
|---|---|
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `JWT_SECRET` | a long random string (32+ chars), never committed. Required: the image runs with `NODE_ENV=production`, where the server refuses to start with the `dev-secret` default. |
| `WEBHOOK_SECRET` | `whsec_aiopen_r2_test` (the brief's test secret) |
| `EVAL_MODE` | `true` (enables `POST /api/eval/actors` for grading) |
| `PUBLIC_BASE_URL` | `https://<app>.up.railway.app` once the domain exists (reserved for clients; the server does not read it today) |
| `OFFER_TIMEOUT_MS` | optional, default `30000` |
| `RATE_LIMIT_GLOBAL_MAX` / `RATE_LIMIT_WINDOW_MS` | optional, defaults `1000` / `60000`; the limiter is keyed per authenticated user, so the simulator and the grader fit |
| `SIM_ENABLED` | optional, default `true` (city simulator + chaos endpoints + `/ops` God-View) |
| `OPS_UI_ENABLED` | optional, default `true` (serves `/ops`) |
| `TEST_HOOKS` | optional, default `false`; set `true` only if you want `POST /api/eval/payments/simulate` (refused when `NODE_ENV=production`, so leave it off on Railway) |
| `H3_RESOLUTION` / `H3_SURGE_ALPHA` | optional, defaults `8` / `0.5` |
| `JIT_ENABLED` | optional, default `true` |
| `OSRM_URL` | optional, empty = haversine ETA; set an OSRM base URL for road-network ETA |
| `DELIVERY_GEO_ENFORCE` | optional, default `false` (proof recorded, not enforced) |

Eval riders returned by `POST /api/eval/actors` have a profile but no position
or presence yet: `POST /api/riders/:id/location` for each rider (the simulator
and smoke script do this) before dispatch can offer them an order.

The `/ops` God-View is served at `https://<app>.up.railway.app/ops` (sign in
with `admin@tomato.test` / `Admin123!` after `npm run seed`). The simulator and
chaos endpoints live under `/api/sim/*` (admin token required).

### 5. Deploy

```powershell
railway up
```

Railway builds the Dockerfile. In the service settings, set the public
networking target port to **3000** and the healthcheck path to **`/healthz`**.

### 6. Public domain

```powershell
railway domain
```

### 7. Migrate and seed the deployed database

The container does not run migrations at startup, so apply them from this
machine against the Postgres service's **public** URL (Railway dashboard →
Postgres → Connect → `DATABASE_PUBLIC_URL`):

```powershell
$env:DATABASE_URL = "postgres://postgres:<password>@<host>:<port>/railway"
npm run migrate
npm run seed
```

### 8. Smoke test the live URL

```powershell
npx tsx scripts/smoke.ts --base-url https://<app>.up.railway.app
```

Every check must print `PASS` and the last line must be `SMOKE_RESULT PASS`.
It covers `/healthz`, `/docs/json`, eval actors, rider presence, order
creation, the signed payment webhook, `ACCEPTED`, `READY`, the dispatch offer,
the accept, the SSE snapshot and the support question.

### 9. Keep it alive

The Free plan sleeps services without traffic; the running BullMQ worker is
outbound traffic, and an external uptime ping on `/healthz` is the fallback.
The live link must stay up until 31 Jan.
