# AI usage log

The brief's README checklist asks which AI tools were used, for what, and what
was reviewed by hand. This is that log for Tomato Live.

## Tools and models

| Tool | Used for | Where it shows |
|---|---|---|
| AI coding agent (SubQ, in the OpenCode harness) - implementer | Wrote the code, tests and scripts task by task from the written plan and spec. | `src/`, `tests/`, `scripts/`, the commit history |
| AI coding agent (SubQ) - independent reviewer | Reviewed every task's diff in a fresh context before it was accepted, reporting Important/Minor findings; fix rounds followed. | `.superpowers/sdd/2026-12-22-tomato-live-backend/review-*.diff`, the task reports |
| LLM rephrase (optional, runtime) | Can reword an already-built support answer when `LLM_PROVIDER` and `LLM_API_KEY` are set. It never adds facts: a deterministic guard rejects any rephrase that changes a status word or a number, and the template is the fallback. | `src/modules/support/service.ts` |

No AI tool runs as part of dispatch, payments, tracking or tests. The support
answer is assembled from real tool output (Postgres order state, Redis rider
position, the ETA model); the LLM is strictly an optional phrasing layer and
the default deployment does not set it.

## How the work was split

- The owner wrote and approved the design decisions (the decision log D1-D16 in
  the spec) and the implementation plan.
- The implementer agent built one task at a time: code, tests, and a written
  report with the commands it ran and their output.
- A separate reviewer agent read each diff cold and raised findings; the
  implementer fixed the Important ones before the task was committed. The
  ledger of every task, review outcome and parked minor finding is
  `.superpowers/sdd/2026-12-22-tomato-live-backend/progress.md`.
- The owner kept the credentials and the deployment: Railway, the GitHub
  repository and the secrets are owner-only steps (see `DEPLOYMENT.md`).

## Reviewed by hand

- The spec and the plan: every architectural choice (Fastify, Postgres +
  Redis, DB-enforced dispatch safety, SSE, payment gating, deterministic
  support) was a written decision, not an agent improvisation.
- The contract against the brief: endpoint names, the eval actors shape, the
  exact offers response, the webhook signature format, the status and role
  vocabulary, the error envelope, money as paise with a rupee `total`.
- Each task's diff, through the independent review step, before commit.
- Test results: every claim in the reports is a command and its output
  (`npm test`, the simulator summary, the smoke run), and the final deployment
  smoke check is run against the live URL.

## Autonomous Ops Edition (second build pass)

The owner asked for the "No-Shortcuts" upgrade on top of the finished backend:
H3 hexagonal spatial brain, JIT dispatch hold, OSRM decomposed ETA, a
transactional outbox, zombie-rider dead-man switch, geo-fenced proof of
delivery, HITL approvals, a grounded Ops & Triage agent, a Bengaluru city
simulator with chaos endpoints, and the `/ops` God-View dashboard. The plan
for that pass is [`IMPLEMENTATION_PLAN.md`](IMPLEMENTATION_PLAN.md).

- The coding agent implemented the five milestones in order (event backbone →
  H3/JIT/OSRM → self-healing → agentic AI → simulator + `/ops`), running
  `tsc` and the full vitest suite after each milestone and committing per
  milestone.
- New tests were written alongside each feature: timeline pagination, outbox
  ordering/failure/lock, H3 surge and k-ring ranking, decomposed ETA and OSRM
  fallback, zombie revocation and at-risk triage, geo-fenced proof, HITL
  approvals, the payment test hook, parallel diagnosis, the ops agent's
  guardrails, the chaos endpoints and the `/ops` state/stream.
- Local end-to-end verification found one real bug in the new zombie flow: a
  cancelled delivery row blocked re-assignment because `deliveries_order_unique`
  covered cancelled rows too. Fixed with migration
  `008_deliveries_unique_active.sql` (partial unique index excluding
  `cancelled`) and a regression test; the 20-order simulator run then passed
  with `ok: true`, 20/20 assigned, 0 rejected accepts, 0 double assignments.
- The runtime Ops agent is deterministic: a keyword planner selects real read
  tools and guardrailed action tools; every guardrail is code, and every tool
  call is appended to the order timeline. No LLM is required at runtime.

## What is deliberately not AI's

Secrets, the Railway project, the public GitHub repository, and the final
submission are the owner's. Nothing in this repository contains a credential;
only `.env.example` lists variable names.
