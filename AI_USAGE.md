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

## What is deliberately not AI's

Secrets, the Railway project, the public GitHub repository, and the final
submission are the owner's. Nothing in this repository contains a credential;
only `.env.example` lists variable names.
