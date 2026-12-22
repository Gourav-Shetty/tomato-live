import { describe, expect, it } from "vitest";
import { percentile, summaryOk, type PassGateInput } from "../../scripts/simulate.js";

/**
 * Unit tests for the simulator's pure pass gate.
 *
 * The smoke test proves a real run passes; these pin down what must make a run
 * fail, especially the cases a run of all-zero violation counts would hide.
 */

const CLEAN: PassGateInput = {
  ordersRequested: 20,
  ordersPaid: 20,
  ordersReady: 20,
  doubleAssignments: 0,
  capacityViolations: 0,
  ordersWithoutRiderOrOffer: 0,
};

describe("summaryOk", () => {
  it("passes a clean run", () => {
    expect(summaryOk(CLEAN)).toBe(true);
  });

  it("fails when an order never became READY", () => {
    // The review's case: all violation counts are zero, but one order was
    // never placed, so the run must not pass.
    expect(summaryOk({ ...CLEAN, ordersReady: 19 })).toBe(false);
  });

  it("fails when an order was never paid", () => {
    expect(summaryOk({ ...CLEAN, ordersPaid: 19, ordersReady: 19 })).toBe(false);
  });

  it("fails when no order was placed at all", () => {
    expect(
      summaryOk({
        ordersRequested: 20,
        ordersPaid: 0,
        ordersReady: 0,
        doubleAssignments: 0,
        capacityViolations: 0,
        ordersWithoutRiderOrOffer: 0,
      }),
    ).toBe(false);
  });

  it("fails on a double assignment", () => {
    expect(summaryOk({ ...CLEAN, doubleAssignments: 1 })).toBe(false);
  });

  it("fails on a rider over capacity", () => {
    expect(summaryOk({ ...CLEAN, capacityViolations: 1 })).toBe(false);
  });

  it("fails on an unassigned order without a current offer", () => {
    expect(summaryOk({ ...CLEAN, ordersWithoutRiderOrOffer: 1 })).toBe(false);
  });
});

describe("percentile", () => {
  it("is 0 for an empty sample", () => {
    expect(percentile([], 50)).toBe(0);
  });

  it("is the nearest rank, rounded", () => {
    const sample = [40, 10, 30, 20];
    expect(percentile(sample, 50)).toBe(20);
    expect(percentile(sample, 95)).toBe(40);
    expect(percentile([5], 95)).toBe(5);
  });
});
