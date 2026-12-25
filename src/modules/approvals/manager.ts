import { randomBytes } from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { AppError } from "../../errors.js";
import { changeStatus } from "../orders/statusService.js";
import { appendTimelineStandalone } from "../orders/timeline.js";

/**
 * Human-in-the-loop approvals for risky ops actions.
 *
 * A risky action (force-cancelling a READY or PICKED_UP order) is proposed as
 * a ticket carrying the target's before/after state and a TTL. A human
 * confirms or rejects it through an authenticated endpoint; confirmation takes
 * a per-ticket Redis lock, re-checks the target's current state (optimistic
 * concurrency), executes the write once, and appends a token-free audit line.
 */

/** The only action type this manager executes today. */
export const FORCE_CANCEL_ACTION = "force_cancel_order";

/** Approval lifecycle statuses. */
export type ApprovalStatus = "pending" | "executing" | "executed" | "rejected" | "expired" | "failed";

/** One `approvals` row. */
export type ApprovalRow = {
  id: string;
  action: string;
  order_id: string;
  proposed_by: string | null;
  status: ApprovalStatus;
  before_state: { status: string; rider_id: string | null };
  after_state: { status: string };
  reason: string | null;
  decision_reason: string | null;
  execution_message: string | null;
  created_at: Date | string;
  expires_at: Date | string;
  decided_at: Date | string | null;
};

/** Wire shape of a ticket. */
export type ApprovalJson = {
  approval_id: string;
  action: string;
  order_id: string;
  status: ApprovalStatus;
  before_state: { status: string; rider_id: string | null };
  after_state: { status: string };
  reason: string | null;
  decision_reason: string | null;
  execution_message: string | null;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
};

/** What the manager needs: Postgres, Redis for the lock, an error sink. */
export type ApprovalDeps = {
  db: Pool;
  redis: Redis;
  onError?: (error: unknown) => void;
};

/** The caller confirming or rejecting, from the JWT. */
export type ApprovalActor = { userId: string };

/** Lock TTL: long enough for one execution, short enough to self-heal. */
export const APPROVAL_LOCK_TTL_MS = 15_000;
/** How long a confirm waits for a busy lock before giving up with 409. */
export const APPROVAL_LOCK_WAIT_MS = 3_000;
/** Poll interval while waiting for the lock. */
const LOCK_POLL_MS = 25;

/** Compare-and-delete: only the holder of the token releases the lock. */
const UNLOCK_LUA =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

/** Audit log path (relative to the process cwd); git-ignored. */
export function approvalAuditPath(): string {
  return resolve(process.env.APPROVAL_AUDIT_PATH ?? "logs/approval_audit.jsonl");
}

/** Collapse whitespace and cap a free-text reason. */
function cleanReason(reason: string | undefined): string | null {
  if (reason === undefined) return null;
  const cleaned = reason.replace(/\s+/g, " ").trim().slice(0, 200);
  return cleaned === "" ? null : cleaned;
}

/** Serialize one row to the wire shape. */
export function toApprovalJson(row: ApprovalRow): ApprovalJson {
  return {
    approval_id: row.id,
    action: row.action,
    order_id: row.order_id,
    status: row.status,
    before_state: row.before_state,
    after_state: row.after_state,
    reason: row.reason,
    decision_reason: row.decision_reason,
    execution_message: row.execution_message,
    created_at: new Date(row.created_at).toISOString(),
    expires_at: new Date(row.expires_at).toISOString(),
    decided_at: row.decided_at === null ? null : new Date(row.decided_at).toISOString(),
  };
}

/** Append one token-free audit line; best effort (never fails the action). */
export async function auditApproval(entry: {
  event: string;
  approval_id: string;
  order_id: string;
  actor_id: string | null;
  action: string;
  outcome: string;
  reason?: string | null;
  elapsed_ms?: number;
}): Promise<void> {
  try {
    const path = approvalAuditPath();
    await mkdir(dirname(path), { recursive: true });
    await appendFile(
      path,
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`,
      "utf8",
    );
  } catch {
    // Audit is best effort; the action outcome is already persisted.
  }
}

/** Load one ticket row, or null. */
async function loadApproval(db: Pool, id: string): Promise<ApprovalRow | null> {
  const res = await db.query<ApprovalRow>("SELECT * FROM approvals WHERE id = $1", [id]);
  return res.rows[0] ?? null;
}

/** Read a ticket by id (404 when missing). */
export async function getApproval(db: Pool, id: string): Promise<ApprovalJson> {
  const row = await loadApproval(db, id);
  if (row === null) throw new AppError("NOT_FOUND", 404, "Approval not found", { approval_id: id });
  return toApprovalJson(row);
}

/**
 * Propose a force-cancel ticket for a READY or PICKED_UP order.
 * Nothing is written to the order: only a pending ticket is created.
 */
export async function createApproval(
  deps: ApprovalDeps,
  input: {
    action?: string;
    orderId: string;
    proposedBy: string | null;
    reason?: string;
    ttlSec?: number;
  },
): Promise<ApprovalJson> {
  const action = input.action ?? FORCE_CANCEL_ACTION;
  const order = await deps.db.query<{ status: string; rider_id: string | null }>(
    "SELECT status, rider_id FROM orders WHERE id = $1",
    [input.orderId],
  );
  if (order.rowCount === 0) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: input.orderId });
  }
  const current = order.rows[0];
  if (current.status !== "READY" && current.status !== "PICKED_UP") {
    throw new AppError("CONFLICT", 409, "Only READY or PICKED_UP orders can be force-cancelled", {
      order_id: input.orderId,
      status: current.status,
    });
  }

  const id = `apr_${randomBytes(18).toString("base64url")}`;
  const ttlSec = Math.max(1, input.ttlSec ?? 300);
  const beforeState = { status: current.status, rider_id: current.rider_id };
  const afterState = { status: "CANCELLED" };
  const reason = cleanReason(input.reason);

  const inserted = await deps.db.query<ApprovalRow>(
    `INSERT INTO approvals (id, action, order_id, proposed_by, status, before_state, after_state, reason, expires_at)
     VALUES ($1, $2, $3, $4, 'pending', $5::jsonb, $6::jsonb, $7, now() + ($8::int * interval '1 second'))
     RETURNING *`,
    [id, action, input.orderId, input.proposedBy, JSON.stringify(beforeState), JSON.stringify(afterState), reason, ttlSec],
  );
  await auditApproval({
    event: "approval_created",
    approval_id: id,
    order_id: input.orderId,
    actor_id: input.proposedBy,
    action,
    outcome: "pending",
    reason,
  });
  try {
    await appendTimelineStandalone(deps.db, input.orderId, "approval_created", {
      approval_id: id,
      action,
      reason,
    });
  } catch (error) {
    deps.onError?.(error);
  }
  return toApprovalJson(inserted.rows[0]);
}

/** Acquire the per-ticket Redis lock; throws 409 when it cannot be taken. */
async function acquireLock(redis: Redis, id: string): Promise<{ token: string; release: () => Promise<void> }> {
  const key = `approval_lock:${id}`;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + APPROVAL_LOCK_WAIT_MS;
  for (;;) {
    let acquired: string | null;
    try {
      acquired = await redis.set(key, token, "PX", APPROVAL_LOCK_TTL_MS, "NX");
    } catch {
      // Fail closed: without the lock we cannot guarantee a single execution.
      throw new AppError("CONFLICT", 409, "Approval is busy; try again", { approval_id: id });
    }
    if (acquired === "OK") break;
    if (Date.now() >= deadline) {
      throw new AppError("CONFLICT", 409, "Approval is busy; try again", { approval_id: id });
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, LOCK_POLL_MS));
  }
  return {
    token,
    release: async () => {
      try {
        await redis.eval(UNLOCK_LUA, 1, key, token);
      } catch {
        // The lock expires on its own; a failed release is harmless.
      }
    },
  };
}

/** Shared pre-checks for confirm/reject: expiry (410) and pending-only (409). */
async function loadPendingForDecision(
  deps: ApprovalDeps,
  id: string,
): Promise<ApprovalRow> {
  const row = await loadApproval(deps.db, id);
  if (row === null) throw new AppError("NOT_FOUND", 404, "Approval not found", { approval_id: id });
  if (row.status === "pending" && new Date(row.expires_at).getTime() <= Date.now()) {
    await deps.db.query(
      "UPDATE approvals SET status = 'expired', decided_at = now() WHERE id = $1 AND status = 'pending'",
      [id],
    );
    await auditApproval({
      event: "approval_expired",
      approval_id: id,
      order_id: row.order_id,
      actor_id: null,
      action: row.action,
      outcome: "expired",
    });
    throw new AppError("GONE", 410, "Approval has expired", { approval_id: id });
  }
  if (row.status !== "pending") {
    throw new AppError("CONFLICT", 409, "Approval is no longer pending", {
      approval_id: id,
      status: row.status,
    });
  }
  return row;
}

/**
 * Confirm a pending ticket: lock, re-check state, execute the force-cancel once.
 *
 * 404 unknown, 409 locked / replay / stale state, 410 expired, 502 execution
 * failure. The order is cancelled through the normal state machine so the
 * delivery row and audit trail move with it.
 */
export async function confirmApproval(
  deps: ApprovalDeps,
  id: string,
  actor: ApprovalActor,
  reason?: string,
): Promise<ApprovalJson> {
  const started = Date.now();
  const lock = await acquireLock(deps.redis, id);
  try {
    const ticket = await loadPendingForDecision(deps, id);
    const decisionReason = cleanReason(reason);

    await deps.db.query("UPDATE approvals SET status = 'executing' WHERE id = $1 AND status = 'pending'", [id]);

    // Optimistic concurrency: the order must still be exactly as it was when
    // the ticket was proposed.
    const current = await deps.db.query<{ status: string; rider_id: string | null }>(
      "SELECT status, rider_id FROM orders WHERE id = $1",
      [ticket.order_id],
    );
    const row = current.rows[0];
    const drifted =
      row === undefined ||
      row.status !== ticket.before_state.status ||
      row.rider_id !== ticket.before_state.rider_id;
    if (drifted) {
      await deps.db.query(
        "UPDATE approvals SET status = 'failed', decision_reason = $2, execution_message = $3, decided_at = now() WHERE id = $1",
        [id, decisionReason, "order state changed since the ticket was created"],
      );
      await auditApproval({
        event: "approval_confirm",
        approval_id: id,
        order_id: ticket.order_id,
        actor_id: actor.userId,
        action: ticket.action,
        outcome: "state_conflict",
        reason: decisionReason,
        elapsed_ms: Date.now() - started,
      });
      throw new AppError("CONFLICT", 409, "Order state changed since the ticket was created", {
        approval_id: id,
        order_id: ticket.order_id,
      });
    }

    try {
      await changeStatus(
        { db: deps.db, redis: deps.redis, onError: deps.onError },
        ticket.order_id,
        "CANCELLED",
        { userId: actor.userId, role: "admin" },
      );
    } catch (error) {
      await deps.db.query(
        "UPDATE approvals SET status = 'failed', decision_reason = $2, execution_message = $3, decided_at = now() WHERE id = $1",
        [id, decisionReason, error instanceof Error ? error.message : String(error)],
      );
      await auditApproval({
        event: "approval_confirm",
        approval_id: id,
        order_id: ticket.order_id,
        actor_id: actor.userId,
        action: ticket.action,
        outcome: "execution_failed",
        reason: decisionReason,
        elapsed_ms: Date.now() - started,
      });
      throw new AppError("EXECUTION_FAILED", 502, "Approval execution failed", {
        approval_id: id,
        cause: error instanceof Error ? error.message : String(error),
      });
    }

    const executed = await deps.db.query<ApprovalRow>(
      `UPDATE approvals
          SET status = 'executed', decision_reason = $2, execution_message = $3, decided_at = now()
        WHERE id = $1
        RETURNING *`,
      [id, decisionReason, "order cancelled"],
    );
    await auditApproval({
      event: "approval_confirm",
      approval_id: id,
      order_id: ticket.order_id,
      actor_id: actor.userId,
      action: ticket.action,
      outcome: "executed",
      reason: decisionReason,
      elapsed_ms: Date.now() - started,
    });
    try {
      await appendTimelineStandalone(deps.db, ticket.order_id, "approval_executed", {
        approval_id: id,
        actor_id: actor.userId,
      });
    } catch (error) {
      deps.onError?.(error);
    }
    return toApprovalJson(executed.rows[0]);
  } finally {
    await lock.release();
  }
}

/** Reject a pending ticket: the order is untouched. */
export async function rejectApproval(
  deps: ApprovalDeps,
  id: string,
  actor: ApprovalActor,
  reason?: string,
): Promise<ApprovalJson> {
  const lock = await acquireLock(deps.redis, id);
  try {
    const ticket = await loadPendingForDecision(deps, id);
    const decisionReason = cleanReason(reason);
    const rejected = await deps.db.query<ApprovalRow>(
      `UPDATE approvals
          SET status = 'rejected', decision_reason = $2, decided_at = now()
        WHERE id = $1 AND status = 'pending'
        RETURNING *`,
      [id, decisionReason],
    );
    await auditApproval({
      event: "approval_reject",
      approval_id: id,
      order_id: ticket.order_id,
      actor_id: actor.userId,
      action: ticket.action,
      outcome: "rejected",
      reason: decisionReason,
    });
    try {
      await appendTimelineStandalone(deps.db, ticket.order_id, "approval_rejected", {
        approval_id: id,
        actor_id: actor.userId,
      });
    } catch (error) {
      deps.onError?.(error);
    }
    return toApprovalJson(rejected.rows[0]);
  } finally {
    await lock.release();
  }
}
