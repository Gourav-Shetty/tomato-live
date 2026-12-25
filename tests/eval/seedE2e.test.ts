import { describe, expect, it } from "vitest";
import { assertLocalTarget, E2E_DELIVERY, E2E_RESTAURANT } from "../../scripts/seed-e2e.js";

/**
 * E2E seed guard tests (no network): the seed script refuses non-local
 * targets unless explicitly allowed, and its fixed scenario data is stable.
 */
describe("seed-e2e target guard", () => {
  it("accepts localhost and 127.0.0.1", () => {
    expect(() => assertLocalTarget("http://localhost:3000", false)).not.toThrow();
    expect(() => assertLocalTarget("http://127.0.0.1:3000", false)).not.toThrow();
  });

  it("refuses a remote target unless explicitly allowed", () => {
    expect(() => assertLocalTarget("https://tomato-live.up.railway.app", false)).toThrow(/non-local/);
    expect(() => assertLocalTarget("https://tomato-live.up.railway.app", true)).not.toThrow();
  });

  it("rejects an invalid URL", () => {
    expect(() => assertLocalTarget("not a url", true)).toThrow(/Invalid API_URL/);
  });

  it("keeps the fixed restaurant and delivery coordinates", () => {
    expect(E2E_RESTAURANT.name).toBe("Tomato Test Kitchen");
    expect(E2E_RESTAURANT.lat).toBeCloseTo(12.9716, 4);
    expect(E2E_DELIVERY.lat).toBeCloseTo(12.98, 4);
  });
});
