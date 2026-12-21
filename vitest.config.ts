import { defineConfig } from "vitest/config";

/**
 * Integration suites share one Redis database (index 1) and one Postgres
 * server, flushing their keys between tests. Running test files in parallel
 * lets one suite flush another's keys mid-test, so files run one at a time.
 */
export default defineConfig({
  test: {
    fileParallelism: false,
  },
});
