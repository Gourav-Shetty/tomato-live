import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

/**
 * Configuration parsing. The only startup guard is the production JWT secret:
 * shipping the development default would sign tokens anyone can forge.
 */
describe("loadConfig", () => {
  it("refuses the default JWT secret in production", () => {
    expect(() => loadConfig({ NODE_ENV: "production" })).toThrow(/JWT_SECRET/);
    expect(() =>
      loadConfig({ NODE_ENV: "production", JWT_SECRET: "dev-secret" }),
    ).toThrow(/JWT_SECRET/);
  });

  it("accepts a real secret in production and the default elsewhere", () => {
    expect(
      loadConfig({ NODE_ENV: "production", JWT_SECRET: "a-real-production-secret" }).jwtSecret,
    ).toBe("a-real-production-secret");
    expect(loadConfig({}).jwtSecret).toBe("dev-secret");
    expect(loadConfig({ NODE_ENV: "development" }).jwtSecret).toBe("dev-secret");
  });
});
