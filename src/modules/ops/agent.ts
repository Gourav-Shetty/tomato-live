import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { AppError } from "../../errors.js";
import { haversineMeters, type LatLng } from "../tracking/eta.js";
import {
  isOnline,
  RIDERS_GEO_KEY,
  RIDERS_LAST_PING_KEY,
  riderTrackKey,
} from "../riders/presence.js";
import { diagnoseOrder, type DiagnoseResult } from "./diagnose.js";
import {
  appendTimelineEvent,
  appendTimelineStandalone,
  listTimelineEvents,
} from "../orders/timeline.js";
import { h3CellFor, h3Center, h3RingStats } from "../dispatch/h3.js";
import { createApproval } from "../approvals/manager.js";
import { enqueueDispatch, type DispatchJobData } from "../dispatch/queue.js";
import { notifyOutbox, stageEvent } from "../outbox/outbox.js";
import { loadSupportOrder } from "../support/tools.js";

/**
 * Grounded Ops & Triage Agent.
 *
 * Two tiers of tools, both deterministic:
 *  - Read tools: diagnoseOrderHealth, getOrderTimeline, getRiderTelemetry,
 *    getZoneSurgeStats, getOfferCascadeHistory. Every answer is built from
 *    their real output; nothing is invented.
 *  - Guardrailed action tools: triggerStalledRiderRedispatch,
 *    issueSlaDelayCredit, proposeOpsHitlAction. Each action re-checks its
 *    policy guardrail in code before doing anything; a refused guardrail
 *    returns `executed: false` and changes nothing.
 *
 * Every tool call is appended to the order timeline as `ai_tool_call`.
 */

/** What the agent needs: Postgres, Redis, the dispatch queue, an error sink. */
export type AgentDeps = {
  db: Pool;
  redis: Redis;
  dispatchQueue?: Queue<DispatchJobData>;
  onError?: (error: unknown) => void;
};

/** The admin running the agent, from the JWT. */
export type AgentActor = { userId: string };

/** Body of `POST /api/ops/agent`. */
export type AgentInput = { question: string; order_id?: string };

/** One tool call the agent made. */
export type AgentToolCall = {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
};

/** One guardrailed policy action attempt. */
export type AgentPolicyAction = {
  action: string;
  executed: boolean;
  detail: string;
};

/** The agent's grounded response. */
export type AgentAnswer = {
  answer: string;
  order_id: string | null;
  tool_calls: AgentToolCall[];
  citations: Array<{ tool: string; evidence: unknown }>;
  policy_actions: AgentPolicyAction[];
  hitl_tickets: Array<{ approval_id: string; status: string }>;
  grounded: true;
};

/** Default map centre (Bengaluru) when no order supplies a point. */
export const DEFAULT_CITY_CENTRE: LatLng = { lat: 12.9716, lng: 77.5946 };

/** A rider is "stalled" when silent > 60 s or moved < 50 m over >= 4 min. */
export const STALLED_PING_AGE_SEC = 60;
export const STALLED_MOVE_METERS = 50;
export const STALLED_WINDOW_SEC = 240;
/** SLA credit is due when the promised time was missed by more than 15 min. */
export const SLA_CREDIT_GRACE_MS = 15 * 60 * 1000;

/** Rider telemetry: presence, last position, ping age and recent movement. */
export type RiderTelemetry = {
  rider_id: string | null;
  online: boolean;
  lat: number | null;
  lng: number | null;
  last_seen_at: string | null;
  ping_age_sec: number | null;
  moved_m_5min: number | null;
  window_sec: number | null;
  stalled: boolean;
};

type TrackSample = { lat: number; lng: number; at: number };

/** Parse the recent position samples (newest first). */
function parseTrack(raw: string[]): TrackSample[] {
  const samples: TrackSample[] = [];
  for (const entry of raw) {
    try {
      const parsed = JSON.parse(entry) as { lat?: unknown; lng?: unknown; at?: unknown };
      if (
        typeof parsed.lat === "number" &&
        typeof parsed.lng === "number" &&
        typeof parsed.at === "number"
      ) {
        samples.push({ lat: parsed.lat, lng: parsed.lng, at: parsed.at });
      }
    } catch {
      // Ignore a malformed sample.
    }
  }
  return samples;
}

/** Read the assigned rider's telemetry from Redis. */
export async function getRiderTelemetry(
  deps: { db: Pool; redis: Redis },
  orderId: string,
  now: Date = new Date(),
): Promise<RiderTelemetry> {
  const order = await loadSupportOrder(deps.db, orderId);
  if (order === null) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
  }
  if (order.rider_id === null) {
    return {
      rider_id: null,
      online: false,
      lat: null,
      lng: null,
      last_seen_at: null,
      ping_age_sec: null,
      moved_m_5min: null,
      window_sec: null,
      stalled: false,
    };
  }
  const riderId = order.rider_id;
  const [positions, online, score, rawTrack] = await Promise.all([
    deps.redis.geopos(RIDERS_GEO_KEY, riderId),
    isOnline(deps.redis, riderId),
    deps.redis.zscore(RIDERS_LAST_PING_KEY, riderId),
    deps.redis.lrange(riderTrackKey(riderId), 0, 59),
  ]);
  const geo = positions[0] ?? null;
  const lat = geo === null ? null : Number(geo[1]);
  const lng = geo === null ? null : Number(geo[0]);
  const pingAgeSec = score === null ? null : Math.max(0, Math.round((now.getTime() - Number(score)) / 1000));

  const samples = parseTrack(rawTrack);
  let movedM: number | null = null;
  let windowSec: number | null = null;
  if (samples.length >= 2) {
    const newest = samples[0];
    const oldest = samples[samples.length - 1];
    movedM = Math.round(haversineMeters(newest, oldest));
    windowSec = Math.max(0, Math.round((newest.at - oldest.at) / 1000));
  }

  // Stalled: no ping on record, silent longer than the heartbeat, or moved
  // less than 50 m across a window of at least 4 minutes.
  const stalled =
    pingAgeSec === null ||
    pingAgeSec > STALLED_PING_AGE_SEC ||
    (windowSec !== null && windowSec >= STALLED_WINDOW_SEC && movedM !== null && movedM < STALLED_MOVE_METERS);

  return {
    rider_id: riderId,
    online,
    lat: lat !== null && Number.isFinite(lat) ? lat : null,
    lng: lng !== null && Number.isFinite(lng) ? lng : null,
    last_seen_at: score === null ? null : new Date(Number(score)).toISOString(),
    ping_age_sec: pingAgeSec,
    moved_m_5min: movedM,
    window_sec: windowSec,
    stalled,
  };
}

/** H3 zone surge stats for a point (cell + ring-1 demand/supply). */
export async function getZoneSurgeStats(
  deps: { redis: Redis },
  point: LatLng,
  now: Date = new Date(),
): Promise<{
  cell: string;
  center: LatLng;
  ring_cells: number;
  demand: number;
  supply: number;
  surge: number;
}> {
  const cell = h3CellFor(point);
  const stats = await h3RingStats(deps.redis, cell, now);
  return {
    cell,
    center: h3Center(cell),
    ring_cells: stats.cells.length,
    demand: stats.demand,
    supply: stats.supply,
    surge: stats.surge,
  };
}

/** Offer cascade history for one order. */
export async function getOfferCascadeHistory(
  deps: { db: Pool },
  orderId: string,
): Promise<{
  order_id: string;
  offers_tried: number;
  offers: Array<{ offer_id: string; rider_id: string; status: string; expires_at: string; created_at: string }>;
}> {
  const res = await deps.db.query<{
    id: string;
    rider_id: string;
    status: string;
    expires_at: Date | string;
    created_at: Date | string;
  }>(
    `SELECT id, rider_id, status, expires_at, created_at
       FROM offers WHERE order_id = $1
      ORDER BY created_at, id`,
    [orderId],
  );
  return {
    order_id: orderId,
    offers_tried: res.rows.length,
    offers: res.rows.map((row) => ({
      offer_id: row.id,
      rider_id: row.rider_id,
      status: row.status,
      expires_at: new Date(row.expires_at).toISOString(),
      created_at: new Date(row.created_at).toISOString(),
    })),
  };
}

/** Append an `ai_tool_call` timeline row (best effort). */
async function recordToolCall(
  deps: AgentDeps,
  orderId: string | null,
  tool: string,
  args: Record<string, unknown>,
  ok: boolean,
): Promise<void> {
  if (orderId === null) return;
  try {
    await appendTimelineStandalone(deps.db, orderId, "ai_tool_call", { tool, args, ok });
  } catch (error) {
    deps.onError?.(error);
  }
}

/**
 * Guardrailed action: revoke a stalled ACCEPTED rider and re-dispatch.
 *
 * Executes ONLY when the order is ACCEPTED with an assigned rider AND the
 * rider is stalled (heartbeat expired or moved < 50 m over the window).
 * Otherwise refuses and changes nothing.
 */
export async function triggerStalledRiderRedispatch(
  deps: AgentDeps,
  orderId: string,
  actor: AgentActor,
  now: Date = new Date(),
): Promise<AgentPolicyAction & { ticket?: unknown }> {
  const order = await loadSupportOrder(deps.db, orderId);
  if (order === null) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
  }
  if (order.status !== "ACCEPTED" || order.rider_id === null) {
    return {
      action: "triggerStalledRiderRedispatch",
      executed: false,
      detail: `Refused: order is ${order.status}${order.rider_id === null ? " with no rider" : ""}; only an ACCEPTED order with an assigned rider can be re-dispatched`,
    };
  }
  const telemetry = await getRiderTelemetry(deps, orderId, now);
  if (!telemetry.stalled) {
    return {
      action: "triggerStalledRiderRedispatch",
      executed: false,
      detail: `Refused: rider ${order.rider_id} is not stalled (ping age ${telemetry.ping_age_sec ?? "unknown"}s, moved ${telemetry.moved_m_5min ?? "unknown"}m)`,
    };
  }

  const riderId = order.rider_id;
  const client = await deps.db.connect();
  let revoked = false;
  try {
    await client.query("BEGIN");
    const locked = await client.query<{ status: string; rider_id: string | null }>(
      "SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE",
      [orderId],
    );
    const current = locked.rows[0];
    if (current === undefined || current.status !== "ACCEPTED" || current.rider_id !== riderId) {
      await client.query("ROLLBACK");
    } else {
      await client.query(
        "UPDATE orders SET rider_id = NULL, updated_at = now(), version = version + 1 WHERE id = $1",
        [orderId],
      );
      await client.query(
        "UPDATE deliveries SET status = 'cancelled' WHERE order_id = $1 AND status IN ('assigned', 'picked_up')",
        [orderId],
      );
      await client.query(
        "UPDATE offers SET status = 'cancelled' WHERE order_id = $1 AND rider_id = $2 AND status = 'pending'",
        [orderId, riderId],
      );
      await appendTimelineEvent(client, orderId, "zombie_rider_revoked", {
        rider_id: riderId,
        reason: "stalled_rider_redispatch",
        actor_id: actor.userId,
      });
      await appendTimelineEvent(client, orderId, "ai_policy_action", {
        action: "triggerStalledRiderRedispatch",
        rider_id: riderId,
        actor_id: actor.userId,
      });
      await stageEvent(client, "order.event", `${orderId}:ai.redispatch:${riderId}:${Date.now()}`, {
        order_id: orderId,
        type: "zombie_rider_revoked",
        data: { order_id: orderId, rider_id: riderId, reason: "stalled_rider_redispatch", at: now.toISOString() },
      });
      await client.query("COMMIT");
      revoked = true;
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  if (!revoked) {
    return {
      action: "triggerStalledRiderRedispatch",
      executed: false,
      detail: "Refused: the order changed while the action was being applied",
    };
  }
  await notifyOutbox({ db: deps.db, redis: deps.redis, onError: deps.onError });
  if (deps.dispatchQueue) {
    try {
      await enqueueDispatch(deps.dispatchQueue, orderId);
    } catch (error) {
      deps.onError?.(error);
    }
  }
  return {
    action: "triggerStalledRiderRedispatch",
    executed: true,
    detail: `Revoked stalled rider ${riderId} and re-queued dispatch for order ${orderId}`,
  };
}

/**
 * Guardrailed action: issue an idempotent SLA delay credit.
 *
 * Executes ONLY when the order has a promised_at that is more than 15 minutes
 * in the past. At most one credit per order (`sla_credits.order_id` PK).
 */
export async function issueSlaDelayCredit(
  deps: AgentDeps,
  orderId: string,
  actor: AgentActor,
  now: Date = new Date(),
): Promise<AgentPolicyAction & { credit?: { order_id: string; amount_cents: number; already_issued: boolean } }> {
  const order = await loadSupportOrder(deps.db, orderId);
  if (order === null) {
    throw new AppError("NOT_FOUND", 404, "Order not found", { order_id: orderId });
  }
  const promised = order.promised_at === undefined || order.promised_at === null ? null : new Date(order.promised_at);
  if (promised === null || Number.isNaN(promised.getTime())) {
    return {
      action: "issueSlaDelayCredit",
      executed: false,
      detail: "Refused: the order has no promised_at, so no SLA was missed",
    };
  }
  const lateMs = now.getTime() - promised.getTime();
  if (lateMs <= SLA_CREDIT_GRACE_MS) {
    return {
      action: "issueSlaDelayCredit",
      executed: false,
      detail: `Refused: the order is not more than 15 minutes past its promised time (late by ${Math.max(0, Math.round(lateMs / 60000))} min)`,
    };
  }

  const amountCents = Math.min(5000, Math.max(1000, Math.round(order.total_cents * 0.2)));
  const inserted = await deps.db.query<{ order_id: string; amount_cents: number }>(
    `INSERT INTO sla_credits (order_id, amount_cents, reason, issued_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_id) DO NOTHING
     RETURNING order_id, amount_cents`,
    [orderId, amountCents, "SLA delay credit (promised time missed by > 15 min)", actor.userId],
  );
  const alreadyIssued = (inserted.rowCount ?? 0) === 0;
  const credit = alreadyIssued
    ? (await deps.db.query<{ order_id: string; amount_cents: number }>(
        "SELECT order_id, amount_cents FROM sla_credits WHERE order_id = $1",
        [orderId],
      )).rows[0]
    : inserted.rows[0];

  if (!alreadyIssued) {
    try {
      await appendTimelineStandalone(deps.db, orderId, "sla_credit_issued", {
        amount_cents: credit.amount_cents,
        actor_id: actor.userId,
      });
      await appendTimelineStandalone(deps.db, orderId, "ai_policy_action", {
        action: "issueSlaDelayCredit",
        amount_cents: credit.amount_cents,
        actor_id: actor.userId,
      });
    } catch (error) {
      deps.onError?.(error);
    }
  }
  return {
    action: "issueSlaDelayCredit",
    executed: true,
    detail: alreadyIssued
      ? `SLA credit of ${credit.amount_cents} paise was already issued for this order (idempotent)`
      : `Issued SLA credit of ${credit.amount_cents} paise for order ${orderId}`,
    credit: { order_id: orderId, amount_cents: credit.amount_cents, already_issued: alreadyIssued },
  };
}

/**
 * Guardrailed action: propose a HITL force-cancel ticket. Never executes the
 * cancel itself - a human must confirm it through /api/ops/approvals/:id/confirm.
 */
export async function proposeOpsHitlAction(
  deps: AgentDeps,
  orderId: string,
  actor: AgentActor,
  reason: string,
): Promise<AgentPolicyAction & { ticket?: { approval_id: string; status: string } }> {
  const ticket = await createApproval(deps, {
    orderId,
    proposedBy: actor.userId,
    reason,
  });
  try {
    await appendTimelineStandalone(deps.db, orderId, "ai_policy_action", {
      action: "proposeOpsHitlAction",
      approval_id: ticket.approval_id,
      actor_id: actor.userId,
    });
  } catch (error) {
    deps.onError?.(error);
  }
  return {
    action: "proposeOpsHitlAction",
    executed: true,
    detail: `Created HITL approval ticket ${ticket.approval_id} (pending human confirmation)`,
    ticket: { approval_id: ticket.approval_id, status: ticket.status },
  };
}

/** What the deterministic planner decided to call. */
type Plan = {
  surge: boolean;
  timeline: boolean;
  rider: boolean;
  cascade: boolean;
  diagnose: boolean;
  stalled: boolean;
  credit: boolean;
  cancel: boolean;
};

/** Keyword planner: which tools a question needs. */
export function planAgentTools(question: string): Plan {
  const q = question.toLowerCase();
  const surge = /\b(surge|surging|hex|hexagon|zone|area|demand|supply)\b/.test(q);
  const timeline = /\b(timeline|history|what happened|audit|events)\b/.test(q);
  const rider = /\b(rider|telemetry|ping|gps|moving|stalled|stuck)\b/.test(q);
  const cascade = /\b(offer|offers|cascade|no rider|not assigned|unassigned|nobody)\b/.test(q);
  const stalled = /\b(stalled|stuck|redispatch|reassign|not moving|frozen|dead)\b/.test(q);
  const credit = /\b(credit|coupon|compensat|refund|sla)\b/.test(q);
  const cancel = /\b(cancel|force.cancel|escalate|approval|hitl)\b/.test(q);
  const diagnose = !surge || rider || cascade || stalled || credit || cancel || timeline;
  return { surge, timeline, rider, cascade, diagnose, stalled, credit, cancel };
}

/**
 * Answer one ops question with grounded tool calls and guardrailed actions.
 *
 * The planner is deterministic (keywords -> tools). Every read tool's output
 * is cited; every action tool re-checks its guardrail in code. When no order
 * resolves, the answer says so and invents nothing.
 */
export async function runOpsAgent(
  deps: AgentDeps,
  actor: AgentActor,
  input: AgentInput,
  now: Date = new Date(),
): Promise<AgentAnswer> {
  const plan = planAgentTools(input.question);
  const orderId = input.order_id ?? null;
  const toolCalls: AgentToolCall[] = [];
  const citations: Array<{ tool: string; evidence: unknown }> = [];
  const policyActions: AgentPolicyAction[] = [];
  const hitlTickets: Array<{ approval_id: string; status: string }> = [];
  const lines: string[] = [];

  const call = async <T>(
    tool: string,
    args: Record<string, unknown>,
    fn: () => Promise<T>,
    summarize: (result: T) => string,
  ): Promise<T | null> => {
    try {
      const result = await fn();
      toolCalls.push({ tool, args, ok: true, summary: summarize(result) });
      citations.push({ tool, evidence: result });
      await recordToolCall(deps, orderId, tool, args, true);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      toolCalls.push({ tool, args, ok: false, summary: message });
      await recordToolCall(deps, orderId, tool, args, false);
      return null;
    }
  };

  // Zone surge works without an order (uses the order's restaurant or the city centre).
  if (plan.surge) {
    let point: LatLng = DEFAULT_CITY_CENTRE;
    if (orderId !== null) {
      const order = await loadSupportOrder(deps.db, orderId);
      if (order !== null) {
        const restaurant = await deps.db.query<{ lat: number; lng: number }>(
          "SELECT lat, lng FROM restaurants WHERE id = $1",
          [order.restaurant_id],
        );
        if (restaurant.rows[0] !== undefined) {
          point = { lat: restaurant.rows[0].lat, lng: restaurant.rows[0].lng };
        }
      }
    }
    const surge = await call(
      "getZoneSurgeStats",
      { lat: point.lat, lng: point.lng },
      () => getZoneSurgeStats(deps, point, now),
      (result) =>
        `H3 cell ${result.cell}: demand ${result.demand}, supply ${result.supply}, surge ${result.surge}x`,
    );
    if (surge !== null) {
      lines.push(
        `Zone ${surge.cell} (ring of ${surge.ring_cells} hexes): demand ${surge.demand}, supply ${surge.supply}, surge ${surge.surge}x.`,
      );
    }
  }

  if (orderId === null) {
    if (lines.length === 0) {
      lines.push("I need an order_id to look at a specific order. Nothing was invented.");
    }
    return {
      answer: lines.join(" "),
      order_id: null,
      tool_calls: toolCalls,
      citations,
      policy_actions: policyActions,
      hitl_tickets: hitlTickets,
      grounded: true,
    };
  }

  // Order-scoped read tools.
  let diagnosis: DiagnoseResult | null = null;
  if (plan.diagnose) {
    diagnosis = await call(
      "diagnoseOrderHealth",
      { order_id: orderId },
      () => diagnoseOrder({ db: deps.db, redis: deps.redis }, orderId, now),
      (result) => result.summary,
    );
    if (diagnosis !== null) lines.push(diagnosis.summary);
  }

  if (plan.rider) {
    const telemetry = await call(
      "getRiderTelemetry",
      { order_id: orderId },
      () => getRiderTelemetry(deps, orderId, now),
      (result) =>
        result.rider_id === null
          ? "no rider assigned"
          : `rider ${result.rider_id} ${result.online ? "online" : "offline"}, ping age ${result.ping_age_sec ?? "unknown"}s, moved ${result.moved_m_5min ?? "unknown"}m`,
    );
    if (telemetry !== null && telemetry.rider_id !== null) {
      lines.push(
        `Rider ${telemetry.rider_id} is ${telemetry.online ? "online" : "offline"}; last ping ${telemetry.ping_age_sec ?? "unknown"}s ago; moved ${telemetry.moved_m_5min ?? "unknown"}m over ${telemetry.window_sec ?? 0}s${telemetry.stalled ? " (STALLED)" : ""}.`,
      );
    }
  }

  if (plan.cascade) {
    const cascade = await call(
      "getOfferCascadeHistory",
      { order_id: orderId },
      () => getOfferCascadeHistory(deps, orderId),
      (result) => `${result.offers_tried} offer(s) tried`,
    );
    if (cascade !== null) {
      const statuses = cascade.offers.map((offer) => offer.status).join(", ") || "none";
      lines.push(`Offer cascade: ${cascade.offers_tried} tried (${statuses}).`);
    }
  }

  if (plan.timeline) {
    const timeline = await call(
      "getOrderTimeline",
      { order_id: orderId, limit: 20 },
      () => listTimelineEvents(deps.db, orderId, { limit: 20 }),
      (result) => `${result.events.length} recent event(s)`,
    );
    if (timeline !== null) {
      const kinds = timeline.events.slice(0, 8).map((event) => event.kind).join(", ");
      lines.push(`Recent timeline: ${kinds}.`);
    }
  }

  // Guardrailed action tools.
  if (plan.stalled) {
    const action = await triggerStalledRiderRedispatch(deps, orderId, actor, now);
    policyActions.push({ action: action.action, executed: action.executed, detail: action.detail });
    lines.push(action.detail);
  }
  if (plan.credit) {
    const action = await issueSlaDelayCredit(deps, orderId, actor, now);
    policyActions.push({ action: action.action, executed: action.executed, detail: action.detail });
    lines.push(action.detail);
  }
  if (plan.cancel) {
    try {
      const action = await proposeOpsHitlAction(
        deps,
        orderId,
        actor,
        `Ops agent request: ${input.question.slice(0, 180)}`,
      );
      policyActions.push({ action: action.action, executed: action.executed, detail: action.detail });
      if (action.ticket !== undefined) hitlTickets.push(action.ticket);
      lines.push(action.detail);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      policyActions.push({ action: "proposeOpsHitlAction", executed: false, detail });
      lines.push(`Could not create a HITL ticket: ${detail}`);
    }
  }

  return {
    answer: lines.join(" "),
    order_id: orderId,
    tool_calls: toolCalls,
    citations,
    policy_actions: policyActions,
    hitl_tickets: hitlTickets,
    grounded: true,
  };
}
