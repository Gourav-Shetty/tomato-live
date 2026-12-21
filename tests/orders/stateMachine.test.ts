import { describe, expect, it } from "vitest";
import {
  canTransition,
  type OrderStatus,
  type TransitionActor,
} from "../../src/modules/orders/stateMachine.js";

/**
 * Unit tests for the order state machine. Every case is table-driven so the
 * legal edges, illegal moves and role rules of spec section 8 stay visible in
 * one place.
 */

function actor(
  overrides: Partial<TransitionActor> & Pick<TransitionActor, "role">,
): TransitionActor {
  return {
    isAssignedRider: false,
    isRestaurantOwner: false,
    isOrderCustomer: false,
    ...overrides,
  };
}

const restaurantOwner = actor({ role: "restaurant", isRestaurantOwner: true });
const otherRestaurant = actor({ role: "restaurant" });
const assignedRider = actor({ role: "rider", isAssignedRider: true });
const otherRider = actor({ role: "rider" });
const customer = actor({ role: "customer", isOrderCustomer: true });
const otherCustomer = actor({ role: "customer" });
const admin = actor({ role: "admin" });

/** Edges the table allows for this actor. */
const legal: Array<[OrderStatus, OrderStatus, string, TransitionActor]> = [
  ["PLACED", "ACCEPTED", "restaurant owner", restaurantOwner],
  ["ACCEPTED", "READY", "restaurant owner", restaurantOwner],
  ["READY", "PICKED_UP", "assigned rider", assignedRider],
  ["PICKED_UP", "DELIVERED", "assigned rider", assignedRider],
  ["PLACED", "CANCELLED", "customer", customer],
  ["PLACED", "CANCELLED", "restaurant owner", restaurantOwner],
  ["PLACED", "CANCELLED", "admin", admin],
  ["ACCEPTED", "CANCELLED", "customer", customer],
  ["ACCEPTED", "CANCELLED", "restaurant owner", restaurantOwner],
  ["ACCEPTED", "CANCELLED", "admin", admin],
  ["READY", "CANCELLED", "admin", admin],
  ["PICKED_UP", "CANCELLED", "admin", admin],
];

/** Moves that are not in the table at all. */
const illegal: Array<[OrderStatus, OrderStatus, string, TransitionActor]> = [
  ["PLACED", "READY", "restaurant owner", restaurantOwner],
  ["PLACED", "PICKED_UP", "assigned rider", assignedRider],
  ["PLACED", "DELIVERED", "assigned rider", assignedRider],
  ["ACCEPTED", "PLACED", "restaurant owner", restaurantOwner],
  ["ACCEPTED", "PICKED_UP", "assigned rider", assignedRider],
  ["READY", "ACCEPTED", "restaurant owner", restaurantOwner],
  ["READY", "DELIVERED", "assigned rider", assignedRider],
  ["PICKED_UP", "READY", "assigned rider", assignedRider],
  ["PICKED_UP", "PLACED", "customer", customer],
  ["DELIVERED", "PICKED_UP", "assigned rider", assignedRider],
  ["DELIVERED", "CANCELLED", "admin", admin],
  ["CANCELLED", "PLACED", "admin", admin],
];

/** Edges that exist, attempted by an actor the table does not allow. */
const forbidden: Array<[OrderStatus, OrderStatus, string, TransitionActor]> = [
  ["PLACED", "ACCEPTED", "customer", customer],
  ["PLACED", "ACCEPTED", "assigned rider", assignedRider],
  ["PLACED", "ACCEPTED", "admin", admin],
  ["ACCEPTED", "READY", "customer", customer],
  ["ACCEPTED", "READY", "admin", admin],
  ["READY", "PICKED_UP", "other rider", otherRider],
  ["READY", "PICKED_UP", "restaurant owner", restaurantOwner],
  ["PICKED_UP", "DELIVERED", "other rider", otherRider],
  ["PICKED_UP", "DELIVERED", "restaurant owner", restaurantOwner],
  ["READY", "CANCELLED", "customer", customer],
  ["READY", "CANCELLED", "restaurant owner", restaurantOwner],
  ["PICKED_UP", "CANCELLED", "customer", customer],
  ["PLACED", "CANCELLED", "other customer", otherCustomer],
  ["PLACED", "CANCELLED", "other restaurant", otherRestaurant],
];

describe("canTransition", () => {
  it("allows the happy path", () => {
    expect(canTransition("PLACED", "ACCEPTED", restaurantOwner).ok).toBe(true);
    expect(canTransition("ACCEPTED", "READY", restaurantOwner).ok).toBe(true);
    expect(canTransition("READY", "PICKED_UP", assignedRider).ok).toBe(true);
    expect(canTransition("PICKED_UP", "DELIVERED", assignedRider).ok).toBe(true);
  });

  it.each(legal)("allows %s -> %s for the %s", (from, to, _label, who) => {
    expect(canTransition(from, to, who)).toEqual({ ok: true });
  });

  it.each(illegal)("rejects %s -> %s for the %s as illegal", (from, to, _label, who) => {
    expect(canTransition(from, to, who)).toMatchObject({
      ok: false,
      code: "ILLEGAL_TRANSITION",
    });
  });

  it.each(forbidden)("rejects %s -> %s for the %s as forbidden", (from, to, _label, who) => {
    expect(canTransition(from, to, who)).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it("rejects skips and backwards moves", () => {
    expect(canTransition("PLACED", "READY", restaurantOwner)).toMatchObject({
      ok: false,
      code: "ILLEGAL_TRANSITION",
    });
    expect(canTransition("DELIVERED", "PICKED_UP", assignedRider).ok).toBe(false);
  });

  it("only the assigned rider can pick up", () => {
    expect(canTransition("READY", "PICKED_UP", otherRider).ok).toBe(false);
    expect(canTransition("READY", "PICKED_UP", assignedRider).ok).toBe(true);
  });

  it("treats the current status as an idempotent no-op", () => {
    expect(canTransition("PLACED", "PLACED", customer)).toEqual({ ok: true });
    expect(canTransition("DELIVERED", "DELIVERED", admin)).toEqual({ ok: true });
  });

  it("treats DELIVERED and CANCELLED as terminal", () => {
    for (const to of ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED"] as const) {
      expect(canTransition("CANCELLED", to, admin).ok).toBe(false);
    }
    expect(canTransition("DELIVERED", "CANCELLED", admin).ok).toBe(false);
  });
});
