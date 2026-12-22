import type { Role } from "../../auth/guards.js";
import { AppError } from "../../errors.js";

/**
 * The order state machine: the legal status vocabulary and the role-aware
 * transition table from spec section 8.
 *
 * Pure and dependency-free so it can be unit-tested without a database; the
 * transactional side effects live in `statusService.ts`.
 */

/** Every status an order can hold, exactly as the `order_status` enum. */
export const ORDER_STATUSES = [
  "PLACED",
  "ACCEPTED",
  "READY",
  "PICKED_UP",
  "DELIVERED",
  "CANCELLED",
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Runtime narrowing for values coming from the database or a request. */
export function isOrderStatus(value: unknown): value is OrderStatus {
  return typeof value === "string" && (ORDER_STATUSES as readonly string[]).includes(value);
}

/**
 * Who is asking for the transition, resolved from the order and the caller's
 * identity: the role from the JWT plus the three relationships that matter.
 */
export type TransitionActor = {
  role: Role;
  isAssignedRider: boolean;
  isRestaurantOwner: boolean;
  isOrderCustomer: boolean;
};

/**
 * `ok: true` when the move is allowed. Otherwise `code` is `ILLEGAL_TRANSITION`
 * (the edge is not in the table) or `FORBIDDEN` (the edge exists but this actor
 * may not take it), which the service maps to 409 and 403.
 */
export type TransitionResult =
  | { ok: true }
  | { ok: false; code: "ILLEGAL_TRANSITION" | "FORBIDDEN"; message: string };

type Permission = (actor: TransitionActor) => boolean;

/**
 * Legal edges, each with the actors allowed to take it:
 *
 * - PLACED -> ACCEPTED / ACCEPTED -> READY: the restaurant owner.
 * - PLACED|ACCEPTED -> CANCELLED: the customer, the restaurant owner or admin.
 * - READY|PICKED_UP -> CANCELLED: admin only (a customer can still ask support).
 * - READY -> PICKED_UP / PICKED_UP -> DELIVERED: the assigned rider only.
 *
 * DELIVERED and CANCELLED are terminal. Every other pair is illegal.
 */
const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Permission>>> = {
  PLACED: {
    ACCEPTED: (actor) => actor.isRestaurantOwner,
    CANCELLED: (actor) => actor.isOrderCustomer || actor.isRestaurantOwner || actor.role === "admin",
  },
  ACCEPTED: {
    READY: (actor) => actor.isRestaurantOwner,
    CANCELLED: (actor) => actor.isOrderCustomer || actor.isRestaurantOwner || actor.role === "admin",
  },
  READY: {
    PICKED_UP: (actor) => actor.isAssignedRider,
    CANCELLED: (actor) => actor.role === "admin",
  },
  PICKED_UP: {
    DELIVERED: (actor) => actor.isAssignedRider,
    CANCELLED: (actor) => actor.role === "admin",
  },
  DELIVERED: {},
  CANCELLED: {},
};

/**
 * Decide whether `actor` may move an order from `from` to `to`.
 *
 * Re-posting the current status is an idempotent no-op (`ok: true`); the
 * service returns the order unchanged and writes no event for it.
 */
export function canTransition(
  from: OrderStatus,
  to: OrderStatus,
  actor: TransitionActor,
): TransitionResult {
  if (from === to) return { ok: true };

  const permission = TRANSITIONS[from][to];
  if (permission === undefined) {
    return { ok: false, code: "ILLEGAL_TRANSITION", message: `${from} cannot go to ${to}` };
  }
  if (!permission(actor)) {
    return {
      ok: false,
      code: "FORBIDDEN",
      message: `${actor.role} cannot move ${from} to ${to}`,
    };
  }
  return { ok: true };
}

/** Minimal order shape the payment gate needs. */
export type PaymentGateOrder = { payment_status: string };

/**
 * Payment gate for status transitions.
 *
 * Accepting an order (PLACED -> ACCEPTED) requires `payment_status = 'paid'`;
 * anything else is `402 PAYMENT_REQUIRED` (R20). Dispatch has its own paid
 * check, so this gate only covers the state machine.
 */
export function assertPaymentAllows(order: PaymentGateOrder, toStatus: OrderStatus): void {
  if (toStatus === "ACCEPTED" && order.payment_status !== "paid") {
    throw new AppError("PAYMENT_REQUIRED", 402, "Payment is required before accepting the order", {
      payment_status: order.payment_status,
    });
  }
}
